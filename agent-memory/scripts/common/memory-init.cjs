'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {PLUGIN_ROOT} = require('./paths.cjs');
const {canonical, contained} = require('./filesystem-paths.cjs');

const TEMPLATE_ROOT = path.join(PLUGIN_ROOT, 'templates', 'memory');

function createDirectory(directory) {
  try { fs.mkdirSync(directory); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!fs.lstatSync(directory).isDirectory()) throw new Error('На месте каталога находится файл или символическая ссылка');
  }
}

function createIndex(template, file) {
  const existing = fs.lstatSync(file, {throwIfNoEntry: false});
  if (existing?.isFile() || existing?.isSymbolicLink()) return;
  if (existing) throw new Error('На месте индекса ожидается обычный файл');

  const temporary = fs.mkdtempSync(path.join(path.dirname(file), '.agent-memory-init-'));
  const staged = path.join(temporary, 'index');
  try {
    fs.copyFileSync(template, staged);
    // A competing starter may win. link publishes the complete file without replacing its destination.
    try { fs.linkSync(staged, file); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const current = fs.lstatSync(file);
      if (!current.isFile() && !current.isSymbolicLink()) throw new Error('На месте индекса ожидается обычный файл');
    }
  } finally {
    fs.rmSync(temporary, {recursive: true, force: true});
  }
}

function initializeMemory(root) {
  const warnings = [];

  function attempt(destination, initialize) {
    try { initialize(); }
    catch (error) { warnings.push(`Не удалось подготовить память по пути ${destination}: ${error.code || error.message}`); }
  }

  function populate(template, directory) {
    for (const entry of fs.readdirSync(template, {withFileTypes: true})) {
      const source = path.join(template, entry.name);
      const destination = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        attempt(destination, () => {
          createDirectory(destination);
          populate(source, destination);
        });
      } else if (entry.isFile() && entry.name === 'MEMORY.md') {
        attempt(destination, () => createIndex(source, destination));
      }
    }
  }

  attempt(root, () => {
    const template = fs.realpathSync(TEMPLATE_ROOT);
    const destination = canonical(root);
    if (contained(template, destination)) throw new Error('memoryRoot находится внутри шаблонов пакета');
    fs.mkdirSync(destination, {recursive: true});
    populate(template, destination);
  });
  return warnings;
}

module.exports = {initializeMemory};
