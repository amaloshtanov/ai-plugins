#!/usr/bin/env node
'use strict';

// SessionStart prepares the memory layout before delivering rules and optional indexes.
const fs = require('node:fs');
const path = require('node:path');
const {PLUGIN_ROOT, AGENT_MEMORY_DIRS, SettingsError, getMemoryRoot, memoryPath, pluginSettings, configuration, resolveSettingsPath, verboseDiagnostics} = require('./paths.cjs');
const {renderIndex} = require('./memory-index.cjs');
const {initializeMemory} = require('./memory-init.cjs');
const {shorten} = require('./context-budget.cjs');
const {canonical, contained} = require('./filesystem-paths.cjs');
const RULES_FILE = path.join(PLUGIN_ROOT, 'rules', 'memory-rules.md');
const MEMORY_COMMAND = `node ${JSON.stringify(path.join(PLUGIN_ROOT, 'scripts', 'common', 'memory.cjs'))}`;
const READ_FULL_RULES = `Перед работой обязательно прочитать ${RULES_FILE} полностью. Путь или сокращённый текст не означают, что правила прочитаны.`;
const WRITING_RULE_HEADING = '## Правило записи в память\n';
const RESTRICTED_WRITING_BLOCK = WRITING_RULE_HEADING + 'Записывай в память только по прямому поручению или после явного согласия пользователя.';
const DEFAULT_WRITING_MODE = 'autonomous';
const WRITING_MODES = new Set([DEFAULT_WRITING_MODE, 'constrain', 'confirm']);
const SOURCES = new Set(['startup', 'resume', 'clear', 'compact', 'fork']);
const AGENTS = new Set(['claude', 'codex']);
const MAX_INDEX_SECTION = 10000;
const MAX_CONTEXT = 26000;
const PART_CHARS = 8000;
const CLAUDE_MAX_PARTS = 5;
const CODEX_MAX_PARTS = 7;
const CODEX_PART_BYTES = 8000;
const CODEX_LINE_BREAK_LOOKBACK_BYTES = 1000;
const CODEX_PART_BODY_BYTES = CODEX_PART_BYTES - Buffer.byteLength(partHeading(CODEX_MAX_PARTS, CODEX_MAX_PARTS));

class EmptyMemoryRulesError extends Error {}

