import { resolve } from "node:path";
import { contextCwd } from "../context.js";
import { requireString, severityFilter, clientOptions } from "./parameters.js";
import { resolveTargetPath, isDirectoryPath } from "../lsp/workspace.js";
import { aggregateDiagnosticsForDirectory } from "./directory.js";
import { text } from "./result.js";
import { DEFAULT_MAX_DIAGNOSTICS } from "../lsp/timers.js";
import { withLspClient } from "../lsp/session.js";
import { filterDiagnosticsBySeverity, formatDiagnostic } from "./render.js";

import { missingDependencyResult } from "./availability.js";

function asDiagnosticArray(result) {
  if (!result)
    return [];
  if (Array.isArray(result))
    return result;
  return result.items ?? [];
}

async function executeLspDiagnostics(params, signal) {
  const filePath = requireString(params, "filePath");
  const severity = severityFilter(params);
  try {
    const absPath = resolveTargetPath(filePath);
    if (isDirectoryPath(absPath)) {
      const { output, details } = await aggregateDiagnosticsForDirectory(absPath, severity, signal, resolve(contextCwd(), filePath));
      return text(output, { filePath, severity, mode: "directory", ...details });
    }
    const result = await withLspClient(filePath, async (client, _workspaceRoot, resolvedFilePath) => client.diagnostics(resolvedFilePath, signal), "diagnostics", clientOptions(signal));
    if (result.transientError) {
      const message = result.transientError.message;
      const details = {
        filePath,
        severity,
        mode: "file",
        diagnostics: [],
        totalDiagnostics: 0,
        truncated: false,
        error: message,
        errorKind: result.transientError.kind
      };
      return text(message, details, true);
    }
    const diagnostics = filterDiagnosticsBySeverity(asDiagnosticArray(result), severity);
    const total = diagnostics.length;
    const truncated = total > DEFAULT_MAX_DIAGNOSTICS;
    const limited = truncated ? diagnostics.slice(0, DEFAULT_MAX_DIAGNOSTICS) : diagnostics;
    const output = total === 0 ? "No diagnostics found" : [
      ...truncated ? [`Found ${total} diagnostics (showing first ${DEFAULT_MAX_DIAGNOSTICS}):`] : [],
      ...limited.map(formatDiagnostic)
    ].join("\n");
    const details = {
      filePath,
      severity,
      mode: "file",
      diagnostics: diagnostics.map((diagnostic) => ({ file: absPath, diagnostic })),
      totalDiagnostics: total,
      truncated
    };
    return text(output, details);
  } catch (error) {
    const missingDependency = missingDependencyResult(error, {
      filePath,
      severity,
      mode: "file",
      diagnostics: [],
      totalDiagnostics: 0,
      truncated: false
    });
    if (missingDependency)
      return missingDependency;
    throw error;
  }
}

export { executeLspDiagnostics };
