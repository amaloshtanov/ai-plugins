'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {copyPluginFixture} = require('./plugin-fixture.cjs');

test('external settings take precedence and resolve projects, memory and local rules from the selected file', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-settings-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const plugin = copyPluginFixture(root, {memoryRoot: './legacy-memory'});
  const configRoot = path.join(root, 'config');
  const userDirectory = path.join(configRoot, 'agent-memory');
  const selected = path.join(root, 'profile', 'custom.json');
  const profile = path.dirname(selected);
  const userFile = path.join(userDirectory, 'settings.json');
  const env = {...process.env, XDG_CONFIG_HOME: configRoot, MEMORY_CACHE_DIR: path.join(root, 'cache')};
  delete env.AGENT_MEMORY_SETTINGS;
  delete env.MEMORY_ROOT;
  function invoke(script, args, event, extra = {}) {
    const result = spawnSync(process.execPath, [path.join(plugin, 'scripts/common', script), ...args], {
      cwd: root, env: {...env, ...extra}, input: JSON.stringify(event), encoding: 'utf8', timeout: 10000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  function start(extra) {
    return invoke('session-start.cjs', ['codex'], {hook_event_name: 'SessionStart', source: 'startup'}, extra);
  }
  assert.match(start().hookSpecificOutput.additionalContext, /legacy-memory/);

  fs.mkdirSync(userDirectory, {recursive: true});
  fs.writeFileSync(userFile, JSON.stringify({memoryRoot: './user-memory'}));
  assert.ok(start().hookSpecificOutput.additionalContext.includes(path.join(userDirectory, 'user-memory')));
  assert.equal(fs.existsSync(path.join(userDirectory, 'user-memory/tasks/MEMORY.md')), true);

  const ruleDir = path.join(profile, 'rules');
  const repo = path.join(profile, 'work/billing');
  fs.mkdirSync(ruleDir, {recursive: true});
  fs.mkdirSync(path.join(repo, '.git'), {recursive: true});
  fs.writeFileSync(path.join(ruleDir, 'confirm.md'), 'Profile confirmation rule');
  fs.writeFileSync(selected, JSON.stringify({
    memoryRoot: './memory', writing: {mode: 'confirm', rulesDir: './rules'},
    projects: [{root: './work', match: '{repo}', id: 'my--{repo}'}],
  }));
  const explicit = {AGENT_MEMORY_SETTINGS: path.relative(root, selected)};
  const loaded = start(explicit).hookSpecificOutput.additionalContext;
  assert.match(loaded, /Profile confirmation rule/);
  assert.ok(loaded.includes(path.join(profile, 'memory')));
  const delivery = invoke('project-index.cjs', ['codex'], {
    hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {file_path: path.join(repo, 'source.js')},
  }, explicit).hookSpecificOutput.additionalContext;
  assert.ok(delivery.includes(path.join(profile, 'memory/projects/my--billing/MEMORY.md')));

  const absent = start({AGENT_MEMORY_SETTINGS: path.join(profile, 'absent.json')});
  assert.match(absent.systemMessage, /absent\.json: ENOENT/);
  assert.ok(!absent.hookSpecificOutput.additionalContext.includes('user-memory'));
  fs.writeFileSync(userFile, '{');
  assert.ok(start().systemMessage.includes(userFile));
});
