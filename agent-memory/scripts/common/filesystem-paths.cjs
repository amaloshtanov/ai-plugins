'use strict';

const fs = require('node:fs');
const path = require('node:path');

function contained(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

function canonical(filename, seen = new Set()) {
  try { return fs.realpathSync(filename); }
  catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
    let link;
    try { if (fs.lstatSync(filename).isSymbolicLink()) link = fs.readlinkSync(filename); }
    catch (failure) { if (!['ENOENT', 'ENOTDIR'].includes(failure.code)) throw failure; }
    if (link !== undefined) {
      if (seen.has(filename)) throw new Error('Циклическая символическая ссылка');
      seen.add(filename);
      return canonical(path.resolve(path.dirname(filename), link), seen);
    }
    const parent = path.dirname(filename);
    return parent === filename ? filename : path.join(canonical(parent, seen), path.basename(filename));
  }
}

// Fixed locations such as indexes and profile directories retain their role after resolution.
function resolveManagedPath(root, filename) {
  const realRoot = canonical(root);
  const base = contained(root, filename) ? root : realRoot;
  if (!contained(base, filename)) throw new Error('Путь находится за пределами корня памяти');
  const expected = path.join(realRoot, path.relative(base, filename));
  const real = canonical(expected);
  if (!contained(realRoot, real)) throw new Error('Символическая ссылка выходит за корень памяти');
  if (real !== expected) throw new Error('Символическая ссылка меняет расположение служебного пути памяти');
  return {root: realRoot, file: real};
}

module.exports = {canonical, contained, resolveManagedPath};
