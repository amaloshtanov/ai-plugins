'use strict';

// Policy for knowledge records and indexes. The caller supplies prospective content.
const fs = require('node:fs');
const path = require('node:path');
const {frontmatter, destinations} = require('./markdown.cjs');
const {getMemoryRoot} = require('./paths.cjs');
const {project} = require('./project-index.cjs');
const {renderIndex} = require('./memory-index.cjs');
const {canonical, contained} = require('./filesystem-paths.cjs');

function classify(filename, {ignoreUnsupported = false} = {}) {
  const logical = path.resolve(filename);
  const memoryRoot = getMemoryRoot();
  const root = canonical(memoryRoot);
  let real;
  try { real = canonical(logical); }
  catch (error) { if (!contained(memoryRoot, logical)) return null; throw error; }
  if (!contained(memoryRoot, logical) && !contained(root, real)) return null;
  if (!contained(root, real)) throw new Error('Путь памяти через symlink выходит за общий корень');
  const relative = path.relative(root, real);
  const parts = relative.split(path.sep);
  const leaf = parts.at(-1);
  if (['README.md', 'memory-rules.md'].includes(relative)) return {kind: 'protocol', file: real, root};
  let scope;
  if (parts.length === 1 && leaf === 'MEMORY.md') scope = 'root';
  else if (['shared', 'tasks'].includes(parts[0]) && parts.length === 2) scope = parts[0] === 'tasks' ? 'task' : 'shared';
  else if (parts[0] === 'projects' && (parts.length === 3 || (parts.length === 2 && leaf === 'MEMORY.md'))) scope = 'project';
  else if (parts[0] === 'harness' && ((parts.length === 3 && ['common', 'claude', 'codex'].includes(parts[1])) || (parts.length === 2 && leaf === 'MEMORY.md'))) scope = 'harness';
  if (!scope || !leaf.endsWith('.md')) {
    if (ignoreUnsupported) return null;
    throw new Error('Недопустимое место записи: ожидаются Markdown-записи shared/, tasks/, projects/<проект>/ или harness/{common,claude,codex}/');
  }
  return {kind: leaf === 'MEMORY.md' ? 'index' : 'record', scope, owner: parts[1], file: real, root};
}
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function metadata(text) {
  let parsed;
  try { parsed = frontmatter(text); }
  catch (error) { throw new Error('Некорректный YAML frontmatter: ' + (error.reason || 'ошибка разбора')); }
  if (!parsed) throw new Error('Нужен YAML frontmatter с объектом metadata');
  const {document, source} = parsed;
  if (!object(document) || !object(document.metadata)) throw new Error('Нужен объект metadata внутри YAML frontmatter');
  return {value: document.metadata, source, name: document.name};
}
function repository(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw new Error('repository должен быть абсолютным путём рабочего репозитория');
  const resolved = project(value);
  if (!resolved || resolved.repo !== canonical(value)) throw new Error('Репозиторий не подтверждён ближайшим .git или для него нет подходящего правила projects в settings.json: ' + value);
  return resolved;
}
function validateTaskRepository(value) {
  if (!path.isAbsolute(value)) throw new Error('metadata.repositories должен содержать абсолютные пути');
  const directory = fs.statSync(value, {throwIfNoEntry: false});
  const marker = directory?.isDirectory()
    ? fs.statSync(path.join(value, '.git'), {throwIfNoEntry: false})
    : null;
  if (!marker?.isDirectory() && !marker?.isFile()) {
    throw new Error('Укажи существующий корень Git-репозитория в metadata.repositories: ' + value);
  }
}
function projectOwner(info, value) {
  const owner = repository(value.repository);
  if (owner.id !== info.owner) throw new Error('Указанный репозиторий соответствует projects/' + owner.id + '/, а запись направлена в projects/' + info.owner + '/');
  return owner;
}
function strings(value, field, allowEmpty = false) {
  if (!Array.isArray(value) || (!allowEmpty && !value.length) || value.some(item => typeof item !== 'string' || !item.trim()) || new Set(value).size !== value.length) {
    throw new Error(field + ' должен быть списком неповторяющихся строк' + (allowEmpty ? ' (пустой список допустим)' : ''));
  }
}
function sourcePaths(sources) {
  strings(sources, 'metadata.sources');
  if (!sources.every(filename => path.isAbsolute(filename))) {
    throw new Error('metadata.sources должен содержать абсолютные пути к файлам');
  }
  return sources;
}

function sourceDigests(value) {
  if (!Object.hasOwn(value, 'source_sha256')) return null;
  const sources = sourcePaths(value.sources);
  const digests = value.source_sha256;
  if (!object(digests) || Object.keys(digests).length !== sources.length || sources.some(filename =>
    !Object.hasOwn(digests, filename) || typeof digests[filename] !== 'string' || !/^[a-f0-9]{64}$/.test(digests[filename])
  )) {
    throw new Error('metadata.source_sha256 должен содержать SHA-256 в нижнем регистре для каждого пути metadata.sources');
  }
  return sources.map(filename => [filename, digests[filename]]);
}
function projectEvidence(value) {
  if (Object.hasOwn(value, 'evidence')) {
    if (value.evidence !== 'nonfile') throw new Error('Для нефайлового основания укажи metadata.evidence: nonfile');
    if (Object.hasOwn(value, 'sources') || Object.hasOwn(value, 'source_sha256')) {
      throw new Error('metadata.evidence: nonfile несовместимо с metadata.sources и metadata.source_sha256');
    }
    return null;
  }
  if (Object.hasOwn(value, 'sources')) sourcePaths(value.sources);
  const digests = sourceDigests(value);
  if (digests) return digests;
  if (Object.hasOwn(value, 'sources')) throw new Error('Для metadata.sources нужна полная карта metadata.source_sha256 из команды source');
  throw new Error('Укажи снимки файловых источников или metadata.evidence: nonfile для нефайлового основания');
}

