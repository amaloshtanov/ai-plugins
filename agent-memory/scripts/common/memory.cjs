#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const {snapshotSource, readRecord} = require('./memory-read.cjs');
const {writeRecord, RevisionConflict} = require('./memory-write.cjs');
const {renderIndex} = require('./memory-index.cjs');
const {classify, repository} = require('./record-policy.cjs');
const {auditMemory} = require('./memory-audit.cjs');

function run([command, filename, flag, ...rest]) {
  if (command === 'audit' && filename === undefined) return auditMemory();
  if (!filename || rest.length || (flag !== undefined && (command !== 'read' || flag !== '--historical'))) {
    throw new Error('Использование: memory.cjs source <файл> | read <путь> [--historical] | write <заметка> | audit');
  }
  if (command === 'source') return snapshotSource(filename);
  if (command === 'write') return writeRecord(filename, JSON.parse(fs.readFileSync(0, 'utf8')));
  if (command === 'read') {
    const info = classify(filename);
    if (info?.kind === 'index' && flag === undefined) {
      const content = renderIndex(info.file, {resolveRepository: repository});
      if (content === null) return {status: 'missing', file: info.file};
      return {status: 'index', file: info.file, content};
    }
    return readRecord(filename, flag === '--historical');
  }
  throw new Error('Неизвестная команда памяти: ' + command);
}

try {
  process.stdout.write(JSON.stringify(run(process.argv.slice(2))) + '\n');
} catch (error) {
  if (error instanceof RevisionConflict) {
    process.stdout.write(JSON.stringify({status: 'conflict', currentRevision: error.currentRevision, message: error.message}) + '\n');
    process.exitCode = 2;
  } else {
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  }
}
