import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalizeExistingOrNearestAncestor, isPathInside, lspRequestContext } from "./context.js";
import { mergeServers } from "./servers.js";
import { BUILTIN_SERVERS } from "./catalog.js";

import { isPlainRecord } from "./record.js";

function readConfig(path) {
  if (!path || !existsSync(path)) return {};
  try {
    const config = JSON.parse(readFileSync(path, "utf8"));
    if (!isPlainRecord(config) || (config.lsp !== undefined && !isPlainRecord(config.lsp))) {
      throw new Error("expected an object with an lsp section");
    }
    return config.lsp ?? {};
  } catch (error) {
    throw new Error("Invalid LSP config " + path + ": " + error.message);
  }
}

export function projectConfigPathsFor(root) {
  const context = lspRequestContext();
  if (root === context.cwd) return context.projectConfigPaths;
  const path = canonicalizeExistingOrNearestAncestor(join(root, ".codex", "lsp-client.json"));
  if (!isPathInside(root, path)) throw new Error("Project LSP config outside project: " + path);
  return [path];
}

export function getMergedServers(root, disabled) {
  const { userConfigPath } = lspRequestContext();
  const project = readConfig(projectConfigPathsFor(root).find(path => existsSync(path)));
  return mergeServers(BUILTIN_SERVERS, readConfig(userConfigPath), project, disabled);
}
