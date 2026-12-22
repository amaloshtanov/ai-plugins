function successResponse(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function errorResponse(id, code, message, data) {
  return { jsonrpc: "2.0", id, error: data === undefined ? { code, message } : { code, message, data } };
}

function jsonRpcId(value) {
  return typeof value === "string" || typeof value === "number" || value === null ? value : null;
}

function messageFromError(error) {
  return error instanceof Error ? error.message : String(error);
}

export { successResponse, jsonRpcId, errorResponse, messageFromError };
