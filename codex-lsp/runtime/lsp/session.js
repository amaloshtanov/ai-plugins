import {
  resolveTargetPath,
  isDirectoryPath,
  formatServerLookupError,
  findWorkspaceRoot
} from "./workspace.js";
import {
  LspInvalidPathError,
  LspServerLookupError,
  isLspDeadConnectionError,
  LspRequestTimeoutError,
  LspServerInitializingError
} from "./errors.js";
import { dirname, resolve } from "node:path";
import { contextCwd } from "../context.js";
import { effectiveExtension } from "../catalog.js";
import { findServerForExtension } from "../selection.js";

import { getLspManager } from "./pool.js";

const READ_ONLY_TOOLS = new Set([
  "diagnostics",
  "definition",
  "references",
  "documentSymbols",
  "workspaceSymbols",
  "prepareRename"
]);

async function withLspClient(filePath, fn, toolName, options = {}) {
  const absPath = resolveTargetPath(filePath);
  if (isDirectoryPath(absPath)) {
    throw new LspInvalidPathError("Directory paths are not supported by this LSP tool. " + "Use lsp.diagnostics with a directory path for directory diagnostics.");
  }
  const ext = effectiveExtension(absPath);
  const directory = dirname(absPath);
  const root = findWorkspaceRoot(directory);
  // Переход через ссылку в другой проект не даёт её цели приоритет над PATH.
  const requestedDirectory = dirname(resolve(contextCwd(), filePath));
  const result = findServerForExtension(ext, requestedDirectory, root);
  if (result.status !== "found") {
    throw new LspServerLookupError(formatServerLookupError(result), result);
  }
  const server = result.server;
  const manager = options.manager ?? getLspManager();
  const acquireAndCall = async (allowRetry) => {
    const client = await manager.getClient(root, server, options.signal);
    try {
      return await fn(client, root, absPath);
    } catch (err) {
      if (allowRetry && READ_ONLY_TOOLS.has(toolName) && isLspDeadConnectionError(err)) {
        manager.invalidateClient(root, server, client);
        return acquireAndCall(false);
      }
      if (err instanceof LspRequestTimeoutError) {
        if (manager.isServerInitializing(root, server)) {
          throw new LspServerInitializingError(err);
        }
      }
      throw err;
    } finally {
      manager.releaseClient(root, server);
    }
  };
  return acquireAndCall(true);
}

export { withLspClient };
