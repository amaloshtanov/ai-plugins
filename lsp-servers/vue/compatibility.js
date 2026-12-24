"use strict";

const ts = require("typescript");
const script = require("@vue/language-core/lib/codegen/script");
const generateScript = script.generateScript;

// Vue 2.7 по умолчанию подставляет {} вместо RawBindings при явном Props.
// Два вызова позволяют TypeScript вывести Bindings по телу setup отдельно.
const declaration = `
declare function __VLS_vue27(component: typeof import("vue").defineComponent):
  <Props>() => <Bindings, Options extends import("vue").ComponentPropsOptions>(
    options: import("vue").ComponentOptionsWithProps<
      Options, Bindings, {}, {}, {},
      import("vue").ComponentOptionsMixin, import("vue").ComponentOptionsMixin,
      {}, string, Props
    >
  ) => import("vue").DefineComponent<
    Options, Bindings, {}, {}, {},
    import("vue").ComponentOptionsMixin, import("vue").ComponentOptionsMixin,
    {}, string, Readonly<Props>
  >;
`;

function isVueFactory(source, name) {
  return source.statements.some(statement => {
    if (!ts.isImportDeclaration(statement) || statement.moduleSpecifier.text !== "vue") return false;
    const bindings = statement.importClause?.namedBindings;
    return bindings && ts.isNamedImports(bindings) && bindings.elements.some(element =>
      (element.propertyName ?? element.name).text === "defineComponent" && element.name.text === name
    );
  });
}

function setupReturns(setup) {
  const values = [];
  function visit(node) {
    if (ts.isFunctionLike(node)) return;
    if (ts.isReturnStatement(node)) {
      if (node.expression && ts.isObjectLiteralExpression(node.expression)) values.push(node.expression);
      return;
    }
    ts.forEachChild(node, visit);
  }
  let body = setup.body;
  while (ts.isParenthesizedExpression(body)) body = body.expression;
  if (ts.isBlock(body)) visit(body);
  else if (ts.isObjectLiteralExpression(body)) values.push(body);
  return values;
}

const bindingMarker = "/*__VLS_vue27_binding*/";

// Запрашиваем ссылки на ключ только при поиске ссылок на значение.
// Обычный linkedToken связал бы их также при переименовании.
function withSetupReferences(service) {
  const find = service.findReferences.bind(service);
  service.findReferences = (file, position) => {
    const groups = find(file, position);
    if (!groups?.length) return groups;
    const extra = [];
    const program = service.getProgram();
    const visited = new Set();
    for (const group of groups) {
      for (const { fileName, textSpan } of group.references) {
        if (!fileName.endsWith(".vue")) continue;
        const source = program?.getSourceFile(fileName);
        if (!source?.text.startsWith(bindingMarker, textSpan.start - bindingMarker.length)) continue;
        const value = ts.getTokenAtPosition(source, textSpan.start);
        const property = value.parent;
        if (!ts.isShorthandPropertyAssignment(property) &&
            !(ts.isPropertyAssignment(property) && property.initializer === value)) continue;
        if (visited.has(property)) continue;
        visited.add(property);
        // Для сокращённой записи TS возвращает также группу переменной.
        // Её повторное добавление смешало бы обращения к разным свойствам.
        const key = property.name.getStart(source);
        const matches = find(fileName, key) ?? [];
        for (const match of matches) {
          if (match.definition.fileName === fileName && match.definition.textSpan.start === key) {
            extra.push(match);
          }
        }
      }
    }
    return groups.concat(extra);
  };
  return service;
}

module.exports = { withSetupReferences };

function adaptation(options) {
  const block = options.sfc.script;
  if (options.vueCompilerOptions.target !== 2.7 || options.sfc.scriptSetup ||
      !block || !["ts", "tsx"].includes(block.lang)) return;

  const source = block.ast;
  const call = source.statements.find(ts.isExportAssignment)?.expression;
  if (!call || !ts.isCallExpression(call) || !ts.isIdentifier(call.expression) ||
      !isVueFactory(source, call.expression.text) || call.arguments.length !== 1 ||
      !ts.isObjectLiteralExpression(call.arguments[0])) return;

  const member = call.arguments[0].properties.find(property => property.name?.text === "setup");
  if (!member) return;
  const setup = ts.isPropertyAssignment(member) ? member.initializer : member;
  if (!ts.isFunctionLike(setup) || !setup.body) return;

  const insertions = [];
  const suffix = [];
  if (call.typeArguments?.length === 1) {
    const end = call.getChildren(source).find(child => child.kind === ts.SyntaxKind.GreaterThanToken);
    if (!end) return;
    insertions.push(
      [call.expression.getStart(source), "__VLS_vue27("],
      [call.expression.end, ")"],
      [end.end, "()"]
    );
    suffix.push(declaration);
  }

  // В return { save } одна позиция обозначает и переменную, и ключ.
  // Поиск от этой позиции захватывает также обращения к ключу в шаблоне.
  if (!options.vueCompilerOptions.skipTemplateCodegen) {
    for (const result of setupReturns(setup)) {
      for (const property of result.properties) {
        if (ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) &&
            ts.isIdentifier(property.initializer)) {
          insertions.push([property.initializer.getStart(source), bindingMarker]);
        }
        if (ts.isShorthandPropertyAssignment(property)) {
          insertions.push([property.name.getStart(source), bindingMarker]);
        }
      }
    }
  }
  if (insertions.length) return { insertions, suffix };
}

script.generateScript = function* generateVue27Script(options) {
  const changes = adaptation(options);
  const original = generateScript(options);
  if (!changes) return yield* original;

  // Переносим исходные смещения каждого фрагмента, добавки остаются виртуальными.
  for (let step = original.next(); ; step = original.next()) {
    if (step.done) {
      yield* changes.suffix;
      return step.value;
    }
    const part = step.value;
    if (!Array.isArray(part) || part[1] !== "script" || part[2] !== 0 ||
        part[0] !== options.sfc.script.content) {
      yield part;
      continue;
    }
    let start = 0;
    for (const [offset, insertion] of changes.insertions) {
      if (offset > start) yield [part[0].slice(start, offset), "script", start, part[3]];
      yield insertion;
      start = offset;
    }
    yield [part[0].slice(start), "script", start, part[3]];
  }
};
