import { INIT_TIMEOUT_MS, REQUEST_TIMEOUT_MS } from "./lsp/timers.js";

// Время на старт демона, инициализацию и два запроса rename. У MCP ещё 5 с на доставку.
export const TOOL_TIMEOUT_MS = 10000 + INIT_TIMEOUT_MS + 2 * REQUEST_TIMEOUT_MS;
export const HOOK_TIMEOUT_MS = 12000;
export const RESPONSE_MARGIN_MS = 1000;

export function deadlineSignal(deadlineAt, parent) {
  const ms = deadlineAt - Date.now();
  const timeout = ms <= 0
    ? AbortSignal.abort(new DOMException("Deadline exceeded", "TimeoutError"))
    : AbortSignal.timeout(ms);
  return parent ? AbortSignal.any([parent, timeout]) : timeout;
}

export function timedOut(signal) {
  return signal?.aborted && signal.reason?.name === "TimeoutError";
}

export function awaitWithSignal(promise, signal) {
  if (!signal)
    return promise;
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled)
        return;
      settled = true;
      reject(signal.reason);
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then((value) => {
      if (settled)
        return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    }, (err) => {
      if (settled)
        return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      reject(err);
    });
  });
}
