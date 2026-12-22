import { dirname, relative, isAbsolute, resolve } from "node:path";
import { findWorkspaceRoot } from "../lsp/workspace.js";
import { realpathSync, lstatSync } from "node:fs";
import { readEditableText } from "./write.js";

import { fileURLToPath } from "node:url";

class WorkspaceEditPathError extends Error {
  constructor(path, detail) {
    super(`${detail}: ${path}`);
    this.path = path;
    this.detail = detail;
    this.name = "WorkspaceEditPathError";
  }
}

function isPathInsideWorkspace(filePath, workspaceRoot) {
  const relativePath = relative(workspaceRoot, filePath);
  return relativePath === "" || !relativePath.startsWith("..") && !isAbsolute(relativePath);
}

function canonicalWorkspaceRoot(workspaceRoot) {
  try {
    const canonical = realpathSync(resolve(workspaceRoot));
    if (!lstatSync(canonical).isDirectory()) {
      return { success: false, error: `workspace root is not a directory: ${workspaceRoot}` };
    }
    return {
      success: true,
      path: canonical,
      requestedPath: resolve(workspaceRoot)
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { success: false, error: `workspace root ${workspaceRoot}: ${detail}` };
  }
}

function uriToCanonicalWorkspacePath(uri, workspaceRoot) {
  let requestedPath;
  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== "file:" || parsed.search !== "" || parsed.hash !== "") {
      return { success: false, error: `non-file URI ${uri}` };
    }
    requestedPath = resolve(fileURLToPath(parsed));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { success: false, error: `non-file URI ${uri}: ${detail}` };
  }
  try {
    const canonical = realpathSync(requestedPath);
    if (!isPathInsideWorkspace(canonical, workspaceRoot)) {
      return { success: false, error: `${requestedPath}: outside workspace ${workspaceRoot}` };
    }
    const targetRoot = findWorkspaceRoot(dirname(canonical), workspaceRoot);
    if (targetRoot !== workspaceRoot) {
      return { success: false, error: `${requestedPath}: belongs to a different project ${targetRoot}` };
    }
    return {
      success: true,
      path: canonical,
      requestedPath
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { success: false, error: `${requestedPath}: ${detail}` };
  }
}

function snapshotPath(path) {
  const stats = lstatSync(path);
  if (stats.isFile())
    return { kind: "file", content: readEditableText(path) };
  if (stats.isDirectory()) {
    return { kind: "directory" };
  }
  throw new WorkspaceEditPathError(path, "unsupported filesystem entry");
}

export { snapshotPath, uriToCanonicalWorkspacePath, canonicalWorkspaceRoot };
