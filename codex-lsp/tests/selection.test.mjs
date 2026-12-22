import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createStandaloneMcpRequestContext, runWithRequestContext } from "../runtime/context.js";
import { findServerForExtension, getAllServers } from "../runtime/selection.js";
import { formatLocation } from "../runtime/tools/render.js";

test("сервер ищется в проекте файла и в PATH текущего клиента", { skip: process.platform === "win32" }, t => {
  const root = mkdtempSync(join(tmpdir(), "lsp-selection-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, "app");
  const bin = join(project, "node_modules", ".bin");
  const src = join(project, "src");
  mkdirSync(bin, { recursive: true });
  mkdirSync(src);
  mkdirSync(join(root, ".codex"));
  writeFileSync(join(project, "package.json"), "{}");
  writeFileSync(join(root, "lsp-client.json"), JSON.stringify({
    lsp: { typescript: { command: ["vtsls", "--stdio"] } }
  }));
  writeFileSync(join(root, ".codex", "lsp-client.json"), JSON.stringify({
    lsp: { eslint: { initialization: { settings: {} } } }
  }));
  writeFileSync(join(root, "vscode-eslint-language-server"), "", { mode: 0o755 });
  const choose = (directory, path) => {
    const context = createStandaloneMcpRequestContext({ cwd: root, env: { CODEX_HOME: root, PATH: path } });
    return runWithRequestContext(context, () => findServerForExtension(".ts", directory));
  };
  const missing = choose(src, root);
  assert.equal(missing.status, "not_installed");
  assert.equal(missing.server.id, "typescript");
  const command = join(bin, "vtsls");
  writeFileSync(command, "", { mode: 0o755 });
  assert.equal(choose(src, root).server.command[0], command);
  assert.equal(choose(root, root).status, "not_installed");
  const updated = choose(root, bin);
  assert.equal(updated.server.command[0], command);
  assert.equal(updated.server.env.PATH, bin);
});

test("LocationLink ведёт к идентификатору внутри декларации", () => {
  const file = join(tmpdir(), "sample.ts");
  const link = {
    targetUri: pathToFileURL(file).href,
    targetRange: { start: { line: 0, character: 0 } },
    targetSelectionRange: { start: { line: 2, character: 7 } }
  };
  assert.equal(formatLocation(link), file + ":3:7");
});

function workspace(t) {
  const parent = mkdtempSync(join(tmpdir(), "lsp-boundary-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, "workspace");
  const src = join(root, "src");
  mkdirSync(src, { recursive: true });
  const name = "example-ls";
  const config = command => writeFileSync(join(root, "lsp-client.json"), JSON.stringify({
    lsp: { example: { command: [command], extensions: [".example"] } }
  }));
  config(name);
  function install(dir) {
    mkdirSync(join(dir, "bin"), { recursive: true });
    writeFileSync(join(dir, "go.mod"), "");
    const path = join(dir, "bin", name);
    writeFileSync(path, "", { mode: 0o755 });
    return path;
  }
  function lookup(directory = src, path = "") {
    const context = createStandaloneMcpRequestContext({ cwd: root, env: { CODEX_HOME: root, PATH: path } });
    return runWithRequestContext(context, () => ({
      installed: getAllServers().find(server => server.id === "example").installed,
      binary: findServerForExtension(".example", directory).server.command[0]
    }));
  }
  return { parent, root, src, name, config, install, lookup };
}

const unix = { skip: process.platform === "win32" };

test("родитель без .git за границей Codex исключён из поиска и status", unix, t => {
  const { parent, root, src, name, install, lookup, config } = workspace(t);
  const external = install(parent);
  assert.deepEqual(lookup(), { installed: false, binary: name });
  const path = join(parent, "bin");
  assert.deepEqual(lookup(src, path), { installed: true, binary: external });
  const local = install(root);
  assert.equal(lookup(src, path).binary, local);
  config(external);
  assert.deepEqual(lookup(), { installed: true, binary: external });
});

test("внешняя цель симлинка пропускается, внутренняя сохраняет приоритет перед PATH", unix, t => {
  const { parent, root, src, name, install, lookup } = workspace(t);
  const external = install(parent);
  const bin = join(root, "node_modules", ".bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(root, "package.json"), "{}");
  const command = join(bin, name);
  symlinkSync(external, command);
  assert.deepEqual(lookup(), { installed: false, binary: name });
  const fallback = install(join(parent, "global"));
  const path = join(parent, "global", "bin");
  assert.equal(lookup(src, path).binary, fallback);
  rmSync(command);
  const local = join(root, "node_modules", "entry.js");
  writeFileSync(local, "", { mode: 0o755 });
  symlinkSync(local, command);
  assert.deepEqual(lookup(src, path), { installed: true, binary: local });
});

test("ссылки на внешние каталоги исходников и команд не расширяют область поиска", unix, t => {
  const { parent, root, name, install, lookup } = workspace(t);
  const outside = join(parent, "workspace-other");
  install(outside);
  const linked = join(root, "linked");
  symlinkSync(outside, linked);
  symlinkSync(join(outside, "bin"), join(root, "bin"));
  writeFileSync(join(root, "go.mod"), "");
  assert.deepEqual(lookup(linked), { installed: false, binary: name });
});

test("поиск локального сервера останавливается на вложенном .git", unix, t => {
  const { root, src, name, install, lookup } = workspace(t);
  install(root);
  mkdirSync(join(src, ".git"));
  assert.equal(lookup().binary, name);
  const local = install(src);
  assert.equal(lookup().binary, local);
});
