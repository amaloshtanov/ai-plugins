import manifest from "../package.json" with { type: "json" };
import { timedOut } from "../deadline.js";
import { isPlainRecord } from "../record.js";
import { errorResponse, jsonRpcId, successResponse } from "./responses.js";

import { LSP_MCP_TOOLS, executeLspTool, coerceToolArguments } from "../tools/registry.js";

const SERVER_NAME = "lsp";

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

async function handleLspMcpRequest(input, options = {}) {
  if (!isPlainRecord(input)) {
    return errorResponse(null, -32600, "Invalid Request");
  }
  const id = jsonRpcId(input["id"]);
  const method = input["method"];
  if (method === "notifications/initialized")
    return;
  if (method === "ping")
    return successResponse(id, {});
  if (method === "initialize") {
    const protocolVersion = requestedProtocolVersion(input["params"]);
    return successResponse(id, {
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: SERVER_NAME, version: manifest.version },
      protocolVersion
    });
  }
  if (method === "tools/list") {
    return successResponse(id, { tools: LSP_MCP_TOOLS.map(describeTool) });
  }
  if (method === "tools/call") {
    return handleToolCall(id, input["params"], options.signal);
  }
  return errorResponse(id, -32601, `Method not found: ${String(method)}`);
}

async function handleToolCall(id, params, signal) {
  if (!isPlainRecord(params) || typeof params["name"] !== "string") {
    return errorResponse(id, -32602, "tools/call requires params.name");
  }
  try {
    const result = await executeLspTool(params["name"], coerceToolArguments(params["arguments"]), signal);
    return successResponse(id, {
      content: result.content,
      isError: result.isError ?? false,
      details: result.details
    });
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error;
    }
    if (timedOut(signal) && ["diagnostics", "lsp_diagnostics"].includes(params.name)) {
      const message = "Diagnostics incomplete: time limit reached. Retry the file explicitly.";
      return successResponse(id, {
        content: [{ type: "text", text: message }], isError: true,
        details: { errorKind: "deadline", error: message }
      });
    }
    return successResponse(id, {
      content: [{ type: "text", text: error.message }],
      isError: true
    });
  }
}

function describeTool(tool) {
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema
  };
}

function requestedProtocolVersion(params) {
  const requested = isPlainRecord(params) ? params["protocolVersion"] : undefined;
  return typeof requested === "string" && PROTOCOL_VERSIONS.includes(requested) ? requested : "2025-06-18";
}

export { handleLspMcpRequest };
