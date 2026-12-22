#!/usr/bin/env node
const { writeFileSync } = require("node:fs");

function send(message) {
  const response = JSON.stringify({ jsonrpc: "2.0", ...message });
  process.stdout.write("Content-Length: " + Buffer.byteLength(response) + "\r\n\r\n" + response);
}

let settingsPending = false;
let pendingSymbols;
let renameCount = 0;
let waitingRename;
let pullEnabled = false;

function handle({ method, id, params, result }) {
  if (method === "initialized") {
    send({ id: "folders", method: "workspace/workspaceFolders" });
    return;
  }
  if (id === "folders") {
    writeFileSync("folders.json", JSON.stringify(result ?? null));
    return;
  }
  if (method === "textDocument/diagnostic" && pullEnabled) {
    writeFileSync("pulled", JSON.stringify(params));
    send({ id, result: { kind: "full", items: [] } });
    return;
  }
  if (method === "textDocument/rename") {
    const edits = [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } }, newText: "changed" }];
    const response = { id, result: { changes: { [params.textDocument.uri]: edits } } };
    if (++renameCount === 1) send(response);
    else {
      waitingRename = response;
      writeFileSync("rename.pending", String(id));
    }
    return;
  }
  if (method === "$/cancelRequest" && params.id === waitingRename?.id) {
    writeFileSync("rename.cancelled", String(params.id));
    send(waitingRename);
    return;
  }
  if (method === "workspace/didChangeConfiguration") {
    writeFileSync("settings.json", JSON.stringify(params.settings));
    settingsPending = true;
    send({ id: "settings", method: "workspace/configuration",
      params: { items: [{ section: "" }, { section: "vtsls" }, { section: "vtsls.autoUseWorkspaceTsdk" }] } });
    return;
  }
  if (id === "settings") {
    writeFileSync("configuration.json", JSON.stringify(result));
    settingsPending = false;
    if (pendingSymbols !== undefined) send({ id: pendingSymbols, result: null });
    return;
  }
  if (method === "textDocument/didOpen") {
    writeFileSync("language", params.textDocument.languageId);
    if (!pullEnabled) send({ method: "textDocument/publishDiagnostics", params: {
      uri: params.textDocument.uri, version: params.textDocument.version, diagnostics: []
    } });
  }
  if (method === "textDocument/didClose") {
    writeFileSync("closed", params.textDocument.uri);
  }
  if (method === "textDocument/documentSymbol" && settingsPending) {
    pendingSymbols = id;
    return;
  }
  if (id === undefined) return;
  if (method === "initialize") {
    writeFileSync("workspace-edit.json", JSON.stringify(params.capabilities.workspace.workspaceEdit));
    writeFileSync("initial-folders.json", JSON.stringify(params.workspaceFolders));
    pullEnabled = !!params.capabilities.textDocument.diagnostic;
    const capabilities = { documentSymbolProvider: true };
    if (pullEnabled) capabilities.diagnosticProvider = { identifier: "fixture-check", interFileDependencies: false, workspaceDiagnostics: false };
    send({ id, result: { capabilities } });
    return;
  }
  send({ id, result: null });
}

let pending = Buffer.alloc(0);
process.stdin.on("data", chunk => {
  pending = Buffer.concat([pending, chunk]);
  while (pending.length) {
    const end = pending.indexOf("\r\n\r\n");
    if (end < 0) return;
    const length = Number(/Content-Length: (\d+)/i.exec(pending.toString("ascii", 0, end))[1]);
    const next = end + 4 + length;
    if (pending.length < next) return;
    handle(JSON.parse(pending.toString("utf8", end + 4, next)));
    pending = pending.subarray(next);
  }
});
