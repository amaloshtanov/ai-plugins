import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createStandaloneMcpRequestContext, runWithRequestContext } from "../runtime/context.js";
import { withLspClient } from "../runtime/lsp/session.js";
import { executeLspDiagnostics } from "../runtime/tools/diagnostics.js";
import { executeLspTool } from "../runtime/tools/registry.js";
import { getLspManager, disposeDefaultLspManager } from "../runtime/lsp/pool.js";
import { LspClient } from "../runtime/lsp/client.js";

const unix = { skip: process.platform === "win32" };

function setup(t) {
  const base = mkdtempSync(join(tmpdir(), "lsp-projects-"));
  t.after(() => rmSync(base, { force: true, recursive: true }));
  const bin = join(base, "global");
  mkdirSync(bin);
  const executable = join(bin, "sample-ls");
  writeFileSync(executable, "", { mode: 0o755 });
  writeFileSync(join(base, "lsp-client.json"), JSON.stringify({
    lsp: { sample: { command: ["sample-ls"], extensions: [".sample"] } }
  }));
  function project(name, marker = ".git") {
    const root = join(base, name);
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, ".codex"));
    writeFileSync(join(root, marker), "{}");
    writeFileSync(join(root, ".codex/lsp-client.json"), JSON.stringify({
      lsp: { sample: { extensions: ["." + name], initialization: { settings: { name } } } }
    }));
    const file = join(root, "src", "main." + name);
    writeFileSync(file, "foo");
    return { file, root };
  }
  const front = project("front");
  const back = project("back");
  const lib = project("lib", "composer.json");
  const run = (cwd, fn) => runWithRequestContext(createStandaloneMcpRequestContext({
    cwd, env: { CODEX_HOME: base, PATH: bin }
  }), fn);
  return { base, front, back, lib, executable, run };
}

