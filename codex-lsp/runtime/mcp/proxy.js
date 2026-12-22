import { daemonPaths } from "../daemon/paths.js";
import { createStandaloneMcpRequestContext, runWithRequestContext } from "../context.js";
import { runJsonRpcStdioServer } from "./stdio.js";
import { handleLspMcpRequest } from "./handler.js";
import { callToolViaDaemon } from "../daemon/client.js";
import { successResponse, jsonRpcId } from "./responses.js";
import { isPlainRecord } from "../record.js";
import { delimiter, isAbsolute, basename, dirname } from "node:path";

import { existsSync, realpathSync } from "node:fs";

const DEFAULT_STARTUP_TIMEOUT_MS = 1e4;

async function runMcpStdioProxy(options = {}) {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const lifecycleController = new AbortController;
  const abortFromInput = () => lifecycleController.abort();
  let startupExpired = false;
  let startupTimer;
  const clearStartupWatchdog = () => {
    if (startupTimer === undefined)
      return;
    clearTimeout(startupTimer);
    startupTimer = undefined;
  };
  input.once("end", abortFromInput);
  input.once("close", abortFromInput);
  if (startupTimeoutMs > 0) {
    startupTimer = setTimeout(() => {
      startupExpired = true;
      input.destroy();
      try {
        stderr.write(`[lsp-daemon] no MCP request received within ${startupTimeoutMs}ms; exiting
`);
      } catch (error) {
        if (stderr !== process.stderr) {
          process.stderr.write(`[lsp-daemon] startup diagnostic failed: ${error instanceof Error ? error.message : String(error)}
`);
        }
      }
    }, startupTimeoutMs);
  }
  try {
    const paths = options.paths ?? daemonPaths();
    const env = options.env ?? process.env;
    const cwd = options.cwd ?? inferCodexProjectCwd(env["LSP_TOOLS_MCP_PROJECT_CONFIG"]);
    const contextEnv = cwd === undefined ? env : canonicalizeContextEnv(env);
    const contextInput = {
      env: contextEnv,
      ...cwd === undefined ? {} : { cwd },
      ...options.homeDir === undefined ? {} : { homeDir: options.homeDir }
    };
    const context = options.context ?? createStandaloneMcpRequestContext(contextInput);
    const callOptions = {
      paths,
      context,
      ...options.ensure ? { ensure: options.ensure } : {},
      signal: lifecycleController.signal
    };
    await runJsonRpcStdioServer({
      input,
      output,
      idleTimeoutMs: 0,
      parentWatchdog: options.parentWatchdog ?? {},
      handler: (request, requestOptions) => {
        clearStartupWatchdog();
        return runWithRequestContext(context, () => handleProxyRequest(request, requestOptions));
      },
      handlerOptions: callOptions,
      onHandlerError: (error) => {
        stderr.write(`[lsp-daemon] proxy error: ${error instanceof Error ? error.message : String(error)}
`);
      }
    });
  } catch (error) {
    if (!startupExpired || !isPrematureCloseError(error))
      throw error;
  } finally {
    if (startupTimer !== undefined)
      clearTimeout(startupTimer);
    input.removeListener("end", abortFromInput);
    input.removeListener("close", abortFromInput);
  }
}

function isPrematureCloseError(error) {
  return error instanceof Error && Reflect.get(error, "code") === "ERR_STREAM_PREMATURE_CLOSE";
}

async function handleProxyRequest(parsed, callOptions) {
  const toolCall = asToolCall(parsed);
  if (!toolCall)
    return handleLspMcpRequest(parsed);
  const result = await callToolViaDaemon(toolCall.name, toolCall.args, callOptions);
  return successResponse(toolCall.id, {
    content: result.content,
    isError: result.isError ?? false,
    details: result.details
  });
}

function asToolCall(parsed) {
  if (!isPlainRecord(parsed) || parsed["method"] !== "tools/call")
    return null;
  const params = parsed["params"];
  if (!isPlainRecord(params) || typeof params["name"] !== "string")
    return null;
  const args = params["arguments"];
  return { id: jsonRpcId(parsed["id"]), name: params["name"], args: isPlainRecord(args) ? args : {} };
}

function inferCodexProjectCwd(projectConfigEnv) {
  if (!projectConfigEnv)
    return;
  for (const entry of projectConfigEnv.split(delimiter)) {
    const projectRoot = projectRootFromCodexConfigPath(entry);
    if (projectRoot)
      return projectRoot;
  }
  return;
}

function canonicalizeContextEnv(env) {
  return {
    ...env,
    LSP_TOOLS_MCP_PROJECT_CONFIG: canonicalizePathList(env["LSP_TOOLS_MCP_PROJECT_CONFIG"]),
    LSP_TOOLS_MCP_USER_CONFIG: canonicalizePath(env["LSP_TOOLS_MCP_USER_CONFIG"]),
  };
}

function canonicalizePathList(value) {
  if (value === undefined)
    return;
  return value.split(delimiter).map((entry) => canonicalizePath(entry) ?? entry).join(delimiter);
}

function canonicalizePath(value) {
  if (value === undefined || !isAbsolute(value) || !existsSync(value))
    return value;
  return realpathSync(value);
}

function projectRootFromCodexConfigPath(path) {
  if (basename(path) !== "lsp.json" && basename(path) !== "lsp-client.json")
    return;
  const configDir = dirname(path);
  const configDirName = basename(configDir);
  if (configDirName !== ".codex")
    return;
  return dirname(configDir);
}

export { runMcpStdioProxy };
