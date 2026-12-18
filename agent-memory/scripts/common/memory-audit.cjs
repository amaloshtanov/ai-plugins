'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {configuration, getMemoryRoot} = require('./paths.cjs');
const {configuredProjects} = require('./project-index.cjs');
const {classify, validate, indexIssues} = require('./record-policy.cjs');
const {readRegularFile, readRecord} = require('./memory-read.cjs');

function auditMemory() {
  const flock = spawnSync('flock', ['--version'], {stdio: 'ignore', timeout: 2000});
  const result = {
    environment: {node: process.versions.node, flock: flock.status === 0, settings: null, memoryRoot: null},
    counts: {index: 0, record: 0, nonfile: 0, verified: 0, stale: 0, unverified: 0, invalid: 0},
    issues: [],
  };
  const issue = (file, code, message, details) => {
    result.issues.push({file, code, message, ...(details ? {details} : {})});
  };
  if (!result.environment.flock) issue(null, 'flock', 'Команда flock недоступна для записи');

  try {
    result.environment.settings = configuration().file;
    result.environment.memoryRoot = getMemoryRoot();
    configuredProjects();
  } catch (error) {
    issue(result.environment.settings, 'settings', error.message);
    return result;
  }

  function examine(file) {
    const info = classify(file);
    if (!info || info.kind === 'protocol') return;
    if (info.kind === 'index') {
      result.counts.index++;
      const contents = readRegularFile(info.file).toString('utf8');
      for (const message of indexIssues(info, contents)) issue(file, 'index', message);
    } else if (info.scope === 'project') {
      const note = readRecord(file);
      result.counts[note.status]++;
      if (note.status === 'stale') issue(file, 'stale', 'Снимки источников отличаются', note.differences);
      if (note.status === 'unverified') issue(file, 'unverified', note.reason);
    } else {
      validate(file, readRegularFile(info.file).toString('utf8'));
      result.counts.record++;
    }
  }

  function walk(directory) {
    let entries;
    try { entries = fs.readdirSync(directory, {withFileTypes: true}); }
    catch (error) { issue(directory, 'directory', error.code || error.message); return; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === '.agent-memory.lock' || (entry.isDirectory() && entry.name.startsWith('.agent-memory-'))) continue;
      const file = path.join(directory, entry.name);
      try {
        if (entry.isDirectory()) {
          if (!classify(path.join(file, 'MEMORY.md'), {ignoreUnsupported: true})) {
            throw new Error('Каталог находится вне поддерживаемой структуры памяти');
          }
          walk(file);
        } else {
          examine(file);
        }
      } catch (error) {
        result.counts.invalid++;
        issue(file, 'invalid', error.code || error.message);
      }
    }
  }
  walk(result.environment.memoryRoot);
  return result;
}

module.exports = {auditMemory};
