#!/usr/bin/env node
'use strict';

// Route structured note operations through memory.cjs. Shell and MCP are outside this hook.
const fs = require('node:fs');
const path = require('node:path');
const {SettingsError, verboseDiagnostics} = require('./paths.cjs');
const {classify, validate} = require('./record-policy.cjs');

function patchChanges(patch, cwd) {
  const lines = patch.split(/\r?\n/);
  const result = [];
  for (let i = 0; i < lines.length; i++) {
    const header = /^\*\*\* (Add File|Update File|Delete File|Move to): (.+)$/.exec(lines[i].trimStart());
    if (!header) continue;
    const [, action, target] = header;
    const change = {filename: path.resolve(cwd, target.trim())};
    if (action === 'Add File') {
      const body = [];
      while (i + 1 < lines.length && !lines[i + 1].trimStart().startsWith('*** ')) body.push(lines[++i]);
      change.content = () => {
        if (body.some(line => !line.startsWith('+'))) throw new Error('Некорректный Add File: строки нового файла должны начинаться с +');
        return body.map(line => line.slice(1)).join('\n') + (body.length ? '\n' : '');
      };
    }
    result.push(change);
  }
  return result;
}
function candidates(input) {
  const tool = String(input.tool_name || '').split('.').pop();
  if (/mcp/i.test(String(input.tool_name || ''))) return [];
  let args = input.tool_input || {};
  if (typeof args === 'string') {
    if (tool === 'apply_patch') args = {command: args};
    else args = JSON.parse(args);
  }
  const cwd = path.resolve(args.workdir || args.cwd || input.cwd || process.cwd());
  if (tool === 'apply_patch') return patchChanges(String(args.command || args.patch || args.input || ''), cwd);
  const read = ['Read', 'read_file'].includes(tool);
  const target = args.file_path || args.path;
  if ((!read && !['Write', 'Edit', 'MultiEdit'].includes(tool)) || typeof target !== 'string') return [];
  const candidate = {filename: path.resolve(cwd, target), read};
  if (tool === 'Write') candidate.content = () => {
    if (typeof args.content !== 'string') throw new Error('Write должен передать полный текст нового файла в content');
    return args.content;
  };
  if (tool === 'Edit' && args.old_string === '' && typeof args.new_string === 'string') candidate.content = () => args.new_string;
  return [candidate];
}
function guard(input) {
  if (input.hook_event_name && input.hook_event_name !== 'PreToolUse') return null;
  const indexes = [];
  const overlay = new Map();
  for (const item of candidates(input)) {
    const info = classify(item.filename, {ignoreUnsupported: item.read});
    if (!info) continue;
    if (item.read) {
      if (info.kind === 'record' && info.scope === 'project') {
        throw new Error(`Для ${item.filename} используй memory.cjs read. Для истории добавь --historical.`);
      }
      continue;
    }
    if (info.kind === 'record') {
      throw new Error(`Для заметки ${item.filename} используй memory.cjs write с проверкой версии и блокировкой. Перенос и удаление согласуй отдельно.`);
    }
    if (info.kind === 'index' && item.content && !fs.existsSync(info.file)) {
      overlay.set(info.file, item.content());
      indexes.push(info.file);
    }
  }
  for (const file of indexes) validate(file, overlay.get(file), {overlay});
  if (!indexes.length || !verboseDiagnostics()) return null;
  return {systemMessage: 'Проверка создания индексов памяти пройдена: ' + indexes.join(', ')};
}
function main() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', part => { raw += part; });
  process.stdin.on('end', () => {
    try {
      const result = guard(JSON.parse(raw || '{}'));
      if (result) process.stdout.write(JSON.stringify(result));
    } catch (error) {
      if (error instanceof SettingsError) return; // The project hook reports the configuration error for this tool call.
      const reason = 'Операция с памятью не разрешена: ' + error.message;
      process.stdout.write(JSON.stringify({hookSpecificOutput: {hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason}}));
      // Both clients recognize stderr + exit 2 as a blocking hook failure.
      process.stderr.write(reason + '\n');
      process.exitCode = 2;
    }
  });
}
if (require.main === module) main();
module.exports = {guard};