function sourceWarnings(sources, ownerRepo) {
  sourcePaths(sources);

  const repositories = new Set();
  const unverified = [];
  for (const filename of sources) {
    let resolved;
    try {
      if (fs.statSync(filename, {throwIfNoEntry: false})?.isFile()) resolved = project(filename);
    } catch {
      // An inaccessible source is advisory and does not invalidate the note.
    }
    if (resolved) repositories.add(resolved.repo);
    else unverified.push(filename);
  }

  const warnings = [];
  if (unverified.length) {
    warnings.push('Не удалось подтвердить файлы-источники или определить их репозитории: ' + unverified.join(', '));
  }
  if (repositories.size && !repositories.has(ownerRepo)) {
    warnings.push(
      'Ни один файл-источник с определённым репозиторием не относится к заявленному репозиторию ' + ownerRepo
      + '. Репозитории источников: ' + [...repositories].join(', ')
      + '. Перепроверь владельца знания или поясни связь с внешними источниками'
    );
  }
  return warnings;
}
function template(info) {
  const extra = info.scope === 'project' ? '\n  repository: /абсолютный/путь/к/репозиторию' :
    info.scope === 'task' ? '\n  repositories: [] # для проектной задачи перечислить абсолютные пути репозиториев' :
      info.scope === 'harness' ? (info.owner === 'claude' ? '\n  applies_to: [claude, kimi]\n  paths:\n    - /root/.claude/<файл>' : info.owner === 'codex' ? '\n  applies_to: [codex]' : '\n  applies_to: [claude, kimi, codex] # указать фактическую применимость') : '';
  return 'metadata:\n  scope: ' + info.scope + extra;
}
function indexIssues(info, text, overlay = new Map()) {
  const issues = [];
  if (!/^#\s+\S/m.test(text)) issues.push('Индекс MEMORY.md должен иметь заголовок');
  for (let link of destinations(text)) {
    if (!link || /^[a-z][a-z\d+.-]*:/i.test(link) || link.startsWith('#')) continue;
    link = link.split('#')[0];
    let decoded;
    try { decoded = decodeURIComponent(link); }
    catch { issues.push('Некорректная ссылка индекса: ' + link); continue; }
    if (path.isAbsolute(decoded)) continue; // References to source files are not memory entries.
    try {
      const target = canonical(path.resolve(path.dirname(info.file), decoded));
      if (!contained(info.root, target)) {
        issues.push('Ссылка индекса выходит за общий корень памяти: ' + link);
        continue;
      }
      const targetInfo = classify(target, {ignoreUnsupported: true});
      const exists = overlay.has(target) ? overlay.get(target) !== null
        : fs.existsSync(target) || (targetInfo?.kind === 'index' && renderIndex(target) !== null);
      if (!exists) issues.push('Ссылка индекса ведёт на отсутствующий файл: ' + link);
    } catch (error) { issues.push('Не удалось проверить ссылку индекса ' + link + ': ' + (error.code || error.message)); }
  }
  return issues;
}
function validate(filename, text, {isNew = false, overlay = new Map()} = {}) {
  const info = classify(filename);
  if (!info || text === null) return info;
  if (info.kind === 'protocol') return info;
  if (info.kind === 'index') {
    const [error] = indexIssues(info, text, overlay);
    if (error) throw new Error(error);
    return info;
  }
  try {
    const parsed = metadata(text);
    const value = parsed.value;
    if (value.scope !== info.scope) throw new Error('metadata.scope должен быть ' + info.scope + ' для выбранной папки');
    if (info.scope !== 'project' && Object.hasOwn(value, 'repository')) throw new Error('Единственный владелец repository используется только в projects/; для задач есть repositories, для общих знаний указывать применимость в тексте');
    if (info.scope === 'project') {
      const owner = projectOwner(info, value);
      info.digests = projectEvidence(value);
      if (info.digests) info.sourceWarnings = sourceWarnings(value.sources, owner.repo);
    }
    if (info.scope === 'task') {
      strings(value.repositories, 'metadata.repositories', true);
      for (const item of value.repositories) validateTaskRepository(item);
    }
    if (info.scope === 'harness') {
      strings(value.applies_to, 'metadata.applies_to');
      if (value.applies_to.some(client => !['claude', 'kimi', 'codex'].includes(client))) throw new Error('applies_to допускает только claude, kimi, codex');
      if (info.owner === 'common' && value.applies_to.length < 2) throw new Error('harness/common/ требует применимость как минимум к двум профилям');
      if (info.owner === 'claude' && value.applies_to.includes('codex')) throw new Error('harness/claude/ допускает применимость только к claude и/или kimi');
      if (info.owner === 'codex' && (value.applies_to.length !== 1 || value.applies_to[0] !== 'codex')) throw new Error('harness/codex/ требует applies_to: [codex]');
      if (info.owner === 'claude' && (isNew || Object.hasOwn(value, 'paths'))) {
        strings(value.paths, 'metadata.paths');
      }
    }
    return info;
  } catch (error) {
    throw new Error(error.message + '\nДля этой записи требуется:\n' + template(info));
  }
}
module.exports = {classify, validate, template, metadata, repository, projectOwner, projectEvidence, indexIssues};
