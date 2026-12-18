#!/usr/bin/env node
'use strict';

// Deliver project indexes, never topic files. No shell command is executed here.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { SettingsError, configuration, getMemoryRoot, projectSettings, resolveSettingsPath, verboseDiagnostics } = require('./paths.cjs');
const {renderIndex} = require('./memory-index.cjs');
const {shorten} = require('./context-budget.cjs');
const {canonical, contained} = require('./filesystem-paths.cjs');
const CACHE = path.resolve(process.env.MEMORY_CACHE_DIR || path.join(os.tmpdir(), 'agent-memory-project-index'));
const LIMIT = 8000;
const CONTEXT_HEADER = 'Проектная память: индексы по фактическим путям операции. Подробные записи выбирай по необходимости.\n';
const omittedMessage = count => `Пропущено проектных индексов из-за бюджета выдачи: ${count}.`;
const SOURCES = new Set(['startup', 'resume', 'compact', 'clear', 'fork']);
const ID_PLACEHOLDER = /\{([A-Za-z_]\w*)\}/g;
let projectRules;
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
// This is a literal-word lexer, not a shell interpreter. Dynamic expressions are unsupported.
function words(command) {
  const result = []; let word = ''; let quote = ''; let escaped = false;
  function flush() { if (word) result.push(word); word = ''; }
  for (const ch of command) {
    if (escaped) { word += ch; escaped = false; continue; }
    if (ch === '\\' && quote !== "'") { escaped = true; continue; }
    if (quote) { if (ch === quote) quote = ''; else word += ch; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) { flush(); if (ch === '\n') result.push(';'); continue; }
    if (';&|()<>'.includes(ch)) { flush(); result.push(ch); continue; }
    word += ch;
  }
  if (quote || escaped) return [];
  flush(); return result;
}
function shellPaths(command, cwd, depth = 0) {
  if (depth > 3 || typeof command !== 'string' || /\$|`/.test(command)) return [];
  const tokens = words(command); const found = []; let dir = cwd;
  function add(value, base = dir) {
    if (value && !value.startsWith('-') && !value.includes('://')) found.push(path.resolve(base, value));
  }
  let segment = [];
  function consume() {
    if (!segment.length) return;
    let args = segment.slice(); segment = [];
    while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(args[0] || '')) args.shift();
    const executable = path.basename(args[0] || '');
    const beforeCount = found.length;
    if (['bash', 'sh', 'zsh'].includes(executable)) {
      const index = args.findIndex(t => /^-[a-z]*c[a-z]*$/.test(t));
      if (index >= 0 && args[index + 1]) found.push(...shellPaths(args[index + 1], dir, depth + 1));
      return;
    }
    if (executable === 'cd' && args[1] && !args[1].startsWith('-')) {
      add(args[1]); dir = path.resolve(dir, args[1]); return;
    }
    if (executable === 'git') {
      let gitDir = dir;
      for (let i = 1; i < args.length; i++) {
        if (args[i] === '-C' && args[i + 1]) { gitDir = path.resolve(gitDir, args[++i]); add(gitDir); }
      }
      add(gitDir); return;
    }
    // Relative operands are supported only for known file-oriented commands.
    const known = new Set(['cat', 'sed', 'rg', 'grep', 'head', 'tail', 'less', 'more', 'ls', 'find', 'stat', 'wc', 'nl']);
    // find accepts starting paths before its expression, whose values are not paths.
    if (executable === 'find') {
      let firstPath = 1;
      while (['-H', '-L', '-P'].includes(args[firstPath])) firstPath++;
      for (const arg of args.slice(firstPath)) {
        if (arg.startsWith('-') || arg === '!') break;
        add(arg);
      }
      if (found.length === beforeCount) add(dir);
      return;
    }
    const search = ['rg', 'grep', 'sed'].includes(executable);
    const expressionOption = arg => /^(-e|--regexp|--expression)(=|$)/.test(arg) || /^-e.+/.test(arg);
    const patternFileOption = arg => /^(-f|--file)(=|$)/.test(arg) || /^-f.+/.test(arg);
    let needsPattern = search && !(executable === 'rg' && args.includes('--files')) &&
      !args.slice(1).some(arg => expressionOption(arg) || patternFileOption(arg));
    const valueOptions = {
      rg: ['-g', '--glob', '--iglob', '-t', '--type', '--type-not', '-m', '--max-count', '--max-depth', '-A', '-B', '-C', '--after-context', '--before-context', '--context', '-E', '--encoding', '--engine'],
      grep: ['-m', '--max-count', '--include', '--exclude', '--exclude-dir', '-A', '-B', '-C', '--after-context', '--before-context', '--context', '-d', '--directories', '-D', '--devices'],
      sed: ['-l', '--line-length'],
      head: ['-n', '--lines', '-c', '--bytes'],
      tail: ['-n', '--lines', '-c', '--bytes', '--pid', '-s', '--sleep-interval', '--max-unchanged-stats'],
      ls: ['-I', '--ignore', '-w', '--width', '-T', '--tabsize', '--block-size'],
      stat: ['-c', '--format', '--printf'],
      nl: ['-b', '--body-numbering', '-d', '--section-delimiter', '-f', '--footer-numbering', '-h', '--header-numbering', '-i', '--line-increment', '-l', '--join-blank-lines', '-n', '--number-format', '-s', '--number-separator', '-v', '--starting-line-number', '-w', '--number-width'],
    };
    const flagsWithValue = new Set(valueOptions[executable] || []);
    let literal = false;
    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (!literal && arg === '--') { literal = true; continue; }
      if (!literal && search && (expressionOption(arg) || patternFileOption(arg))) {
        const file = patternFileOption(arg);
        let value;
        if (arg.includes('=')) value = arg.slice(arg.indexOf('=') + 1);
        else if (/^-[ef].+/.test(arg)) value = arg.slice(2);
        else value = args[++i];
        if (file) add(value);
        continue;
      }
      if (!literal && flagsWithValue.has(arg.split('=')[0])) {
        if (!arg.includes('=')) i++;
        continue;
      }
      if (!literal && arg.startsWith('-')) continue;
      if (needsPattern) { needsPattern = false; continue; }
      if (known.has(executable)) add(arg);
    }
    // Command workdir matters for tests/builds; do not inspect arbitrary code strings.
    if (found.length === beforeCount) add(dir);
  }
  for (const token of tokens) {
    if ([';', '&', '|', '(', ')', '<', '>'].includes(token)) consume();
    else segment.push(token);
  }
  consume(); return found;
}
function targets(input) {
  const tool = String(input.tool_name || '').split('.').pop();
  if (/mcp/i.test(String(input.tool_name || ''))) return [];
  let args = input.tool_input || {};
  if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = { command: args }; } }
  const cwd = path.resolve(args.workdir || args.cwd || input.cwd || process.cwd());
  if (['Read', 'Edit', 'Write', 'MultiEdit', 'Grep', 'Glob', 'read_file'].includes(tool)) {
    return [path.resolve(cwd, args.file_path || args.path || cwd)];
  }
  if (['Bash', 'exec_command', 'shell_command', 'shell'].includes(tool)) {
    const command = args.command || args.cmd || '';
    return shellPaths(Array.isArray(command) ? command.map(t => JSON.stringify(t)).join(' ') : command, cwd);
  }
  if (tool === 'apply_patch') {
    const patch = typeof input.tool_input === 'string' ? input.tool_input : (args.command || args.patch || args.input || '');
    return [...String(patch).matchAll(/^\*\*\* (?:Update File|Add File|Delete File|Move to): (.+)$/gm)].map(m => path.resolve(cwd, m[1].trim()));
  }
  return [];
}
function validProjectId(id) {
  return id.trim().length > 0 && id !== '.' && id !== '..' && id.toLowerCase() !== 'memory.md'
    && !/[\\/\0]/.test(id) && !path.win32.parse(id).root;
}
function compileProjectRule(rule, index) {
  const label = `projects[${index}] в ${configuration().file}`;
  if (!rule || !['root', 'match', 'id'].every(key => typeof rule[key] === 'string' && rule[key].trim())) {
    throw new Error(`${label}: root, match и id должны быть непустыми строками`);
  }
  const parameters = new Set();
  const segments = rule.match.split('/').map(segment => {
    if (segment === '*') return {wildcard: true};
    const placeholder = /^\{([A-Za-z_]\w*)\}$/.exec(segment);
    if (placeholder) {
      parameters.add(placeholder[1]);
      return {parameter: placeholder[1]};
    }
    if (!segment || segment === '.' || segment === '..' || /[{}\\\0]/.test(segment)) {
      throw new Error(`${label}: match должен быть относительным шаблоном из сегментов пути`);
    }
    return {literal: segment};
  });
  const sampleId = rule.id.replace(ID_PLACEHOLDER, (_, parameter) => {
    if (!parameters.has(parameter)) throw new Error(`${label}: параметра {${parameter}} из id нет в match`);
    return 'x';
  });
  if (/[{}]/.test(sampleId) || !validProjectId(sampleId)) {
    throw new Error(`${label}: id должен задавать имя одной папки проекта`);
  }
  return {root: canonical(resolveSettingsPath(rule.root)), match: rule.match, segments, id: rule.id, label};
}
function matchProject(relative, rule) {
  const parts = relative.split(path.sep);
  if (parts.length !== rule.segments.length) return null;
  const captures = new Map();
  for (const [index, segment] of rule.segments.entries()) {
    if (segment.wildcard) continue;
    const value = parts[index];
    if (!segment.parameter) {
      if (value !== segment.literal) return null;
      continue;
    }
    const previous = captures.get(segment.parameter);
    if (previous !== undefined && previous !== value) return null;
    captures.set(segment.parameter, value);
  }
  const id = rule.id.replace(ID_PLACEHOLDER, (_, parameter) => captures.get(parameter));
  if (!validProjectId(id)) throw new Error(`${rule.label}: вычисленный id должен быть именем одной папки проекта`);
  return id;
}
function configuredProjects() {
  return projectRules ??= projectSettings().map(compileProjectRule);
}
function project(filename) {
  const target = canonical(filename);
  if (contained(canonical(getMemoryRoot()), target)) return null;
  const candidates = configuredProjects().filter(rule => target !== rule.root && contained(rule.root, target));
  if (!candidates.length) return null;
  let dir = target;
  try { if (!fs.statSync(dir).isDirectory()) dir = path.dirname(dir); } catch { dir = path.dirname(dir); }
  while (candidates.some(rule => contained(rule.root, dir))) {
    const marker = path.join(dir, '.git');
    if (fs.existsSync(marker)) {
      for (const rule of candidates) {
        if (dir === rule.root || !contained(rule.root, dir)) continue;
        const id = matchProject(path.relative(rule.root, dir), rule);
        if (id !== null) {
          if (!contained(rule.root, canonical(marker))) return null;
          return {id, repo: dir, rule: {root: rule.root, match: rule.match, label: rule.label}};
        }
      }
      // The nearest Git repository owns the target even when it matches no rule.
      return null;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}
function cacheDirectory(input, profile) {
  const session = input.session_id || input.thread_id;
  // Subagents without their own id must never share the main agent's cache.
  const agent = input.agent_id || input.subagent_id || input.agent_thread_id;
  if (!session || (input.agent_type && !agent)) return null;
  return path.join(CACHE, hash(profile), hash(String(session)), hash(String(agent || 'main')));
}
function deliver(input, profile) {
  const cache = cacheDirectory(input, profile);
  if (input.hook_event_name === 'SessionStart') {
    if (cache && SOURCES.has(input.source || 'startup')) fs.rmSync(cache, { recursive: true, force: true });
    return null;
  }
  if (input.hook_event_name !== 'PreToolUse') return null;
  const root = getMemoryRoot();
  const trace = verboseDiagnostics() ? [] : null;
  const memoryRoot = canonical(root);
  const projects = new Map();
  for (const filename of targets(input)) {
    if (trace && contained(memoryRoot, canonical(filename))) {
      trace.push(`Запрошено обращение к памяти через ${input.tool_name}: ${filename}`);
      continue;
    }
    const resolved = project(filename);
    if (!resolved) {
      trace?.push(`Проектное правило не определено для пути: ${filename}`);
      continue;
    }
    projects.set(resolved.id, resolved);
    if (trace) {
      const {id, repo, rule} = resolved;
      trace.push(`Цель: ${filename}. Репозиторий: ${repo}. Совпало правило ${rule.label}: root=${rule.root}, match=${rule.match}, id=${id}`);
    }
  }
  const blocks = [];
  const pendingStamps = [];
  const limit = LIMIT - omittedMessage(projects.size).length - 1;
  let size = CONTEXT_HEADER.length;
  let omitted = 0;
  function append(block) {
    const length = block.length + (blocks.length ? 1 : 0);
    if (size + length > limit) { omitted++; return false; }
    blocks.push(block);
    size += length;
    return true;
  }
  for (const item of projects.values()) {
    const index = path.join(root, 'projects', item.id, 'MEMORY.md');
    let body; let fingerprint;
    try { body = renderIndex(index); fingerprint = body === null ? 'missing' : hash(body); }
    catch (error) {
      if (error.code !== 'ENOENT') {
        const reason = error.code || error.message;
        append(`Индекс памяти ${item.id} не прочитан: ${reason}. Путь: ${index}`);
        trace?.push(`Индекс не прочитан: ${index} (${reason})`);
        continue;
      }
      body = null; fingerprint = 'missing';
    }
    const stamp = cache ? path.join(cache, hash(item.id) + '.json') : null;
    if (stamp) {
      try {
        if (JSON.parse(fs.readFileSync(stamp, 'utf8')).fingerprint === fingerprint) {
          trace?.push(`Повторная доставка пропущена по кешу: ${index}`);
          continue;
        }
      } catch { /* no delivery in this context */ }
    }
    const prefix = `\nПроект: ${item.id}\nРепозиторий: ${item.repo}\nИндекс памяти: ${index}\nОтносительные ссылки разрешать от ${path.dirname(index)}.\n`;
    const full = body === null ? prefix + 'У этого проекта пока нет памяти. Не подменяй её памятью другого проекта.' : prefix + body;
    const available = limit - size - (blocks.length ? 1 : 0);
    const suffix = `\n[Индекс сокращён. Полный файл: ${index}.]`;
    const block = full.length > available && available < prefix.length + suffix.length
      ? null
      : shorten(full, available, suffix);
    if (block === null) {
      const sent = append(`Дополнительный индекс, прочитать по необходимости: ${index}`);
      if (sent) trace?.push(`Индекс не помещается в контекст, передан путь: ${index}`);
      else trace?.push(`Путь не помещается в контекст: ${index}`);
      continue;
    }
    if (!append(block)) continue;
    const truncated = block !== full;
    if (trace) {
      const status = body === null ? 'Индекс пока отсутствует' : (truncated ? 'Индекс выдан частично' : 'Выдан индекс');
      trace.push(`${status}: ${index}`);
    }
    if (stamp && !truncated) pendingStamps.push({stamp, fingerprint});
  }
  if (omitted) blocks.push(omittedMessage(omitted));
  if (!blocks.length && !trace?.length) return null;
  const result = {};
  if (blocks.length) {
    result.hookSpecificOutput = {
      hookEventName: 'PreToolUse',
      additionalContext: CONTEXT_HEADER + blocks.join('\n'),
    };
  }
  if (trace?.length) result.systemMessage = 'Диагностика памяти:\n' + trace.join('\n');
  for (const {stamp, fingerprint} of pendingStamps) {
    try {
      fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
      const temporary = stamp + '.' + process.pid + '.tmp';
      fs.writeFileSync(temporary, JSON.stringify({ fingerprint }), { mode: 0o600 });
      fs.renameSync(temporary, stamp);
    } catch { /* failed cache must cause redelivery, never suppress context */ }
  }
  return result;
}
if (require.main === module) {
  let raw = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', part => { raw += part; });
  process.stdin.on('end', () => {
    let input; try { input = JSON.parse(raw || '{}'); } catch { return; }
    try { const result = deliver(input, process.argv[2] || 'unknown'); if (result) process.stdout.write(JSON.stringify(result)); }
    catch (error) {
      if (error instanceof SettingsError) {
        process.stdout.write(JSON.stringify({
          systemMessage: error.message,
          hookSpecificOutput: {hookEventName: 'PreToolUse', additionalContext: error.message},
        }));
        return;
      }
      process.stdout.write(JSON.stringify({systemMessage: `Проектный индекс памяти не доставлен: ${error.message}`}));
    }
  });
}
module.exports = { deliver, targets, project, configuredProjects };