function splitContext(context, firstBlockLength) {
  const chunks = []; let start = 0;
  while (start < context.length) {
    let end = Math.min(start + PART_CHARS, context.length);
    if (end < context.length) {
      const paragraph = context.lastIndexOf('\n\n', end - 1);
      const line = context.lastIndexOf('\n', end - 1);
      const keepTogether = start === 0 ? firstBlockLength : 0;
      // Предпочитай начало раздела или подраздела. Длинные разделы дели по абзацам.
      const minimum = Math.max(keepTogether, start + PART_CHARS / 2);
      const section = context.lastIndexOf('\n#', end - 1) + 1;
      if (section >= minimum) end = section;
      else if (paragraph >= keepTogether && paragraph > start + PART_CHARS / 2) end = paragraph + 2;
      else if (line >= keepTogether && line > start + PART_CHARS / 2) end = line + 1;
      // Keep a surrogate pair together when a long paragraph has no newline.
      else if (context.charCodeAt(end - 1) >= 0xD800 && context.charCodeAt(end - 1) <= 0xDBFF) end--;
    }
    chunks.push(context.slice(start, end)); start = end;
  }
  return chunks;
}
function partHeading(part, count, fallback = false) {
  const description = fallback
    ? 'Резервный ответ. Читай все части по номерам.'
    : 'Читай по номерам. До записи учти правило из части 1.';
  return `# Контекст общей памяти: часть ${part} из ${count}\n${description}\n\n`;
}
function splitCodexContext(context, firstBlockBytes) {
  const bytes = Buffer.from(context, 'utf8');
  const chunks = [];
  let start = 0;
  while (start < bytes.length) {
    let end = Math.min(start + CODEX_PART_BODY_BYTES, bytes.length);
    if (end < bytes.length) {
      const newline = bytes.lastIndexOf(0x0A, end - 1);
      const keepTogether = start === 0 ? firstBlockBytes : 0;
      if (newline >= Math.max(end - CODEX_LINE_BREAK_LOOKBACK_BYTES, keepTogether)) {
        end = newline + 1;
      } else {
        // Back up to the start of the UTF-8 character at the boundary.
        while ((bytes[end] & 0xC0) === 0x80) end--;
      }
    }
    chunks.push(bytes.toString('utf8', start, end));
    start = end;
  }
  return chunks;
}
function contextParts(context, agent, writingBlock) {
  return agent === 'codex'
    ? splitCodexContext(context, Buffer.byteLength(writingBlock))
    : splitContext(context, writingBlock.length);
}
function restrictedWriting(reason) {
  return {
    file: null,
    block: RESTRICTED_WRITING_BLOCK,
    warnings: [`${reason}. Запись в память доступна только по прямому поручению или явному согласию пользователя.`],
  };
}
function writingRule({writing}) {
  const validWriting = writing === undefined || (writing && typeof writing === 'object' && !Array.isArray(writing));
  const mode = writing?.mode === undefined ? DEFAULT_WRITING_MODE : writing.mode;
  if (!validWriting || !WRITING_MODES.has(mode)) {
    return restrictedWriting('Некорректная настройка writing.mode');
  }
  const configuredDirectory = writing?.rulesDir;
  if (configuredDirectory !== undefined && (typeof configuredDirectory !== 'string' || !configuredDirectory.trim())) {
    return restrictedWriting('Некорректная настройка writing.rulesDir');
  }
  const directory = configuredDirectory === undefined ? path.join(PLUGIN_ROOT, 'rules', 'writing') : resolveSettingsPath(configuredDirectory);
  const allowedRoot = configuredDirectory === undefined ? PLUGIN_ROOT : directory;
  const file = path.join(directory, mode + '.md');
  try {
    const real = canonical(file);
    if (!contained(canonical(allowedRoot), real)) throw new Error('Путь выходит за пределы каталога правил записи');
    if (!fs.statSync(real).isFile()) throw new Error('Ожидается обычный файл');
    const body = fs.readFileSync(real, 'utf8').trim();
    if (!body) throw new Error('Файл пуст');
    const block = WRITING_RULE_HEADING + body;
    if (Buffer.byteLength(block + '\n\n' + READ_FULL_RULES) > CODEX_PART_BODY_BYTES) {
      throw new Error('Правило вместе с инструкцией о ручном чтении не помещается в первую часть');
    }
    return {file, block, warnings: []};
  } catch (error) {
    return restrictedWriting(`Не удалось доставить правило записи из ${file}: ${error.code || error.message}`);
  }
}
function load(input, agent, part = null, policy = null) {
  if (!AGENTS.has(agent)) throw new Error(`Неизвестный агент загрузчика: ${agent || '(не указан)'}`);
  if (input.hook_event_name && input.hook_event_name !== 'SessionStart') return null;
  if (input.source && !SOURCES.has(input.source)) return null;
  const maxParts = agent === 'codex' ? CODEX_MAX_PARTS : CLAUDE_MAX_PARTS;
  if (part !== null && (!Number.isInteger(part) || part < 1 || part > maxParts)) throw new Error('Номер части должен быть от 1 до ' + maxParts);
  const settings = pluginSettings();
  const writing = policy ?? writingRule(settings);
  const {startup = {}} = settings;
  if (!startup || typeof startup !== 'object' || Array.isArray(startup)) throw new Error('startup должен быть объектом');
  const {loadRootIndex = true, loadSharedIndex = true} = startup;
  if (typeof loadRootIndex !== 'boolean' || typeof loadSharedIndex !== 'boolean') {
    throw new Error('startup.loadRootIndex и startup.loadSharedIndex должны быть true или false');
  }
  const root = getMemoryRoot();
  const verbose = verboseDiagnostics();
  const cwd = canonical(input.cwd || process.cwd());
  const parts = [
    writing.block,
    '',
    '# Общая память агентов',
    `Корень: ${root}. Текущий каталог: ${cwd}.`,
    'Далее доставляются обязательные инструкции memory-rules.md и короткие индексы памяти. Правила обязательны к соблюдению; подробные записи знаний выбирай по задаче. Проектные индексы доставляются отдельно по путям файловых и shell-операций. Исторические факты сверяй с кодом.',
    `Команда общей памяти: ${MEMORY_COMMAND}. Используй её для чтения индексов и заметок, снимков источников и записи с проверкой версии.`,
  ];
  const split = context => contextParts(context, agent, writing.block);
  function appendOptional(block) {
    const context = [...parts, block].join('\n');
    if (context.length > MAX_CONTEXT || split(context).length > maxParts) return false;
    parts.push(block);
    return true;
  }
  const messages = [...writing.warnings, ...initializeMemory(root)];
  if (verbose) {
    messages.push(`Диагностика памяти: корень ${root}`);
    messages.push(`Настройки памяти: ${configuration().file ?? 'встроенные значения'}`);
    if (writing.file) messages.push(`Правило записи: ${writing.file}`);
  }
  function section(file, instruction = false) {
    let body;
    try {
      if (instruction) {
        const real = canonical(file);
        if (!contained(canonical(PLUGIN_ROOT), real)) throw new Error(`Путь файла выходит за пределы ${PLUGIN_ROOT}: ${file}`);
        if (!fs.statSync(real).isFile()) throw new Error('Ожидается обычный файл');
        body = fs.readFileSync(real, 'utf8');
      } else {
        body = renderIndex(file);
      }
      if (body === null) throw Object.assign(new Error('Индекс отсутствует'), {code: 'ENOENT'});
      body = body.trim();
    }
    catch (error) {
      const message = `Не удалось прочитать ${file}: ${error.code || error.message}`;
      if (instruction) throw new Error(message);
      messages.push(message);
      appendOptional(`Загрузка индекса завершилась ошибкой: ${message}. Не считай индекс прочитанным.`);
      return;
    }
    if (instruction && !body) throw new EmptyMemoryRulesError(`Файл обязательных правил памяти ${file} пуст`);
    // Only knowledge indexes may be shortened. Mandatory instructions are always complete.
    const truncated = !instruction && body.length > MAX_INDEX_SECTION;
    if (truncated) body = shorten(body, MAX_INDEX_SECTION, '\n[Индекс сокращён; полный файл по пути выше.]');
    const block = `\n## ${file}\nОтносительные ссылки этого блока разрешать от ${path.dirname(file)}.\n${body}`;
    if (instruction) {
      if ([...parts, block].join('\n').length > MAX_CONTEXT) {
        throw new Error(`Обязательные инструкции ${file} превышают бюджет доставки ${MAX_CONTEXT} символов; прочитать полный файл`);
      }
      parts.push(block);
    } else if (!appendOptional(block)) {
      const pathIncluded = appendOptional(`Дополнительный индекс, прочитать по необходимости: ${file}`);
      if (verbose) {
        messages.push(pathIncluded
          ? `Индекс не помещается в контекст, передан путь: ${file}`
          : `Индекс и его путь не помещаются в контекст: ${file}`);
      }
      return;
    }
    if (verbose) {
      const status = instruction ? 'Загружены обязательные правила' : (truncated ? 'Индекс загружен частично' : 'Загружен индекс');
      messages.push(`${status}: ${file}`);
    }
  }
  section(RULES_FILE, true);
  if (part !== null && split(parts.join('\n')).length > maxParts) {
    throw new Error('Контекст требует больше зарегистрированных частей; прочитать memory-rules.md полностью');
  }
  for (const [enabled, file] of [[loadRootIndex, 'MEMORY.md'], [loadSharedIndex, 'shared/MEMORY.md']]) {
    if (enabled) section(memoryPath(file));
    else if (verbose) messages.push(`Индекс отключён настройкой: ${memoryPath(file)}`);
  }
  appendOptional(`Память обвязки: ${memoryPath(`${AGENT_MEMORY_DIRS.common}/MEMORY.md`)}`);
  appendOptional(`Обвязка текущего агента: ${memoryPath(`${AGENT_MEMORY_DIRS[agent]}/MEMORY.md`)}`);
  let context = parts.join('\n');
  if (part !== null) {
    const chunks = split(context);
    if (part > chunks.length) return null; // A spare registered slot for growth produces no context.
    context = partHeading(part, chunks.length) + chunks[part - 1];
  }
  const result = {hookSpecificOutput: {hookEventName: 'SessionStart', additionalContext: context}};
  if (messages.length && (part === null || part === 1)) result.systemMessage = messages.join('\n');
  return result;
}
function fallback(error, agent, part, writing, root) {
  const first = !(part > 1);
  if (error instanceof SettingsError) {
    if (!first) return null;
    return {
      systemMessage: error.message,
      hookSpecificOutput: {hookEventName: 'SessionStart', additionalContext: error.message},
    };
  }
  const emptyRules = error instanceof EmptyMemoryRulesError;
  const writingBlock = emptyRules ? RESTRICTED_WRITING_BLOCK : (writing?.block || '');
  const instruction = emptyRules
    ? `${error.message}. Сообщи пользователю, что файл нужно восстановить. Чтение памяти доступно.`
    : READ_FULL_RULES;
  const location = root === undefined ? '' : `Корень: ${root}.\nКоманда общей памяти: ${MEMORY_COMMAND}`;
  const context = [writingBlock, instruction, location]
    .filter(Boolean).join('\n\n');
  let additionalContext = context;
  if (Number.isInteger(part) && part > 0) {
    const chunks = contextParts(context, agent, writingBlock);
    if (part > chunks.length) return null;
    if (chunks.length > 1) additionalContext = partHeading(part, chunks.length, true) + chunks[part - 1];
  }
  const result = {hookSpecificOutput: {hookEventName: 'SessionStart', additionalContext}};
  if (first) {
    result.systemMessage = [...(writing?.warnings ?? []), `Обязательные правила памяти не доставлены: ${error.message}`].join('\n');
  }
  return result;
}
if (require.main === module) {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { raw += chunk; });
  process.stdin.on('end', () => {
    const agent = process.argv[2];
    const part = process.argv[3] === undefined ? null : Number(process.argv[3]);
    let writing;
    let root;
    try {
      writing = writingRule(pluginSettings());
      root = getMemoryRoot();
      const result = load(raw.trim() ? JSON.parse(raw) : {}, agent, part, writing);
      if (result) process.stdout.write(JSON.stringify(result));
    } catch (error) {
      const result = fallback(error, agent, part, writing, root);
      if (result) process.stdout.write(JSON.stringify(result));
    }
  });
}
module.exports = {load};
