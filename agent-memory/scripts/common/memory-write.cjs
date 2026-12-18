'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {classify, validate} = require('./record-policy.cjs');
const {sha256, readRegularFile, sourceDifferences} = require('./memory-read.cjs');

class RevisionConflict extends Error {
  constructor(currentRevision) {
    super('Запись изменилась. Перечитай текущую версию и объедини совместимые изменения.');
    this.currentRevision = currentRevision;
  }
}

function withLock(root, write) {
  fs.mkdirSync(root, {recursive: true});
  // The child locks the same open-file description. Closing the parent descriptor releases it.
  const fd = fs.openSync(path.join(root, '.agent-memory.lock'),
    fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('Путь блокировки должен быть обычным файлом');
    const locked = spawnSync('flock', ['-x', '-w', '10', '3'], {stdio: ['ignore', 'ignore', 'pipe', fd], encoding: 'utf8'});
    if (locked.error) throw locked.error;
    if (locked.status !== 0) throw new Error('Не удалось получить блокировку памяти' + (locked.stderr ? ': ' + locked.stderr.trim() : ''));
    return write();
  } finally {
    fs.closeSync(fd);
  }
}

function atomicReplace(file, bytes) {
  const directory = path.dirname(file);
  fs.mkdirSync(directory, {recursive: true});
  const temporary = fs.mkdtempSync(path.join(directory, '.agent-memory-'));
  const staged = path.join(temporary, 'record');
  try {
    fs.writeFileSync(staged, bytes, {mode: 0o600, flush: true});
    fs.renameSync(staged, file);
  } finally {
    fs.rmSync(temporary, {recursive: true, force: true});
  }
}

function revision(file) {
  try { return sha256(readRegularFile(file)); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

function writableRecord(filename) {
  const info = classify(filename);
  if (info?.kind !== 'record') throw new Error('Ожидается путь к заметке внутри хранилища памяти');
  return info;
}

function writeRecord(filename, {expectedRevision, content}) {
  if (expectedRevision !== null && (typeof expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(expectedRevision))) {
    throw new Error('Для создания передай expectedRevision: null, для обновления - revision из read');
  }
  if (typeof content !== 'string') throw new Error('content должен содержать полный текст заметки');
  const {root} = writableRecord(filename);
  return withLock(root, () => {
    const info = writableRecord(filename);
    if (info.root !== root) throw new Error('Корень памяти изменился во время записи');
    const {file} = info;
    const currentRevision = revision(file);
    if (currentRevision !== expectedRevision) throw new RevisionConflict(currentRevision);
    let validated;
    try { validated = validate(file, content, {isNew: currentRevision === null}); }
    catch (error) {
      if (currentRevision === null) throw error;
      throw new Error('При обновлении старой заметки приведи метаданные к действующему формату. ' + error.message);
    }
    const {sourceWarnings, digests} = validated;
    if (digests) {
      const differences = sourceDifferences(digests);
      if (differences.length) {
        const detail = differences.map(({file: source, reason}) => `${source} (${reason})`).join(', ');
        throw new Error('Заметка не опубликована. Перепроверь вывод и получи новые снимки через source: ' + detail);
      }
    }
    const bytes = Buffer.from(content, 'utf8');
    atomicReplace(file, bytes);
    return {status: 'written', file, revision: sha256(bytes), ...(sourceWarnings?.length ? {warnings: sourceWarnings} : {})};
  });
}

module.exports = {writeRecord, RevisionConflict};
