import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { once } from "node:events";
import { mergeServers } from "../runtime/servers.js";

const { version } = JSON.parse(readFileSync(new URL("../runtime/package.json", import.meta.url), "utf8"));
const entry = fileURLToPath(new URL("../runtime/start.mjs", import.meta.url));

test("проект уточняет параметры выбранного сервера, команды и env задаёт пользователь", () => {
  const builtins = { typescript: { command: ["ts"], extensions: [".ts"], initialization: { tsOnly: true } } };
  const user = { typescript: { command: ["vtsls", "--stdio"], env: { KEY: "user" },
    initialization: { settings: { keep: true, options: [1, 2] } } } };
  const project = {
    unknown: { command: ["unknown"], extensions: [".unknown"] },
    typescript: { command: ["other"], env: { KEY: "project" },
      initialization: { settings: { added: true, options: [3] } } }
  };
  const servers = mergeServers(builtins, user, project);
  assert.equal(servers.length, 1);
  const [server] = servers;
  assert.deepEqual(server.command, user.typescript.command);
  assert.deepEqual(server.extensions, [".ts"]);
  assert.deepEqual(server.env, user.typescript.env);
  assert.deepEqual(server.initialization, { settings: { keep: true, added: true, options: [3] } });
  assert.deepEqual(mergeServers(builtins, user, { typescript: { disabled: true } }), []);
});

test("явный выбор исключает подмену, появившийся сервер доступен в той же сессии", {
  skip: process.platform === "win32", timeout: 30000
}, async t => {
  const cwd = mkdtempSync(join(tmpdir(), "codex-lsp-"));
  const home = join(cwd, "profile");
  const runtime = join(cwd, "run");
  const env = { ...process.env, CODEX_HOME: home, CODEX_LSP_RUNTIME_DIR: runtime, PLUGIN_DATA: join(cwd, "data") };
  for (const key of Object.keys(env)) {
    if (key.startsWith("LSP_TOOLS_MCP_")) delete env[key];
  }
  mkdirSync(home);
  const executable = join(cwd, "custom-server");
  const file = join(cwd, "sample.example");
  writeFileSync(file, "sample");
  writeFileSync(join(home, "lsp-client.json"), JSON.stringify({ lsp: {
    custom: { command: [executable], extensions: [".example"], languageId: "example", initialization: { settings: { vtsls: { autoUseWorkspaceTsdk: true } } } },
    fallback: { command: [process.execPath, "--version"], extensions: [".example"] }
  }}));
  const child = spawn(process.execPath, [entry, "mcp"], { cwd, env, stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  t.after(async () => {
    child.stdin.end();
    if (child.exitCode === null && !child.signalCode) await once(child, "exit");
    const pidFile = join(runtime, "lsp-daemon", "v" + version, "daemon.pid");
    try {
      const pid = Number(readFileSync(pidFile, "utf8"));
      if (Number.isSafeInteger(pid) && pid > 1) process.kill(pid, "SIGTERM");
    } catch (error) {
      if (!["ESRCH", "ENOENT"].includes(error.code)) throw error;
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
  let id = 0;
  async function rpc(method, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    const response = JSON.parse((await lines.next()).value);
    assert.equal(response.error, undefined);
    return response.result;
  }
  function hook(name = "post-tool-use", event = { tool_name: "Write", tool_input: { file_path: file } }) {
    const input = JSON.stringify({ session_id: "one", ...event });
    const result = spawnSync(process.execPath, [entry, "hook", name], { cwd, env, input, encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  const initialized = await rpc("initialize", { protocolVersion: "2025-03-26" });
  const plugin = JSON.parse(readFileSync(new URL("../.codex-plugin/plugin.json", import.meta.url), "utf8"));
  assert.equal(initialized.serverInfo.version, plugin.version);
  assert.equal((await rpc("tools/list")).tools.length, 8);
  assert.match(hook(), /custom-server/);
  assert.equal(hook(), "");
  hook("post-compact");
  assert.match(hook(), /custom-server/);
  writeFileSync(executable, readFileSync(new URL("./fixture.cjs", import.meta.url)), { mode: 0o700 });
  const result = await rpc("tools/call", { name: "symbols", arguments: { filePath: file, scope: "document" } });
  assert.match(result.content[0].text, /No symbols found/);
  assert.equal(readFileSync(join(cwd, "language"), "utf8"), "example");
  const capabilities = JSON.parse(readFileSync(join(cwd, "workspace-edit.json"), "utf8"));
  assert.equal(capabilities.documentChanges, true);
  assert.equal("resourceOperations" in capabilities, false);
  const settings = JSON.parse(readFileSync(join(cwd, "settings.json"), "utf8"));
  assert.equal(settings.vtsls.autoUseWorkspaceTsdk, true);
  const responses = JSON.parse(readFileSync(join(cwd, "configuration.json"), "utf8"));
  assert.deepEqual(responses, [settings, settings.vtsls, true]);

  // Сервер удерживает второй ответ до отмены, затем присылает уже устаревшие правки.
  async function marker(name) {
    const path = join(cwd, name);
    for (let i = 0; i < 250 && !existsSync(path); i++) await delay(10);
    return readFileSync(path, "utf8");
  }
  await t.test("workspaceFolders возвращает корень из initialize", async () => {
    const folders = JSON.parse(await marker("folders.json"));
    assert.deepEqual(folders, [{ uri: pathToFileURL(cwd).href, name: "workspace" }]);
    assert.deepEqual(folders, JSON.parse(await marker("initial-folders.json")));
  });
  await t.test("сервер включает pull только при объявленной поддержке клиента", async () => {
    const report = await rpc("tools/call", { name: "diagnostics", arguments: { filePath: file } });
    assert.equal(report.isError, false);
    assert.equal(report.content[0].text, "No diagnostics found");
    const request = JSON.parse(readFileSync(join(cwd, "pulled"), "utf8"));
    assert.equal(request.textDocument.uri, pathToFileURL(file).href);
    assert.equal(request.identifier, "fixture-check");
  });
  const rename = rpc("tools/call", {
    name: "rename", arguments: { filePath: file, line: 1, character: 0, newName: "changed" }
  });
  const pending = await marker("rename.pending");
  child.stdin.write(JSON.stringify({
    jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id }
  }) + "\n");
  assert.equal((await rename).isError, true);
  assert.equal(await marker("rename.cancelled"), pending);
  const next = await rpc("tools/call", { name: "symbols", arguments: { filePath: file, scope: "document" } });
  assert.match(next.content[0].text, /No symbols found/);
  assert.equal(readFileSync(file, "utf8"), "sample");

  await t.test("перенос закрывает старый URI, удаление закрывает новый без повторной диагностики", async () => {
    const moved = join(cwd, "moved.example");
    const patch = body => hook("post-tool-use", {
      tool_name: "apply_patch", tool_input: "*** Begin Patch\n" + body + "\n*** End Patch"
    });
    renameSync(file, moved);
    assert.equal(patch("*** Update File: sample.example\n*** Move to: moved.example"), "");
    assert.equal(await marker("closed"), pathToFileURL(file).href);
    rmSync(join(cwd, "closed"));
    rmSync(moved);
    assert.equal(patch("*** Delete File: moved.example"), "");
    assert.equal(await marker("closed"), pathToFileURL(moved).href);
  });
});
