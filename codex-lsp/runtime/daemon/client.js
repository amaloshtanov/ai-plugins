import { daemonPaths } from "./paths.js";
import { ensureDaemonRunning, probeDaemon, DaemonUnreachableError } from "./start.js";
import { setTimeout as delay } from "node:timers/promises";
import {
  DaemonRequestCancelledError,
  DaemonRequestError,
  DaemonAuthenticationRejectedError,
  DaemonRequestTimedOutError
} from "./errors.js";
import { readAuthToken, authEnvelope, isAuthErrorResponse } from "./protocol.js";
import { daemonFailureResult } from "./failure.js";
import { createStandaloneMcpRequestContext, parseLspRequestContext } from "../context.js";
import { CONTEXT_KEY } from "./routing.js";
import { connect } from "node:net";
import { resolve } from "node:path";
import { encodeJsonLine, createLineDecoder } from "./socket.js";

import { isPlainRecord } from "../record.js";

import { TOOL_TIMEOUT_MS, RESPONSE_MARGIN_MS, deadlineSignal } from "../deadline.js";

const STARTUP_BACKOFF_MS = [0, 100, 300];

let nextProxyRequestId = 1;

async function callToolViaDaemon(name, args, options) {
  const context = requireContext(options.context);
  const paths = options.paths ?? daemonPaths();
  const ensure = options.ensure ?? ((ensurePaths, signal) => ensureDaemonRunning(ensurePaths, undefined, signal === undefined ? {} : { signal }));
  const timeoutMs = options.requestTimeoutMs ?? TOOL_TIMEOUT_MS;
  const deadlineAt = options.deadlineAt ?? (options.receivedAt ?? Date.now()) + timeoutMs;
  const startupSignal = deadlineSignal(deadlineAt, options.signal);
  const requestArgs = withContext(args, context);
  const probe = options.probe ?? ((probePaths, signal) => probeDaemon(probePaths, undefined, signal));
  const sleep = options.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }));
  let lastError;
  let authRefreshUsed = false;
  for (const [attempt, backoffMs] of STARTUP_BACKOFF_MS.entries()) {
    try {
      if (backoffMs > 0)
        await sleep(backoffMs, startupSignal);
      startupSignal.throwIfAborted();
      if (attempt === 0) {
        await ensureDaemonAvailable(paths, ensure, startupSignal);
      } else if (!await probe(paths, startupSignal)) {
        throw new DaemonUnreachableError(paths.socket);
      }
      const token = readAuthToken(paths);
      if (!token)
        throw new DaemonRequestError("daemon auth token missing", false);
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) throw new DaemonRequestTimedOutError(false, timeoutMs);
      const sendOptions = {
        timeoutMs: remaining,
        deadlineAt: deadlineAt - Math.min(RESPONSE_MARGIN_MS, Math.floor(remaining / 4)),
        signal: options.signal
      };
      return await sendRequest(paths, token, "tools/call", { name, arguments: requestArgs }, sendOptions);
    } catch (error) {
      if (options.signal?.aborted) {
        lastError = new DaemonRequestCancelledError(error.requestWritten === true);
        break;
      }
      if (startupSignal.aborted || error instanceof DaemonRequestTimedOutError) {
        lastError = new DaemonRequestTimedOutError(error.requestWritten === true, timeoutMs);
        break;
      }
      lastError = error;
      if (error instanceof DaemonAuthenticationRejectedError && !authRefreshUsed) {
        authRefreshUsed = true;
        continue;
      }
      if (error instanceof DaemonRequestCancelledError)
        break;
      if (error instanceof DaemonRequestError && (error.requestWritten || !isRetryableTool(name)))
        break;
    }
  }
  return daemonFailureResult(paths, lastError, !isRetryableTool(name));
}

function callDiagnosticsViaDaemon(filePath, options) {
  return callToolViaDaemon("diagnostics", { filePath, severity: "error" }, options);
}

