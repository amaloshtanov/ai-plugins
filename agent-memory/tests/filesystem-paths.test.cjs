'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {resolveManagedPath} = require('../scripts/common/filesystem-paths.cjs');

test('managed paths retain their relative location under the resolved storage root', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-paths-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const storage = path.join(directory, 'storage');
  const alias = path.join(directory, 'alias');
  const sibling = path.join(directory, 'sibling');
  const section = path.join(storage, 'section');
  fs.mkdirSync(section, {recursive: true});
  fs.mkdirSync(sibling);
  fs.symlinkSync(storage, alias, 'dir');

  const root = fs.realpathSync(storage);
  const file = path.join(root, 'section', 'entry.md');
  assert.deepEqual(resolveManagedPath(alias, path.join(alias, 'section', 'entry.md')), {root, file});
  assert.deepEqual(resolveManagedPath(alias, file), {root, file});

  fs.symlinkSync(section, path.join(storage, 'other-section'), 'dir');
  assert.throws(() => resolveManagedPath(storage, path.join(storage, 'other-section', 'entry.md')), /меняет расположение/);
  fs.symlinkSync(sibling, path.join(storage, 'linked-section'), 'dir');
  assert.throws(() => resolveManagedPath(storage, path.join(storage, 'linked-section', 'entry.md')), /выходит за корень/);
});
