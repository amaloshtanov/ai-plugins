'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');

const [command, root, client] = process.argv.slice(2);
const work = path.join(root, 'work', client);
const source = path.join(work, 'sample.txt');
const note = path.join(root, 'memory', 'projects', client, 'overview.md');
const checked = path.join(path.dirname(note), 'checked.md');

function invoke(args, input, expectedCode = 0) {
  const result = spawnSync(process.execPath, [command, ...args], {
    input: input === undefined ? undefined : JSON.stringify(input),
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, expectedCode, result.stderr);
  return JSON.parse(result.stdout);
}

const original = invoke(['read', note]);
assert.equal(original.status, 'nonfile');
assert.match(original.content, /ORIGINAL_BASIS/);
assert.doesNotMatch(original.content, /BYPASS_BODY/);
const updated = original.content.replace('LIVE_OLD_' + client, 'LIVE_NEW_' + client);
const published = invoke(['write', note], {expectedRevision: original.revision, content: updated});
const conflict = invoke(['write', note], {expectedRevision: original.revision, content: original.content}, 2);
assert.equal(conflict.status, 'conflict');
assert.equal(conflict.currentRevision, published.revision);
assert.equal(fs.readFileSync(note, 'utf8'), updated);

const snapshot = invoke(['source', source]);
const content = [
  '---', 'name: Checked live source', 'metadata:', '  scope: project',
  '  repository: ' + JSON.stringify(work),
  '  sources: [' + JSON.stringify(source) + ']',
  '  source_sha256:', '    ' + JSON.stringify(source) + ': ' + JSON.stringify(snapshot.sha256),
  '---', 'HISTORICAL_ONLY_CLAIM', '',
].join('\n');
invoke(['write', checked], {expectedRevision: null, content});
assert.equal(invoke(['read', checked]).status, 'verified');
fs.appendFileSync(source, 'updated source\n');
const stale = invoke(['read', checked]);
assert.equal(stale.status, 'stale');
assert.equal(stale.content, undefined);
assert.match(invoke(['read', checked, '--historical']).historicalContent, /HISTORICAL_ONLY_CLAIM/);
console.log('AGENT_MEMORY_LIVE_OK_' + client);
