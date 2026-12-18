'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {copyPluginFixture} = require('./plugin-fixture.cjs');

function fixture(t, diagnostics = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-trigger-profile-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const memory = path.join(root, 'memory');
  const plugin = copyPluginFixture(root, {memoryRoot: memory, diagnostics});
  const script = path.join(plugin, 'scripts/claude-code/memory-trigger.js');
  const records = path.join(memory, 'harness/claude');
  fs.mkdirSync(records, {recursive: true});
  fs.writeFileSync(path.join(records, 'fact.md'), '---\nname: profile-fact\ndescription: Relevant fact\nmetadata:\n  paths:\n    - /project/file.txt\n---\nBody');
  function run(profile, extraEnv = {}, file = '/project/file.txt') {
    const env = {...process.env, AGENT_MEMORY_SETTINGS: path.join(plugin, 'settings.json'), MEMORY_ROOT: memory, TMPDIR: root, TMP: root, TEMP: root};
    delete env.MEMORY_TRIGGER_STATE_DIR;
    const result = spawnSync(process.execPath, [script, ...profile], {
      input: JSON.stringify({tool_name: 'Read', session_id: 'same-session', tool_input: {file_path: file}}),
      env: {...env, ...extraEnv}, encoding: 'utf8', timeout: 10000,
    });
    assert.ifError(result.error);
    return result;
  }
  return {root, run, records};
}

test('Claude and Kimi independently receive reminders for the same session id', t => {
  const f = fixture(t);
  for (const profile of ['claude', 'kimi']) {
    const first = f.run([profile]);
    assert.equal(first.status, 0, first.stderr);
    assert.match(JSON.parse(first.stdout).hookSpecificOutput.additionalContext, /profile-fact/);
    const second = f.run([profile]);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(second.stdout, '');
    assert.equal(fs.readdirSync(path.join(f.root, 'memory-trigger-' + profile)).length, 1);
  }
});

test('omitted profile retains Claude default state and explicit override works', t => {
  const f = fixture(t);
  assert.match(f.run([]).stdout, /profile-fact/);
  assert.equal(f.run(['claude']).stdout, '');
  const state = path.join(f.root, 'isolated-state');
  assert.match(f.run(['kimi'], {MEMORY_TRIGGER_STATE_DIR: state}).stdout, /profile-fact/);
  assert.equal(fs.readdirSync(state).length, 1);
  assert.ok(!fs.existsSync(path.join(f.root, 'memory-trigger-kimi')));
});

test('invalid profile fails visibly without sharing or creating state', t => {
  const f = fixture(t), result = f.run(['unsupported']);
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Неизвестный профиль/);
  assert.deepEqual(fs.readdirSync(f.root).sort(), ['memory', 'plugin']);
});

test('verbose reminders report a proposed note path without claiming a completed read', t => {
  const f = fixture(t, {verbose: true});
  const result = JSON.parse(f.run(['claude']).stdout);
  assert.ok(result.systemMessage.startsWith('Предложены записи обвязки агента: '));
  assert.ok(result.systemMessage.includes(path.join(f.root, 'memory/harness/claude/fact.md')));
  assert.ok(!result.systemMessage.includes('Relevant fact'));
});

test('reminders work when a symbolic link identifies the storage root', t => {
  const f = fixture(t);
  const alias = path.join(f.root, 'memory-alias');
  fs.symlinkSync(path.join(f.root, 'memory'), alias, 'dir');
  const result = f.run(['claude'], {MEMORY_ROOT: alias});
  assert.equal(result.status, 0, result.stderr);
  assert.match(JSON.parse(result.stdout).hookSpecificOutput.additionalContext, /profile-fact/);
});

test('flow-style YAML and CRLF work and equal names deduplicate by canonical file', t => {
  const f = fixture(t);
  const a = path.join(f.records, 'first.md');
  fs.writeFileSync(a, '---\r\nname: common label\r\nmetadata:\r\n  paths: [/project/a]\r\n---\r\n');
  fs.writeFileSync(path.join(f.records, 'second.md'), '---\nname: common label\nmetadata:\n  paths: [/project/b]\n---\n');
  fs.symlinkSync(a, path.join(f.records, 'alias.md'));
  const first = f.run(['claude'], {}, '/project/a').stdout;
  assert.match(first, /first\.md/);
  assert.equal(first.split('common label').length, 2);
  assert.match(f.run(['claude'], {}, '/project/b').stdout, /second\.md/);
  assert.equal(f.run(['claude'], {}, '/project/a').stdout, '');
  assert.equal(f.run(['claude'], {}, '/project/b').stdout, '');
});
