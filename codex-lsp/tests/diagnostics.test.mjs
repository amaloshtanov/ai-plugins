import { LspClient } from "../runtime/lsp/client.js";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createStandaloneMcpRequestContext, runWithRequestContext } from "../runtime/context.js";
import { runLspPostToolUseHook } from "../runtime/hooks.js";
import { disposeDefaultLspManager, getLspManager } from "../runtime/lsp/pool.js";
import { executeLspDiagnostics } from "../runtime/tools/diagnostics.js";

function project(t) {
  const root = mkdtempSync(join(tmpdir(), "codex-lsp-check-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  return root;
}

const error = {
  severity: 1, source: "fixture", code: "X1",
  range: { start: { line: 0, character: 2 } }, message: "Invalid value"
};

test("строковый и объектный apply_patch проверяют файл после добавления нового языка", async t => {
  const root = project(t);
  const old = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = root;
  t.after(() => {
    if (old === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = old;
  });
  const patch = "*** Begin Patch\n*** Update File: a.example\n*** End Patch";
  const event = { session_id: "one", tool_name: "apply_patch", tool_input: patch };
  const seen = [];
  let details = { availability: { kind: "not_configured", extension: ".example" } };
  const check = async file => {
    seen.push(file);
    return { content: [{ text: "Произвольный перевод" }], details };
  };
  assert.equal(await runLspPostToolUseHook(event, check), "");
  event.tool_input = { input: patch };
  details = { diagnostics: [{ diagnostic: error }] };
  const report = JSON.parse(await runLspPostToolUseHook(event, check));
  assert.equal(report.decision, "block");
  assert.match(report.reason, /X1.*Invalid value/);
  assert.deepEqual(seen, ["a.example", "a.example"]);
  details = { diagnostics: [] };
  assert.equal(await runLspPostToolUseHook(event, check), "");
  details = { errorKind: "daemon_unreachable" };
  assert.equal(await runLspPostToolUseHook(event, check), "");
});

test("смешанный каталог включает языки пользователя и сохраняет общий лимит", async t => {
  const root = project(t);
  const src = join(root, "src");
  mkdirSync(src);
  const config = {
    example: { command: [process.execPath], extensions: [".example"] },
    demo: { command: [process.execPath], extensions: [".demo"] },
    typescript: { command: [join(root, "missing-ts-server")] }
  };
  writeFileSync(join(root, "lsp-client.json"), JSON.stringify({ lsp: config }));
  for (let i = 0; i < 80; i++) {
    writeFileSync(join(src, i + ".md"), "");
    writeFileSync(join(src, i + ".example"), "");
  }
  writeFileSync(join(src, "z.demo"), "");
  writeFileSync(join(src, "main.ts"), "");
  const manager = getLspManager();
  t.after(disposeDefaultLspManager);
  const client = { diagnostics: async () => ({ items: Array(5).fill(error) }) };
  t.mock.method(manager, "getClient", async () => client);
  t.mock.method(manager, "releaseClient", () => {});
  const context = createStandaloneMcpRequestContext({ cwd: root, env: { CODEX_HOME: root } });
  const result = await runWithRequestContext(context, () => executeLspDiagnostics({ filePath: src }));
  assert.deepEqual(result.details.checked, { ".example": 49, ".demo": 1 });
  assert.equal(result.details.unsupported, 80);
  assert.equal(result.details.missing, 1);
  assert.equal(result.details.totalDiagnostics, 250);
  assert.equal(result.details.diagnostics.length, 200);
  assert.equal(result.details.truncated, true);
  assert.match(result.content[0].text, /missing-ts-server/);
  assert.equal(manager.releaseClient.mock.callCount(), 50);
});

test("unchanged сохраняет сообщения и передаёт новый resultId в следующий запрос", async t => {
  const root = project(t);
  const file = join(root, "a.js");
  writeFileSync(file, "let x;");
  const client = new LspClient(root, { id: "fixture" });
  client.setDiagnosticPullSupported(true);
  const ids = [];
  client.sendRequest = async (method, params) => {
    assert.equal(method, "textDocument/diagnostic");
    assert.equal(Object.hasOwn(params, "identifier"), false);
    ids.push(params.previousResultId);
    assert.ok(ids.length <= 3, "лишний запрос диагностики");
    if (ids.length === 1) return { kind: "full", resultId: "1", items: [error] };
    return { kind: "unchanged", resultId: "2" };
  };
  for (const id of [undefined, "1", "2"]) {
    assert.deepEqual(await client.diagnostics(file), { items: [error] });
    assert.equal(ids.at(-1), id);
  }
  assert.equal(ids.length, 3);
});

test("unchanged после изменения файла без актуального кеша не вызывает повторных запросов", async t => {
  const root = project(t);
  const file = join(root, "a.js");
  writeFileSync(file, "let x;");
  const client = new LspClient(root, { id: "fixture" });
  client.setDiagnosticPullSupported(true);
  let calls = 0;
  client.sendRequest = async (method, params) => {
    assert.equal(params.previousResultId, undefined);
    if (++calls === 1) return { kind: "full", resultId: "1", items: [error] };
    assert.equal(calls, 2, "лишний запрос диагностики");
    return { kind: "unchanged", resultId: "2" };
  };
  await client.diagnostics(file);
  writeFileSync(file, "let y;");
  await assert.rejects(client.diagnostics(file), /unchanged.*previousResultId/);
  assert.equal(calls, 2);
});

test("молчание сервера отличается от публикации без ошибок", async t => {
  const root = project(t);
  const file = join(root, "a.js");
  writeFileSync(file, "let x;");
  const client = new LspClient(root, { id: "fixture" }, { diagnosticsFreshnessTimeoutMs: 0 });
  client.sendNotification = async () => {};
  const result = await client.diagnostics(file);
  assert.equal(result.transientError.kind, "freshness_timeout");
  const { uri, version } = client.documents.captureDiagnosticSnapshot(file);
  client.documents.recordPublishedDiagnostics({ uri, version, diagnostics: [] });
  assert.deepEqual(await client.diagnostics(file), { items: [] });
});

for (const action of ["close", "reopen", "change"]) {
  test("задержанный didChange не отправляет устаревший didSave после " + action, async t => {
    const root = project(t);
    const file = join(root, "a.js");
    const client = new LspClient(root, { id: "fixture" });
    const pending = Promise.withResolvers();
    const saves = [];
    client.sendNotification = async (method, params) => {
      if (method === "textDocument/didSave") saves.push(params.text);
      if (method === "textDocument/didChange" && params.contentChanges[0].text === "old")
        await pending.promise;
    };
    writeFileSync(file, "initial");
    await client.openFile(file);
    writeFileSync(file, "old");
    const changing = client.openFile(file);
    if (action !== "change") await client.documents.closeFile(file);
    if (action !== "close") {
      writeFileSync(file, "new");
      await client.openFile(file);
    }
    pending.resolve();
    await changing;
    assert.deepEqual(saves, action === "change" ? ["new"] : []);
  });
}

test("закрытие очищает диагностику, будит ожидающих и отделяет новую версию того же URI", async t => {
  const root = project(t);
  const file = join(root, "again.js");
  writeFileSync(file, "old");
  const client = new LspClient(root, { id: "fixture" });
  const calls = [];
  client.sendNotification = async method => calls.push(method);
  await client.openFile(file);
  const docs = client.documents;
  const { uri, version } = docs.captureDiagnosticSnapshot(file);
  const report = { uri, version, diagnostics: [error] };
  client.handlePublishDiagnostics(report);
  assert.deepEqual(client.getStoredDiagnostics(uri), [error]);
  const snapshot = docs.captureDiagnosticSnapshot(file);
  const waiting = docs.waitForDiagnosticsActivity(snapshot, 10000);
  rmSync(file);
  await docs.closeFile(snapshot.path);
  await waiting;
  await docs.closeFile(snapshot.path);
  client.handlePublishDiagnostics(report);
  assert.equal(client.diagnosticsStore.has(uri), false);
  assert.equal(docs.captureDiagnosticSnapshot(file), null);
  writeFileSync(file, "new");
  await client.openFile(file);
  client.handlePublishDiagnostics(report);
  assert.equal(docs.isCurrentSnapshot(snapshot), false);
  assert.deepEqual(client.getStoredDiagnostics(uri), []);
  assert.deepEqual(calls, ["textDocument/didOpen", "textDocument/didClose", "textDocument/didOpen"]);
});

test("срок каталога сохраняет готовые результаты и перечисляет незавершённые файлы", async t => {
  const root = project(t);
  const src = join(root, "src");
  mkdirSync(src);
  const files = Array.from({ length: 7 }, (_, index) => join(src, index + ".example"));
  for (const file of files) writeFileSync(file, "");
  writeFileSync(join(root, "lsp-client.json"), JSON.stringify({
    lsp: { sample: { command: [process.execPath], extensions: [".example"] } }
  }));
  const manager = getLspManager();
  t.after(disposeDefaultLspManager);
  const deadline = new AbortController();
  const client = {
    async diagnostics(file, signal) {
      if (file === files[0]) return { items: [error] };
      if (file === files[4]) setImmediate(() => deadline.abort(new DOMException("deadline", "TimeoutError")));
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    }
  };
  t.mock.method(manager, "getClient", async () => client);
  t.mock.method(manager, "releaseClient", () => {});
  const context = createStandaloneMcpRequestContext({ cwd: root, env: { CODEX_HOME: root } });
  const result = await runWithRequestContext(context, () => executeLspDiagnostics({ filePath: src }, deadline.signal));
  assert.equal(result.details.truncated, true);
  assert.deepEqual(result.details.checked, { ".example": 1 });
  assert.deepEqual(result.details.unchecked.sort(), files.slice(1));
  assert.match(result.content[0].text, /X1.*Invalid value/);
  assert.match(result.content[0].text, /Unchecked files \(6\)/);
  assert.equal(manager.getClient.mock.callCount(), 5);
});

test("хук объединяет найденные ошибки и незавершённые проверки, таймаут сам по себе не блокирует", async () => {
  const event = { tool_name: "Write", tool_input: { paths: ["ok.js", "slow.js"] } };
  const deadlines = [];
  const end = Date.now() + 500;
  const output = await runLspPostToolUseHook(event, async (file, deadlineAt) => {
    deadlines.push(deadlineAt);
    return file === "ok.js" ? { details: { diagnostics: [{ diagnostic: error }] } }
      : { details: { errorKind: "deadline" }, isError: true };
  }, end);
  assert.deepEqual(deadlines, [end, end]);
  assert.match(JSON.parse(output).reason, /X1.*Invalid value[\s\S]*slow.js/);
  const expired = await runLspPostToolUseHook(event, () => assert.fail("expired"), Date.now() - 1);
  assert.equal(JSON.parse(expired).decision, undefined);
  assert.match(expired, /Unchecked files: 2/);
});

test("разогрев сервера продолжается после истечения срока первого клиента", async t => {
  const manager = getLspManager();
  t.after(disposeDefaultLspManager);
  const ready = Promise.withResolvers();
  const client = { start: async () => {}, initialize: () => ready.promise, isAlive: () => true, stop: async () => {} };
  t.mock.method(manager, "clientFactory", () => client);
  const server = { id: "sample" };
  const abort = new AbortController();
  const first = manager.getClient("/project", server, abort.signal);
  abort.abort(new DOMException("deadline", "TimeoutError"));
  await assert.rejects(first);
  assert.equal(manager.isServerInitializing("/project", server), true);
  const second = manager.getClient("/project", server);
  ready.resolve();
  assert.equal(await second, client);
  manager.releaseClient("/project", server);
  assert.equal(manager.clientFactory.mock.callCount(), 1);
});

test("после Move to хук проверяет итоговые пути без ENOENT старого файла", async () => {
  const patch = [
    "*** Begin Patch", "*** Update File: старый файл.js", "*** Move to: новый файл.js",
    "@@", "-let x;", "+let y;", "*** Update File: keep.js", "@@", "-x", "+y", "*** End Patch"
  ].join("\r\n");
  for (const tool_input of [
    patch, { input: patch }, { patch, paths: ["старый файл.js"] },
    { patch, files: [{ path: "старый файл.js" }] },
    { files: [{ path: "старый файл.js", movePath: "новый файл.js" }, { path: "keep.js" }] },
    { changes: [{ file_path: "старый файл.js", move_path: "новый файл.js" }, { path: "keep.js" }] }
  ]) {
    const checked = [];
    const closed = [];
    const output = await runLspPostToolUseHook({ tool_name: "apply_patch", tool_input }, async file => {
      checked.push(file);
      if (file === "старый файл.js") throw new Error("ENOENT");
      return { details: { diagnostics: [] } };
    }, undefined, paths => closed.push(...paths));
    assert.deepEqual(closed, ["старый файл.js"]);
    assert.equal(output, "");
    assert.deepEqual(checked, ["новый файл.js", "keep.js"]);
  }
});

test("повторно созданный путь проверяется без didClose, удалённый закрывается", async () => {
  for (const [tool_input, expected] of [
    ["*** Begin Patch\n*** Update File: a.js\n*** Move to: b.js\n*** Add File: a.js\n+x\n*** Delete File: c.js\n*** End Patch", ["b.js", "a.js"]],
    [{ patch: "*** Begin Patch\n*** Delete File: ./a.js\n*** Add File: a.js\n+x\n*** Delete File: c.js\n*** End Patch" }, ["a.js"]],
    [{ changes: [{ path: "a.js", type: "delete" }, { path: "a.js", type: "add" }, { path: "c.js", type: "delete" }] }, ["a.js"]]
  ]) {
    const checked = [];
    const closed = [];
    await runLspPostToolUseHook({ tool_name: "apply_patch", tool_input }, async file => {
      checked.push(file);
      return { details: { diagnostics: [] } };
    }, undefined, paths => closed.push(...paths));
    assert.deepEqual(closed, ["c.js"]);
    assert.deepEqual(checked, expected);
  }
});
