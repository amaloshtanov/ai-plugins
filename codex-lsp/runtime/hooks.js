import { HOOK_TIMEOUT_MS, deadlineSignal } from "./deadline.js";
import { checkFiles } from "./diagnostic-batch.js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isPlainRecord } from "./record.js";
import { formatDiagnostic } from "./tools/render.js";

import { DEFAULT_MAX_DIAGNOSTICS } from "./lsp/timers.js";

function sessionStatePath(sessionId) {
  if (typeof sessionId !== "string" || !sessionId) return;
  const root = process.env.PLUGIN_DATA ?? join(process.env.CODEX_HOME || join(homedir(), ".codex"), "codex-lsp");
  const name = sessionId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
  return join(root, "sessions", name + ".json");
}

function readNotices(path) {
  if (!path) return new Set();
  try {
    const ids = JSON.parse(readFileSync(path, "utf8"))?.notInstalledServers;
    if (Array.isArray(ids)) return new Set(ids);
  } catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
  }
  return new Set();
}

function saveNotices(path, ids) {
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ notInstalledServers: [...ids] }) + "\n");
}

const MUTATION_TOOL_NAMES = new Set(["apply_patch", "write", "edit", "multiedit", "multi_edit"]);
function extractMutatedFilePaths(input, removed) {
  if (!isMutationTool(input.tool_name))
    return [];
  if (isFailedToolResponse(input.tool_response))
    return [];
  const paths = new Set();
  if (typeof input.tool_input === "string") {
    addPatchInput(paths, input.tool_input, removed);
    return [...paths];
  }
  if (!isPlainRecord(input.tool_input)) return [];
  const toolInput = input.tool_input;
  addStringArray(paths, toolInput["paths"]);
  addStringArray(paths, toolInput["filePaths"]);
  addStringArray(paths, toolInput["file_paths"]);
  addPatchFiles(paths, [toolInput], removed);
  addPatchFiles(paths, toolInput["files"], removed);
  addPatchFiles(paths, toolInput["changes"], removed);
  for (const payload of [toolInput.input, toolInput.patch, toolInput.command])
    addPatchInput(paths, payload, removed);
  return [...paths];
}
function isMutationTool(value) {
  if (typeof value !== "string")
    return false;
  return MUTATION_TOOL_NAMES.has(value.toLowerCase());
}
function isFailedToolResponse(value) {
  if (!isPlainRecord(value))
    return false;
  return value["isError"] === true || value["is_error"] === true || value["error"] === true || value["status"] === "error";
}
function addStringValue(paths, value) {
  if (typeof value === "string" && value.length > 0) {
    paths.add(value);
  }
}
function addStringArray(paths, value) {
  if (!Array.isArray(value))
    return;
  for (const item of value) {
    addStringValue(paths, item);
  }
}
function removePath(paths, removed, path) {
  paths.delete(path);
  addStringValue(removed, path);
}
function addPatchInput(paths, value, removed) {
  if (typeof value !== "string") return;
  let updated;
  for (const line of value.split("\n")) {
    if (!line.startsWith("*** ")) continue;
    const match = /^\*\*\* (Add File|Update File|Move to|Delete File): (.+)/.exec(line);
    if (!match) {
      updated = undefined;
      continue;
    }
    const path = match[2].trim();
    if (match[1] === "Move to" && updated) removePath(paths, removed, updated);
    if (match[1] === "Delete File") removePath(paths, removed, path);
    else addStringValue(paths, path);
    updated = match[1] === "Update File" ? path : undefined;
  }
}

function addPatchFiles(paths, value, removed) {
  if (!Array.isArray(value)) return;
  for (const item of value) {
    if (!isPlainRecord(item)) continue;
    const moved = [item.movePath, item.move_path].find(path => typeof path === "string" && path.length);
    for (const path of [item.path, item.filePath, item.file_path]) {
      if (moved || item.type === "delete" || item.kind === "delete") removePath(paths, removed, path);
      else addStringValue(paths, path);
    }
    addStringValue(paths, moved);
  }
}

const DEFAULT_MAX_HOOK_FEEDBACK_CHARS = 8000;
const CONTEXT_PRESSURE_MAX_HOOK_FEEDBACK_CHARS = 1200;
const CONTEXT_PRESSURE_MARKERS = [
  "context compacted",
  "context_length_exceeded",
  "skill descriptions were shortened",
  "context_too_large",
  "codex ran out of room in the model's context window",
  "your input exceeds the context window",
  "long threads and multiple compactions"
];

