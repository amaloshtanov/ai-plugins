'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {getMemoryRoot} = require('./paths.cjs');
const {frontmatter, destinations} = require('./markdown.cjs');
const {resolveManagedPath} = require('./filesystem-paths.cjs');

function optional(read, fallback) {
  try { return read(); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return fallback;
  }
}

function entries(directory) {
  return optional(() => fs.readdirSync(directory, {withFileTypes: true}), [])
    .sort((a, b) => a.name.localeCompare(b.name));
}

function noteNames(directory) {
  return entries(directory).filter(entry => entry.isFile() && entry.name.endsWith('.md') &&
    entry.name !== 'MEMORY.md').map(entry => entry.name);
}

function text(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function noteLabel(directory, name, project) {
  let document;
  try {
    const body = optional(() => fs.readFileSync(path.join(directory, name), 'utf8'), null);
    document = body === null ? null : frontmatter(body)?.document;
  } catch (error) {
    if (error.code && error.code !== 'EACCES' && error.code !== 'EPERM') throw error;
  }
  const title = text(document?.name) || name.slice(0, -3);
  const description = project ? '' : text(document?.description);
  const repositories = document?.metadata?.scope === 'task' ? document.metadata.repositories : undefined;
  return {title, description, repositories};
}

function taskProjects(repositories, resolveRepository) {
  if (!Array.isArray(repositories)) return '';
  const ids = new Set();
  let unresolved = 0;
  for (const repository of repositories) {
    try { ids.add(resolveRepository(repository).id); }
    catch { unresolved++; }
  }
  return [
    ids.size ? 'Проекты: ' + [...ids].join(', ') : '',
    unresolved ? 'Не удалось определить проекты: ' + unresolved : '',
  ].filter(Boolean).join(' · ');
}

function link(title, destination, description = '') {
  const label = title.replace(/[\\[\]]/g, '\\$&');
  const target = destination.split('/').map(part => encodeURIComponent(part).replace(/[()]/g, ch => ch === '(' ? '%28' : '%29')).join('/');
  return `- [${label}](${target})${description ? ' - ' + description : ''}`;
}

function existingLinks(body) {
  return new Set(destinations(body || '').flatMap(destination => {
    if (!destination || /^(?:[a-z][a-z\d+.-]*:|\/|#)/i.test(destination)) return [];
    try { return [path.normalize(decodeURIComponent(destination.split('#')[0]))]; }
    catch { return []; }
  }));
}

function renderIndex(filename, {resolveRepository} = {}) {
  const {root, file} = resolveManagedPath(getMemoryRoot(), filename);
  const directory = path.dirname(file);
  const section = path.relative(root, directory).split(path.sep);
  const project = section[0] === 'projects' && section.length === 2;
  const index = optional(() => fs.statSync(file), null);
  if (index && !index.isFile()) throw new Error('Путь индекса должен быть обычным файлом: ' + file);
  if (project) {
    const notes = noteNames(directory);
    if (!notes.length && !index) return null;
    // Project delivery contains only navigation labels. Older manual indexes can contain factual summaries.
    const lines = notes.map(name => link(noteLabel(directory, name, true).title, name));
    return ['# Память проекта', ...lines].join('\n');
  }

  const manual = index ? optional(() => fs.readFileSync(file, 'utf8').trimEnd(), null) : null;
  if (!section[0]) return manual;
  const linked = existingLinks(manual);
  const group = section.length === 1 && ['projects', 'harness'].includes(section[0]);
  const tasks = section.length === 1 && section[0] === 'tasks';
  const lines = group
    ? entries(directory).filter(entry => entry.isDirectory() && noteNames(path.join(directory, entry.name)).length)
      .filter(entry => !linked.has(path.join(entry.name, 'MEMORY.md')))
      .map(entry => link(entry.name, entry.name + '/MEMORY.md'))
    : noteNames(directory).filter(name => !linked.has(name)).map(name => {
      const {title, description, repositories} = noteLabel(directory, name, false);
      const summary = tasks && resolveRepository ? taskProjects(repositories, resolveRepository) : '';
      return link(title, name, [description, summary].filter(Boolean).join(' · '));
    });
  if (!lines.length) return manual;
  return [manual ?? '# Память', '## Записи', lines.join('\n')].join('\n\n');
}

module.exports = {renderIndex};
