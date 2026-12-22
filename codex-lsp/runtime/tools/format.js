import { writeAtomically } from "../edits/write.js";
import { normalizeTextEdits } from "../edits/text.js";
import { requireString, clientOptions } from "./parameters.js";
import { withLspClient } from "../lsp/session.js";
import { text } from "./result.js";

import { missingDependencyResult } from "./availability.js";

const DEFAULT_FORMATTING_OPTIONS = {
  tabSize: 4,
  insertSpaces: false,
  trimTrailingWhitespace: true,
  insertFinalNewline: true,
  trimFinalNewlines: true
};

const UNCHANGED = { status: "unchanged", linesAdded: 0, linesRemoved: 0 };

async function formatDocumentWithClient(client, filePath, options = {}) {
  const response = await client.formatDocument(filePath, options.formattingOptions ?? DEFAULT_FORMATTING_OPTIONS, options.signal);
  if (response === null)
    return { status: "unavailable", reason: "capability_not_advertised" };
  const { before, edits } = response;
  if (edits.length === 0)
    return UNCHANGED;
  const normalized = normalizeTextEdits(before, edits, 0);
  if (normalized.text === before)
    return UNCHANGED;
  options.signal?.throwIfAborted();
  writeAtomically(filePath, before, normalized.text, "formatting");
  try {
    await client.openFile(filePath);
  } catch (error) {
    throw new Error("Formatted " + filePath + ", but document synchronization failed: " + error.message);
  }
  return {
    status: "formatted",
    ...lineDelta(normalized.edits)
  };
}

function lineDelta(edits) {
  let linesAdded = 0;
  let linesRemoved = 0;
  for (const edit of edits) {
    linesRemoved += edit.range.end.line - edit.range.start.line + 1;
    linesAdded += edit.newText.split("\n").length;
  }
  return { linesAdded, linesRemoved };
}

async function executeLspFormat(params, signal) {
  const filePath = requireString(params, "filePath");
  try {
    const result = await withLspClient(filePath, async (client, _workspaceRoot, resolvedFilePath) => formatDocumentWithClient(client, resolvedFilePath, signal === undefined ? {} : { signal }), "format", clientOptions(signal));
    return text(describeResult(filePath, result), formatDetails(filePath, result));
  } catch (error) {
    const missingDependency = missingDependencyResult(error, {
      filePath,
      status: "unavailable",
      reason: "server_unavailable",
      linesAdded: 0,
      linesRemoved: 0
    });
    if (missingDependency)
      return missingDependency;
    throw error;
  }
}

function formatDetails(filePath, result) {
  if (result.status === "unavailable") {
    return { filePath, status: "unavailable", reason: result.reason, linesAdded: 0, linesRemoved: 0 };
  }
  return {
    filePath,
    status: result.status,
    linesAdded: result.linesAdded,
    linesRemoved: result.linesRemoved
  };
}

function describeResult(filePath, result) {
  if (result.status === "unavailable") {
    return `Formatting unavailable for ${filePath}: the language server does not advertise documentFormattingProvider.`;
  }
  if (result.status === "unchanged") {
    return `Already formatted: ${filePath}`;
  }
  return `Formatted ${filePath} (+${result.linesAdded}/-${result.linesRemoved} lines)`;
}

export { executeLspFormat, formatDocumentWithClient };