test("из соседнего проекта выбираются его настройки, локальный сервер или общий PATH", unix, async t => {
  const { base, front, back, lib, executable, run } = setup(t);
  const bin = join(front.root, "node_modules/.bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(front.root, "package.json"), "{}");
  const local = join(bin, "sample-ls");
  writeFileSync(local, "", { mode: 0o755 });
  const manager = { getClient: async (root, server) => server, releaseClient() {} };
  for (const [cwd, target, name, binary] of [
    [back.root, front, "front", local], [base, front, "front", local],
    [front.root, back, "back", executable], [front.root, lib, "lib", executable]
  ]) {
    await run(cwd, () => withLspClient(target.file, (server, root, file) => {
      assert.equal(root, target.root);
      assert.equal(file, target.file);
      assert.equal(server.initialization.settings.name, name);
      assert.equal(server.command[0], binary);
    }, "format", { manager }));
  }
  const linked = join(back.root, "link");
  symlinkSync(front.root, linked);
  await run(back.root, () => withLspClient(join(linked, "src/main.front"), (server, root) => {
    assert.equal(root, front.root);
    assert.equal(server.command[0], executable);
  }, "diagnostics", { manager }));
});

test("без TypeScript LSP проверка каталога не запускает Bun напрямую или через ссылку", unix, async t => {
  const { front, back, run } = setup(t);
  const bin = join(front.root, "node_modules/.bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(front.root, "bun.lock"), "");
  writeFileSync(join(front.root, "package.json"), "{}");
  const src = join(front.root, "typescript");
  mkdirSync(src);
  writeFileSync(join(src, "main.ts"), "");
  writeFileSync(join(bin, "bun"), '#!/bin/sh\necho called > "$0.called"\nexit 1\n', { mode: 0o755 });
  const linked = join(back.root, "linked-front");
  symlinkSync(src, linked);
  for (const filePath of [linked, src]) {
    const result = await run(back.root, () => executeLspDiagnostics({ filePath }));
    assert.throws(() => readFileSync(join(bin, "bun.called")), { code: "ENOENT" });
    assert.equal(result.details.errorKind, "missing_dependency");
    assert.match(result.content[0].text, /typescript-language-server/);
  }
});

test("виртуальные URI сохраняются вместе с файловыми путями в навигации и поиске символов", async t => {
  const { front, run } = setup(t);
  const manager = getLspManager();
  t.after(disposeDefaultLspManager);
  const uri = "jdt://contents/lib/Some%20Class.class?x=1#method";
  const range = { start: { line: 2, character: 4 }, end: { line: 2, character: 7 } };
  const locations = [{ uri: pathToFileURL(front.file).href, range }, { uri, range }];
  t.mock.method(manager, "getClient", async () => ({
    definition: async () => [{ targetUri: uri, targetRange: range }, { targetUri: locations[0].uri, targetRange: range }],
    references: async () => locations,
    workspaceSymbols: async () => locations.map(location => ({ name: "Foo", kind: 5, location }))
  }));
  t.mock.method(manager, "releaseClient", () => {});
  for (const name of ["goto_definition", "find_references", "symbols"]) {
    const args = name === "symbols" ? { scope: "workspace", query: "Foo" } : { line: 1, character: 0 };
    const result = await run(front.root, () => executeLspTool(name, { filePath: front.file, ...args }));
    const output = result.content[0].text;
    assert.ok(output.includes(front.file + ":3:4"), output);
    assert.ok(output.includes(uri + ":3:4"), output);
  }
});

test("общая диагностика применяет расширения и параметры каждого проекта отдельно", unix, async t => {
  const { base, run } = setup(t);
  const manager = getLspManager();
  t.after(disposeDefaultLspManager);
  const seen = [];
  t.mock.method(manager, "getClient", async (root, server) => ({
    diagnostics: async file => {
      seen.push([root, server.initialization.settings.name, file]);
      return { items: [] };
    }
  }));
  t.mock.method(manager, "releaseClient", () => {});
  const result = await run(base, () => executeLspDiagnostics({ filePath: base }));
  for (const name of ["front", "back", "lib"]) {
    assert.equal(result.details.checked["." + name], 1);
    assert.ok(seen.some(([root, label, file]) => root === join(base, name) &&
      label === name && file === join(root, "src/main." + name)));
  }
});

test("rename отделяет вложенный Git-репозиторий Composer от сервиса", unix, async t => {
  const { back, run } = setup(t);
  const pkg = join(back.root, "vendor/atlas/logger");
  mkdirSync(join(pkg, "src"), { recursive: true });
  writeFileSync(join(pkg, "composer.json"), "{}");
  const library = join(pkg, "src/Logger.sample");
  writeFileSync(library, "foo");
  const alias = join(back.root, "src/alias.sample");
  symlinkSync(library, alias);
  const manager = {
    async getClient(root, server) {
      const client = new LspClient(root, server);
      client.sendNotification = async () => {};
      client.sendRequest = async () => ({ documentChanges: targets.map(file => ({
        textDocument: { uri: pathToFileURL(file).href, version: null },
        edits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: "bar" }]
      })) });
      return client;
    },
    releaseClient() {}
  };
  let targets;
  const rename = file => run(back.root, () => withLspClient(file,
    client => client.rename(file, 1, 0, "bar"), "rename", { manager }));
  mkdirSync(join(pkg, ".git"));
  for (const target of [library, alias]) {
    targets = [back.file, target];
    const { apply } = await rename(back.file);
    assert.equal(apply.success, false);
    assert.match(apply.errors[0], /different project/);
    assert.equal(readFileSync(back.file, "utf8"), "foo");
    assert.equal(readFileSync(library, "utf8"), "foo");
  }
  targets = [library];
  assert.equal((await rename(library)).apply.success, true);
  assert.equal(readFileSync(library, "utf8"), "bar");
  rmSync(join(pkg, ".git"), { recursive: true });
  writeFileSync(library, "foo");
  targets = [back.file, library];
  assert.equal((await rename(back.file)).apply.success, true);
  assert.equal(readFileSync(library, "utf8"), "bar");
});

test("rename из бэка меняет фронт, но не разрешает серверу фронта менять бэк", unix, async t => {
  const { back, front, run } = setup(t);
  const manager = {
    async getClient(root, server) {
      const client = new LspClient(root, server);
      client.sendNotification = async () => {};
      client.sendRequest = async () => ({ changes: Object.fromEntries(
        targets.map(file => [pathToFileURL(file).href, [{
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: "bar"
        }]])
      ) });
      return client;
    },
    releaseClient() {}
  };
  const targets = [front.file, back.file];
  const rename = () => run(back.root, () => withLspClient(front.file,
    (client, root, file) => client.rename(file, 1, 0, "bar"), "rename", { manager }));
  const denied = await rename();
  assert.match(denied.apply.errors[0], /outside workspace/);
  assert.equal(readFileSync(front.file, "utf8"), "foo");
  targets.pop();
  assert.equal((await rename()).apply.success, true);
  assert.equal(readFileSync(front.file, "utf8"), "bar");
  assert.equal(readFileSync(back.file, "utf8"), "foo");
});
