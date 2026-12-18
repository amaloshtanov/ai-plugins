'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {classify, metadata, projectOwner, projectEvidence} = require('./record-policy.cjs');
const {project} = require('./project-index.cjs');

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function readRegularFile(filename) {
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('Ожидается обычный файл');
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function sourceBytes(filename) {
  if (!project(filename)) throw new Error('Файл-источник должен находиться в настроенном репозитории');
  return readRegularFile(filename);
}

function snapshotSource(filename) {
  const file = path.resolve(filename);
  const bytes = sourceBytes(file);
  const content = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes);
  return {file, sha256: sha256(bytes), content};
}

function sourceDifferences(digests) {
  const differences = [];
  for (const [file, expected] of digests) {
    try {
      if (sha256(sourceBytes(file)) !== expected) differences.push({file, reason: 'changed'});
    } catch (error) {
      differences.push({file, reason: error.code === 'ENOENT' ? 'missing' : 'unavailable'});
    }
  }
  return differences;
}

function projectStatus(info, content) {
  let title;
  try {
    const {value, name} = metadata(content);
    title = typeof name === 'string' ? name : undefined;
    if (value.scope !== 'project') throw new Error('metadata.scope должен быть project');
    projectOwner(info, value);
    const digests = projectEvidence(value);
    if (!digests) return {status: 'nonfile', title};
    const differences = sourceDifferences(digests);
    return differences.length ? {status: 'stale', title, differences} : {status: 'verified', title};
  } catch (error) {
    return {status: 'unverified', title, reason: error.message};
  }
}

function readRecord(filename, historical = false) {
  const info = classify(filename);
  if (info?.kind !== 'record') throw new Error('Ожидается путь к заметке внутри хранилища памяти');
  const bytes = readRegularFile(info.file);
  const content = bytes.toString('utf8');
  const result = {file: info.file, revision: sha256(bytes)};
  if (info.scope !== 'project') return {...result, status: 'record', content};

  const status = projectStatus(info, content);
  const response = {...result, ...status};
  if (status.status === 'verified' || status.status === 'nonfile') response.content = content;
  else if (historical) response.historicalContent = content;
  return response;
}

module.exports = {sha256, readRegularFile, readRecord, snapshotSource, sourceDifferences};
