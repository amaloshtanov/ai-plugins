import { deadlineSignal } from "../deadline.js";
import { isPlainRecord } from "../record.js";
import { authenticateMessage, CODEX_DAEMON_PROTOCOL_VERSION } from "./protocol.js";
import { runWithRequestContext, parseLspRequestContext } from "../context.js";

import { handleLspMcpRequest } from "../mcp/handler.js";
import { getLspManager } from "../lsp/pool.js";
import { isAbsolute } from "node:path";

const CONTEXT_KEY = "_context";

class InvalidDaemonRequestError extends Error {
  constructor() {
    super(...arguments);
    this.name = "InvalidDaemonRequestError";
  }
}

function extractRequestContext(raw) {
  if (!isPlainRecord(raw) || raw["method"] !== "tools/call")
    return { input: raw, context: undefined };
  const params = raw["params"];
  if (!isPlainRecord(params))
    throw new InvalidDaemonRequestError("Daemon tools/call params must be an object.");
  const args = params["arguments"];
  if (!isPlainRecord(args))
    throw new InvalidDaemonRequestError("Daemon tools/call arguments must be an object.");
  if (!Object.hasOwn(args, CONTEXT_KEY)) {
    throw new InvalidDaemonRequestError("Daemon tools/call arguments must include _context.");
  }
  const context = parseContext(args[CONTEXT_KEY]);
  const cleanedArgs = { ...args };
  delete cleanedArgs[CONTEXT_KEY];
  const cleaned = { ...raw, params: { ...params, arguments: cleanedArgs } };
  return { input: cleaned, context };
}

function handleDaemonMessage(raw, state) {
  const authenticated = authenticateMessage(raw, state.token);
  if ("error" in authenticated)
    return Promise.resolve(authenticated);
  if (authenticated.method === "codex-lsp/ping") {
    return Promise.resolve({
      jsonrpc: "2.0",
      id: authenticated.id,
      result: { protocolVersion: CODEX_DAEMON_PROTOCOL_VERSION, ...state.owner }
    });
  }
  if (authenticated.method === "codex-lsp/closeFiles") {
    return closeFiles(authenticated.id, authenticated.input.params.files);
  }
  if (authenticated.method === "$/cancelRequest") {
    const targetId = cancellationTargetId(authenticated.input);
    if (targetId !== undefined)
      state.activeRequests?.get(String(targetId))?.abort();
    return Promise.resolve(undefined);
  }
  let routed;
  try {
    routed = extractRequestContext(authenticated.input);
  } catch (error) {
    const message = error instanceof Error ? error.message : "invalid daemon request";
    return Promise.resolve({
      jsonrpc: "2.0",
      id: authenticated.id,
      error: { code: -32602, message, data: { code: "invalid_daemon_request" } }
    });
  }
  const { input, context } = routed;
  const key = routeRequestKey(authenticated.id);
  if (key === undefined || !state.activeRequests) {
    if (context)
      return runWithRequestContext(context, () => handleLspMcpRequest(input));
    return handleLspMcpRequest(input);
  }
  const controller = new AbortController;
  state.activeRequests.set(key, controller);
  const deadline = input.params?.deadlineAt;
  const signal = Number.isSafeInteger(deadline)
    ? deadlineSignal(deadline, controller.signal) : controller.signal;
  const options = { signal };
  const run = context ? runWithRequestContext(context, () => handleLspMcpRequest(input, options)) : handleLspMcpRequest(input, options);
  return run.finally(() => {
    if (state.activeRequests?.get(key) === controller)
      state.activeRequests.delete(key);
  });
}

async function closeFiles(id, paths) {
  try {
    if (!Array.isArray(paths) || !paths.every(path => typeof path === "string" && isAbsolute(path)))
      throw new Error("Expected absolute document paths");
    await getLspManager().closeFiles(paths);
    return { jsonrpc: "2.0", id, result: { content: [] } };
  } catch (error) {
    return { jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: error.message }] } };
  }
}

function routeRequestKey(id) {
  return typeof id === "string" || typeof id === "number" ? String(id) : undefined;
}

function cancellationTargetId(input) {
  const params = input["params"];
  if (!isPlainRecord(params))
    return;
  const id = params["id"];
  return typeof id === "string" || typeof id === "number" ? id : undefined;
}

function parseContext(value) {
  if (!isPlainRecord(value))
    throw new InvalidDaemonRequestError("LSP request _context must be an object.");
  return parseLspRequestContext(value);
}

export { CONTEXT_KEY, handleDaemonMessage };
