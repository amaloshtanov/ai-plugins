import { DaemonRequestCancelledError, DaemonRequestTimedOutError } from "./errors.js";

function daemonFailureResult(paths, error, mutating = false) {
  if (mutating && error?.requestWritten) {
    return {
      isError: true,
      content: [{ type: "text", text: error.message + ". File changes may have been applied. Check the files before retrying." }],
      details: { errorKind: "mutation_outcome_unknown" }
    };
  }
  if (error instanceof DaemonRequestCancelledError)
    return daemonCancelledResult(paths);
  if (error instanceof DaemonRequestTimedOutError)
    return daemonTimedOutResult(paths, error.timeoutMs);
  return daemonUnreachableResult(paths, error);
}

function daemonCancelledResult(paths) {
  const text = [
    "LSP daemon request cancelled: the caller aborted this request (for example, the turn was interrupted).",
    "The request was cancelled. Check the current state before retrying.",
    `Socket: ${paths.socket}`
  ].join("\n");
  return { content: [{ type: "text", text }], isError: true };
}

function daemonTimedOutResult(paths, timeoutMs) {
  const text = [
    `LSP daemon request timed out after ${timeoutMs}ms: the daemon did not respond in time.`,
    "The daemon stays available but may be busy. Retry when you are ready.",
    `Socket: ${paths.socket}`,
    `Logs: ${paths.log}`
  ].join("\n");
  return { content: [{ type: "text", text }], isError: true, details: { errorKind: "deadline", error: text } };
}

function daemonUnreachableResult(paths, error) {
  const text = [
    `LSP daemon unreachable: ${errorText(error)}.`,
    "The MCP server is a thin proxy and never runs language servers in-process.",
    `Socket: ${paths.socket}`,
    `Logs: ${paths.log}`,
    "The daemon is auto-started on demand and will be retried on the next request."
  ].join("\n");
  return { content: [{ type: "text", text }], isError: true, details: { errorKind: "daemon_unreachable" } };
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

export { daemonFailureResult };
