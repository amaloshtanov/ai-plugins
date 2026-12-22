import { isPlainRecord } from "./record.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { homedir } from "node:os";
import { resolve, join, delimiter, isAbsolute, dirname, basename, relative } from "node:path";

import { existsSync, statSync, realpathSync } from "node:fs";

class LspRequestContextParseError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = "LspRequestContextParseError";
  }
}

class LspRequestContextUnavailableError extends Error {
  constructor() {
    super("LSP request context is required. Standalone MCP startup must install one with runWithRequestContext(createStandaloneMcpRequestContext()).");
    this.name = "LspRequestContextUnavailableError";
  }
}

const storage = new AsyncLocalStorage;

const CONTEXT_FIELDS = new Set(["cwd", "projectConfigPaths", "userConfigPath", "searchPath"]);

function runWithRequestContext(context, fn) {
  return storage.run(context, fn);
}

function lspRequestContext() {
  const context = storage.getStore();
  if (!context)
    throw new LspRequestContextUnavailableError;
  return context;
}

function contextCwd() {
  return lspRequestContext().cwd;
}

function createStandaloneMcpRequestContext(input = {}) {
  const env = input.env ?? process.env;
  const cwd = canonicalCwd(input.cwd ?? env["LSP_TOOLS_MCP_CWD"] ?? process.cwd());
  const home = input.homeDir ?? homedir();
  const codexHome = resolve(env.CODEX_HOME?.trim() || join(home, ".codex"));
  const projectConfigPaths = translateProjectConfigEnv(env["LSP_TOOLS_MCP_PROJECT_CONFIG"], cwd);
  const userConfigPath = translateHomeConfigEnv(env["LSP_TOOLS_MCP_USER_CONFIG"], home, join(codexHome, "lsp-client.json"));
  return parseLspRequestContext({
    cwd,
    searchPath: env.PATH ?? env.Path ?? "",
    projectConfigPaths,
    userConfigPath,
  });
}

function parseLspRequestContext(value) {
  if (!isPlainRecord(value)) {
    throw new LspRequestContextParseError("invalid_context", "LSP request context must be an object.");
  }
  rejectUnknownFields(value, CONTEXT_FIELDS, "context");
  const cwd = stringField(value, "cwd");
  const projectConfigPaths = stringArrayField(value, "projectConfigPaths");
  const userConfigPath = stringField(value, "userConfigPath");
  if (typeof value.searchPath !== "string") throw new LspRequestContextParseError("invalid_field", "Expected a search path");
  const canonical = canonicalCwd(cwd);
  for (const path of projectConfigPaths) {
    requireAbsolutePath(path, "projectConfigPaths");
    const projectPath = canonicalizeExistingOrNearestAncestor(path);
    if (!isPathInside(canonical, projectPath)) {
      throw new LspRequestContextParseError("project_config_outside_cwd", `Project LSP config path must be inside cwd: ${path}`);
    }
  }
  requireAbsolutePath(userConfigPath, "userConfigPath");
  return {
    cwd: canonical,
    searchPath: value.searchPath,
    projectConfigPaths: projectConfigPaths.map((path) => canonicalizeExistingOrNearestAncestor(path)),
    userConfigPath,
  };
}

function translateProjectConfigEnv(value, cwd) {
  if (value === undefined || value.length === 0)
    return [join(cwd, ".codex", "lsp-client.json")];
  return value.split(delimiter).filter((entry) => entry.length > 0).map((entry) => isAbsolute(entry) ? entry : join(cwd, entry));
}

function translateHomeConfigEnv(value, home, fallback) {
  if (value === undefined || value.length === 0)
    return resolve(home, fallback);
  return isAbsolute(value) ? value : join(home, value);
}

function canonicalCwd(cwd) {
  const resolved = resolve(cwd);
  if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
    throw new LspRequestContextParseError("invalid_cwd", `LSP request cwd must be an existing directory: ${cwd}`);
  }
  return realpathSync(resolved);
}

function canonicalizeExistingOrNearestAncestor(path) {
  let current = resolve(path);
  const suffix = [];
  while (true) {
    try {
      const existing = realpathSync(current);
      return suffix.length === 0 ? existing : join(existing, ...suffix);
    } catch (error) {
      if (!isMissingPathError(error))
        throw error;
      const parent = dirname(current);
      if (parent === current)
        throw error;
      suffix.unshift(basename(current));
      current = parent;
    }
  }
}

function stringField(value, field) {
  const fieldValue = value[field];
  if (typeof fieldValue !== "string" || fieldValue.length === 0) {
    throw new LspRequestContextParseError("invalid_field", `LSP request context.${field} must be a non-empty string.`);
  }
  return fieldValue;
}

function stringArrayField(value, field) {
  const fieldValue = value[field];
  if (!Array.isArray(fieldValue) || !fieldValue.every((item) => typeof item === "string" && item.length > 0)) {
    throw new LspRequestContextParseError("invalid_field", `LSP request context.${field} must be a non-empty string array.`);
  }
  return fieldValue;
}

function requireAbsolutePath(path, field) {
  if (!isAbsolute(path)) {
    throw new LspRequestContextParseError("relative_path", `LSP request context.${field} must be absolute: ${path}`);
  }
}

function isPathInside(parent, child) {
  const childPath = resolve(child);
  const relativePath = relative(parent, childPath);
  return relativePath === "" || !relativePath.startsWith("..") && !isAbsolute(relativePath);
}

function isMissingPathError(error) {
  const code = errorCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

function rejectUnknownFields(value, allowed, scope) {
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    throw new LspRequestContextParseError("unknown_field", `Unknown LSP request ${scope} field: ${unknown.join(", ")}`);
  }
}

function errorCode(error) {
  if (!error || typeof error !== "object" || !("code" in error))
    return;
  const code = Reflect.get(error, "code");
  return typeof code === "string" ? code : undefined;
}

export {
  createStandaloneMcpRequestContext,
  runWithRequestContext,
  contextCwd,
  isPathInside,
  canonicalizeExistingOrNearestAncestor,
  lspRequestContext,
  parseLspRequestContext
};