function feedback(result, notices) {
  const { details, content } = result;
  const availability = details?.availability;
  if (availability?.kind === "not_configured" || details?.errorKind === "daemon_unreachable") return;
  if (availability?.kind === "not_installed") {
    if (notices.has(availability.serverId)) return;
    notices.add(availability.serverId);
    return { blocking: false, text: content.map(item => item.text).join("\n") };
  }
  if (details?.errorKind === "freshness_timeout") {
    return { blocking: false, text: details.error };
  }
  if (result.isError || details?.errorKind) {
    return { blocking: true, text: details?.error ?? content.map(item => item.text).join("\n") };
  }
  if (!details?.diagnostics?.length) return;
  const diagnostics = details.diagnostics.slice(0, DEFAULT_MAX_DIAGNOSTICS);
  const lines = diagnostics.map(({ diagnostic }) => "- " + formatDiagnostic(diagnostic).replaceAll("\n", "\n  "));
  if (details.totalDiagnostics > diagnostics.length) {
    lines.push("... (" + (details.totalDiagnostics - diagnostics.length) + " more diagnostics not shown)");
  }
  return { blocking: true, text: lines.join("\n") };
}

export async function runLspPostToolUseHook(input, runDiagnostics, deadlineAt = Date.now() + HOOK_TIMEOUT_MS, closeFiles) {
  const removed = new Set();
  const files = extractMutatedFilePaths(input, removed);
  // Если патч заменил файл по тому же пути, открытый документ получит didChange.
  if (removed.size && files.length) {
    const cwd = process.env.LSP_TOOLS_MCP_CWD || process.cwd();
    const retained = new Set(files.map(file => resolve(cwd, file)));
    for (const file of removed) {
      if (retained.has(resolve(cwd, file))) removed.delete(file);
    }
  }
  const messages = [];
  if (removed.size && closeFiles) {
    try {
      await closeFiles([...removed], deadlineAt);
    } catch (error) {
      messages.push("LSP didClose failed: " + error.message);
    }
  }
  if (!files.length && !messages.length) return "";
  const path = sessionStatePath(input.session_id);
  const notices = readNotices(path);
  const initialSize = notices.size;
  let blocking = false;
  const signal = deadlineSignal(deadlineAt);
  const { results } = await checkFiles(files, signal, file => runDiagnostics(file, deadlineAt));
  const unchecked = [];
  for (const [index, result] of results.entries()) {
    if (!result || result.value?.details?.errorKind === "deadline") {
      unchecked.push(files[index]);
      continue;
    }
    const report = result.status === "fulfilled"
      ? feedback(result.value, notices)
      : { blocking: true, text: String(result.reason) };
    if (!report) continue;
    blocking ||= report.blocking;
    messages.push("LSP diagnostics after editing " + files[index] + ":\n\n" + report.text);
  }
  if (unchecked.length) {
    messages.unshift("LSP time limit reached. Unchecked files: " + unchecked.length + ".");
    messages.push("Retry diagnostics for:\n" + unchecked.join("\n"));
  }
  if (initialSize !== notices.size) saveNotices(path, notices);
  if (!messages.length) return "";
  const reason = limitHookText(messages.join("\n\n"), hookFeedbackLimit(input.transcript_path));
  const output = { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: reason } };
  if (blocking) Object.assign(output, { decision: "block", reason });
  return JSON.stringify(output) + "\n";
}

function runLspPostCompactHook(input) {
  saveNotices(sessionStatePath(input.session_id), []);
  return "";
}

function hookFeedbackLimit(transcriptPath) {
  return isContextPressureTranscript(transcriptPath) ? CONTEXT_PRESSURE_MAX_HOOK_FEEDBACK_CHARS : DEFAULT_MAX_HOOK_FEEDBACK_CHARS;
}
function isContextPressureTranscript(transcriptPath) {
  if (typeof transcriptPath !== "string")
    return false;
  try {
    return hasContextPressureMarker(readFileSync(transcriptPath, "utf8"));
  } catch (error) {
    if (error instanceof Error)
      return false;
    throw error;
  }
}
function hasContextPressureMarker(text) {
  const normalizedText = text.toLowerCase();
  return CONTEXT_PRESSURE_MARKERS.some((marker) => normalizedText.includes(marker));
}
function limitHookText(text, maxChars) {
  if (text.length <= maxChars)
    return text;
  const marker = `

[Truncated hook output to ${maxChars} chars to avoid Codex context overflow.]`;
  if (marker.length >= maxChars)
    return marker.slice(0, maxChars);
  const head = text.slice(0, maxChars - marker.length).replace(/[ \t\r\n]+$/, "");
  return `${head}${marker}`;
}
export async function runHook(name, diagnostics, closeFiles) {
  if (name === "post-compact") return runHookCli(runLspPostCompactHook, process.stdin);
  if (name !== "post-tool-use") throw new Error("Unknown hook: " + name);
  return runHookCli(input => runLspPostToolUseHook(input, diagnostics, undefined, closeFiles), process.stdin);
}
async function runHookCli(runHook, stdin) {
  try {
    const raw = await readStdin(stdin);
    if (!raw.trim())
      return;
    const parsed = JSON.parse(raw);
    const input = isPlainRecord(parsed) ? parsed : {};
    const output = await runHook(input);
    if (output)
      process.stdout.write(output);
  } catch {
    return;
  }
}
async function readStdin(stdin) {
  stdin.setEncoding("utf8");
  let raw = "";
  for await (const chunk of stdin) {
    raw += chunk;
  }
  return raw;
}

