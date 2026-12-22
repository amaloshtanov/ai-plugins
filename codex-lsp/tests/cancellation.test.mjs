import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { createServer } from "node:net";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { runJsonRpcStdioServer } from "../runtime/mcp/stdio.js";
import { JsonRpcConnection } from "../runtime/lsp/json-rpc.js";
import { callToolViaDaemon } from "../runtime/daemon/client.js";
import { createStandaloneMcpRequestContext } from "../runtime/context.js";

test("отмена в очереди не запускает инструмент и не касается активного запроса", { timeout: 3000 }, async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const calls = [];
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const server = runJsonRpcStdioServer({
    input, output,
    handler: async ({ id }, { signal }) => {
      calls.push(id);
      if (id === 0) {
        started.resolve(signal);
        await release.promise;
      }
      return { id, result: {} };
    }
  });
  const send = payload => input.write(JSON.stringify({ jsonrpc: "2.0", ...payload }) + "\n");
  send({ method: "tools/call", id: 0 });
  const active = await started.promise;
  send({ method: "tools/call", id: "0" });
  send({ method: "tools/call", id: 2 });
  for (const requestId of ["0", "0", "unknown"])
    send({ method: "notifications/cancelled", params: { requestId } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [0]);
  assert.equal(active.aborted, false);
  release.resolve();
  input.end();
  await server;
  assert.deepEqual(calls, [0, 2]);
  const replies = output.read().toString().trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(replies.map(reply => reply.id), [0, 2]);
});

test("заранее отменённый LSP-запрос не отправляется и не зависает", async () => {
  const output = new PassThrough();
  const rpc = new JsonRpcConnection(new PassThrough(), output);
  await assert.rejects(rpc.sendRequest("textDocument/rename", {}, { signal: AbortSignal.abort() }),
    { name: "AbortError" });
  assert.equal(rpc.pendingRequestCount(), 0);
  assert.equal(output.readableLength, 0);
});

for (const disconnected of [false, true]) {
  test(disconnected ? "обрыв после отмены оставляет результат записи неизвестным" :
    "после поздней отмены прокси возвращает фактический результат записи",
  { skip: process.platform === "win32", timeout: 4000 }, async t => {
    const cwd = mkdtempSync(join(tmpdir(), "lsp-cancel-"));
    const paths = { socket: join(cwd, "test.sock"), auth: join(cwd, "auth") };
    writeFileSync(paths.auth, "fixture");
    const abort = new AbortController();
    const daemon = createServer();
    const sockets = new Set();
    t.after(() => {
      for (const socket of sockets) socket.destroy();
      daemon.close();
      rmSync(cwd, { force: true, recursive: true });
    });
    let requests = 0;
    daemon.on("connection", socket => {
      sockets.add(socket);
      let id;
      createInterface({ input: socket }).on("line", line => {
        const request = JSON.parse(line);
        if (request.method === "tools/call") {
          requests++;
          id = request.id;
          abort.abort();
          return;
        }
        assert.equal(request.method, "$/cancelRequest");
        assert.equal(request.params.id, id);
        if (disconnected) socket.destroy();
        else socket.end(JSON.stringify({ jsonrpc: "2.0", id, result: {
          content: [{ type: "text", text: "Applied" }], details: { lateAbort: true }
        } }) + "\n");
      });
    });
    daemon.listen(paths.socket);
    await once(daemon, "listening");
    const result = await callToolViaDaemon("rename", {}, {
      paths, signal: abort.signal, ensure: async () => {}, requestTimeoutMs: 2000,
      context: createStandaloneMcpRequestContext({ cwd, env: {} })
    });
    assert.equal(requests, 1);
    if (disconnected) {
      assert.equal(result.isError, true);
      assert.equal(result.details.errorKind, "mutation_outcome_unknown");
    } else {
      assert.equal(result.details.lateAbort, true);
      assert.equal(result.content[0].text, "Applied");
    }
  });
}