export async function closeFilesViaDaemon(files, deadlineAt, paths = daemonPaths()) {
  const token = readAuthToken(paths);
  if (!token) return;
  const { cwd } = currentRequestContext();
  const timeoutMs = Math.min(1500, deadlineAt - Date.now());
  if (timeoutMs <= 0) throw new Error("deadline exceeded");
  const params = { files: files.map(file => resolve(cwd, file)) };
  try {
    const result = await sendRequest(paths, token, "codex-lsp/closeFiles", params, { timeoutMs, deadlineAt });
    if (result.isError) throw new Error(result.content[0].text);
  } catch (error) {
    // После остановки демона файл авторизации остаётся, а открытых документов уже нет.
    if (error instanceof DaemonRequestError && !error.requestWritten && error.cause?.code === "ENOENT") return;
    throw error;
  }
}

function currentRequestContext(env = process.env) {
  return createStandaloneMcpRequestContext({ env });
}

function requireContext(context) {
  if (!context)
    throw new DaemonRequestError("daemon tool context is required", false);
  return parseLspRequestContext(context);
}

function withContext(args, context) {
  return { ...args, [CONTEXT_KEY]: context };
}

function ensureDaemonAvailable(paths, ensure, signal) {
  if (!signal)
    return ensure(paths);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (run) => {
      if (settled)
        return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      run();
    };
    const onAbort = () => finish(() => reject(new DaemonRequestCancelledError(false)));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve().then(() => ensure(paths, signal)).then(() => finish(() => resolve()), (error) => finish(() => reject(signal.aborted ? new DaemonRequestCancelledError(false) : error)));
  });
}

function sendRequest(paths, token, method, params, options) {
  return new Promise((resolve, reject) => {
    const socket = connect(paths.socket);
    const requestId = allocateProxyRequestId();
    let settled = false;
    let requestWritten = false;
    const cancelPayload = () => encodeJsonLine({
      jsonrpc: "2.0",
      method: "$/cancelRequest",
      params: { _codexLsp: authEnvelope(token), id: requestId }
    });
    const finish = (run) => {
      if (settled)
        return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      run();
    };
    const sendCancel = () => {
      if (requestWritten && socket.writable) socket.write(cancelPayload());
    };
    const onAbort = () => {
      if (!requestWritten) {
        finish(() => reject(new DaemonRequestCancelledError(false)));
        return;
      }
      // После отправки запись могла начаться. Ждём фактический результат до дедлайна.
      sendCancel();
    };
    const timer = setTimeout(() => {
      sendCancel();
      finish(() => reject(new DaemonRequestTimedOutError(requestWritten, options.timeoutMs)));
    }, options.timeoutMs);
    timer.unref();
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const decoder = createLineDecoder((message) => {
      if (isAuthErrorResponse(message)) {
        finish(() => reject(new DaemonAuthenticationRejectedError));
        return;
      }
      const result = toToolResult(message, requestId);
      if (result)
        finish(() => resolve(result));
      else
        finish(() => reject(new DaemonRequestError("invalid daemon response", requestWritten)));
    });
    socket.once("connect", () => {
      const payload = encodeJsonLine({
        jsonrpc: "2.0",
        id: requestId,
        method,
        params: { ...params, _codexLsp: authEnvelope(token), deadlineAt: options.deadlineAt }
      });
      if (settled) return;
      requestWritten = true;
      socket.write(payload);
    });
    socket.on("data", (chunk) => decoder.push(chunk));
    socket.once("error", (error) => finish(() => reject(new DaemonRequestError(error.message, requestWritten, { cause: error }))));
    socket.once("close", () => finish(() => reject(new DaemonRequestError("daemon connection closed", requestWritten))));
  });
}

function toToolResult(message, requestId) {
  if (!isPlainRecord(message) || message["id"] !== requestId)
    return null;
  const result = message["result"];
  if (!isPlainRecord(result) || !Array.isArray(result["content"]))
    return null;
  return {
    content: result["content"],
    isError: result["isError"] === true,
    details: result["details"]
  };
}

function allocateProxyRequestId() {
  const id = nextProxyRequestId;
  nextProxyRequestId += 1;
  if (nextProxyRequestId > Number.MAX_SAFE_INTEGER)
    nextProxyRequestId = 1;
  return id;
}

function isRetryableTool(name) {
  return !["rename", "lsp_rename", "format", "lsp_format"].includes(name);
}

export { callDiagnosticsViaDaemon, currentRequestContext, callToolViaDaemon };
