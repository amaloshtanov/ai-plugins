import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeFilesViaDaemon } from "../runtime/daemon/client.js";
import { runLspPostToolUseHook } from "../runtime/hooks.js";
import { createLineDecoder, encodeJsonLine } from "../runtime/daemon/socket.js";

test("didClose пропускает отсутствующий сокет, но сообщает о неверном пути", {
  skip: process.platform === "win32"
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), "lsp-close-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const auth = join(dir, "daemon.auth");
  writeFileSync(auth, "fixture");
  const event = { tool_name: "apply_patch", tool_input: "*** Begin Patch\n*** Delete File: old.ts\n*** End Patch" };
  const hook = socket => runLspPostToolUseHook(event, assert.fail, undefined,
    (files, deadline) => closeFilesViaDaemon(files, deadline, { auth, socket }));
  assert.equal(await hook(join(dir, "daemon.sock")), "");
  assert.deepEqual(readdirSync(dir), ["daemon.auth"]);
  assert.match(await hook(join(auth, "daemon.sock")), /didClose failed: .*ENOTDIR/);
});

test("декодер сокета сохраняет UTF-8 на каждой границе двух сообщений", () => {
  const messages = [{ path: "проект/ёж.ts", newName: "цена" }, { message: "Ошибка 🛠️" }];
  const payload = Buffer.from(messages.map(encodeJsonLine).join(""));
  for (let split = 1; split < payload.length; split++) {
    const received = [];
    const decoder = createLineDecoder(value => received.push(value), assert.fail);
    decoder.push(payload.subarray(0, split));
    decoder.push(payload.subarray(split));
    assert.deepEqual(received, messages);
  }
  const received = [];
  const decoder = createLineDecoder(value => received.push(value), assert.fail);
  for (const byte of payload) decoder.push(Buffer.of(byte));
  assert.deepEqual(received, messages);
});
