import { checkFiles } from "../diagnostic-batch.js";
import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { effectiveExtension } from "../catalog.js";
import { DEFAULT_MAX_DIRECTORY_FILES, DEFAULT_MAX_DIAGNOSTICS } from "../lsp/timers.js";
import { findServerForExtension } from "../selection.js";
import { formatServerLookupError, findWorkspaceRoot } from "../lsp/workspace.js";
import { getLspManager } from "../lsp/pool.js";
import { filterDiagnosticsBySeverity, formatDiagnostic } from "./render.js";

const SKIP_DIRECTORIES = new Set(["node_modules", ".git", "dist", "build", ".next", "out"]);
const MAX_SCAN_ENTRIES = 500;

function collectTargets(directory, requested) {
  const groups = new Map();
  const unavailable = new Map();
  const fileFailures = [];
  let scanned = 0;
  let capped = false;
  let unsupported = 0;
  let missing = 0;
  function walk(dir) {
    let entries, root;
    try {
      root = findWorkspaceRoot(dir);
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      fileFailures.push({ file: dir, error: error.message });
      return;
    }
    const lookups = new Map();
    for (const entry of entries) {
      if (scanned >= MAX_SCAN_ENTRIES) {
        capped = true;
        return;
      }
      scanned++;
      const file = join(dir, entry.name);
      if (entry.isDirectory() && !SKIP_DIRECTORIES.has(entry.name)) walk(file);
      if (!entry.isFile()) continue;
      const extension = effectiveExtension(file);
      try {
        if (!lookups.has(extension)) lookups.set(extension, findServerForExtension(extension, join(requested, relative(directory, dir)), root));
      } catch (error) {
        fileFailures.push({ file: dir, error: error.message });
        return;
      }
      const lookup = lookups.get(extension);
      if (lookup.status === "not_configured") {
        unsupported++;
        continue;
      }
      if (lookup.status !== "found") {
        missing++;
        if (lookup.status === "not_installed") unavailable.set(extension, lookup);
        continue;
      }
      if (!groups.has(extension)) groups.set(extension, []);
      groups.get(extension).push({ file, root, server: lookup.server });
    }
  }
  walk(directory);
  return { groups, unavailable, capped, unsupported, missing, fileFailures };
}

// При общем лимите один язык не должен вытеснить все остальные.
function selectFiles(groups) {
  const files = [];
  for (let index = 0; files.length < DEFAULT_MAX_DIRECTORY_FILES; index++) {
    const before = files.length;
    for (const group of groups.values()) {
      if (group[index]) files.push(group[index]);
      if (files.length === DEFAULT_MAX_DIRECTORY_FILES) break;
    }
    if (files.length === before) break;
  }
  return files;
}

async function diagnoseFile({ file, root, server }, severity, signal, manager) {
  const client = await manager.getClient(root, server, signal);
  try {
    const result = await client.diagnostics(file, signal);
    if (result.transientError) throw new Error(result.transientError.message);
    return filterDiagnosticsBySeverity(result.items, severity);
  } finally {
    manager.releaseClient(root, server);
  }
}

export async function aggregateDiagnosticsForDirectory(directory, severity, signal, requested = directory) {
  signal?.throwIfAborted();
  const { groups, unavailable, capped, missing, unsupported, fileFailures } = collectTargets(directory, requested);
  const files = selectFiles(groups);
  const lines = ["Directory: " + directory];
  if (capped) lines.push("Scan capped at " + MAX_SCAN_ENTRIES + " entries.");
  if (unsupported) lines.push("Skipped without configuration: " + unsupported);
  if (missing) lines.push("Files without an available LSP server: " + missing);
  for (const [extension, lookup] of unavailable) lines.push(extension + ": " + formatServerLookupError(lookup));

  const diagnostics = [];
  const checked = new Map();
  let totalDiagnostics = 0;
  const manager = getLspManager();
  const { results, attempted } = await checkFiles(files, signal,
    target => diagnoseFile(target, severity, signal, manager));
  const unchecked = [];
  for (const [index, result] of results.entries()) {
    const { file } = files[index];
    if (!result) {
      unchecked.push(file);
      continue;
    }
    if (result.status === "rejected") {
      fileFailures.push({ file, error: String(result.reason) });
      continue;
    }
    const ext = effectiveExtension(file);
    checked.set(ext, (checked.get(ext) ?? 0) + 1);
    totalDiagnostics += result.value.length;
    for (const diagnostic of result.value) {
      if (diagnostics.length >= DEFAULT_MAX_DIAGNOSTICS) break;
      diagnostics.push({ file, diagnostic });
    }
  }

  const eligible = [...groups.values()].reduce((count, group) => count + group.length, 0);
  if (unchecked.length) {
    lines.push("Time limit reached. Unchecked files (" + unchecked.length + "):", ...unchecked);
  }
  const truncated = unchecked.length > 0 || capped || eligible > files.length || totalDiagnostics > diagnostics.length;
  lines.push("Files attempted: " + attempted + "/" + eligible);
  for (const [ext, group] of groups) lines.push(ext + " checked: " + (checked.get(ext) ?? 0) + "/" + group.length);
  for (const { file, error } of fileFailures) lines.push(file + ": " + error);
  lines.push("Total diagnostics: " + totalDiagnostics);
  for (const { file, diagnostic } of diagnostics) lines.push(file + ": " + formatDiagnostic(diagnostic));
  if (totalDiagnostics > diagnostics.length) lines.push("Further diagnostics omitted: " + (totalDiagnostics - diagnostics.length));
  const details = { diagnostics, totalDiagnostics, truncated, unchecked, fileFailures, missing, unsupported, checked: Object.fromEntries(checked) };
  if (!files.length) {
    details.errorKind = missing ? "missing_dependency" : "no_files";
    details.error = missing ? "No available LSP server" : "No supported source files found in directory";
    lines.push(details.error);
  }
  return { output: lines.join("\n"), details };
}
