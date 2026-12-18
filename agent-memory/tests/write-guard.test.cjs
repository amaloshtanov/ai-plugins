'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {copyPluginFixture} = require('./plugin-fixture.cjs');

function fixture(t, diagnostics = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-write-guard-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const memory = path.join(root, 'memory');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(path.join(memory, 'shared'), {recursive: true});
  fs.mkdirSync(workspace);
  const plugin = copyPluginFixture(root, {memoryRoot: memory, diagnostics});
  const script = path.join(plugin, 'scripts/common/write-guard.cjs');
  const file = relative => path.join(memory, relative);
  function run(tool, input) {
    const result = spawnSync(process.execPath, [script], {
      encoding: 'utf8',
      timeout: 10000,
      input: JSON.stringify({hook_event_name: 'PreToolUse', cwd: workspace, tool_name: tool, tool_input: input}),
      env: {...process.env, AGENT_MEMORY_SETTINGS: path.join(plugin, 'settings.json'), MEMORY_ROOT: memory},
    });
    assert.ifError(result.error);
    return {status: result.status, stderr: result.stderr, output: result.stdout ? JSON.parse(result.stdout) : null};
  }
  function patch(...sections) {
    return run('apply_patch', '*** Begin Patch\n' + sections.join('\n') + '\n*** End Patch');
  }
  function add(filename, text) {
    return '*** Add File: ' + filename + '\n' + text.split('\n').map(line => '+' + line).join('\n');
  }
  return {root, workspace, file, run, patch, add};
}

function allowed(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.notEqual(result.output?.hookSpecificOutput?.permissionDecision, 'deny');
}
function denied(result, pattern) {
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.output.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(result.stderr, pattern);
}

test('direct creation and changes of an existing note use the same writer redirection', t => {
  const f = fixture(t);
  const target = f.file('shared/note.md');
  denied(f.run('Write', {file_path: target, content: 'New'}), /memory\.cjs write/);
  denied(f.run('Edit', {file_path: target, old_string: '', new_string: 'New'}), /memory\.cjs write/);
  fs.writeFileSync(target, 'Legacy note');
  denied(f.run('Write', {file_path: target, content: 'Changed'}), /memory\.cjs write/);
  denied(f.run('Edit', {file_path: target, old_string: 'Legacy', new_string: 'Changed'}), /memory\.cjs write/);
  denied(f.run('MultiEdit', {file_path: target, edits: [{old_string: 'Legacy', new_string: 'Changed'}]}), /memory\.cjs write/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'Legacy note');
});

test('native patches reject additions, updates, deletes and both directions of moves involving a record', t => {
  const f = fixture(t);
  const outside = path.join(f.workspace, 'file.md');
  const target = f.file('shared/note.md');
  fs.writeFileSync(target, 'Existing');
  const nativePath = path.relative(f.workspace, target);
  for (const section of [
    f.add(nativePath, 'New'),
    ' *** Update File: ' + nativePath + '\n@@\n-Existing\n+Changed',
    '*** Delete File: ' + nativePath,
    '*** Update File: ' + nativePath + '\n*** Move to: ' + outside,
    '*** Update File: ' + outside + '\n*** Move to: ' + nativePath,
  ]) denied(f.patch(section), /memory\.cjs write/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'Existing');
});

test('structured project note reads require checked read while other reads stay available', t => {
  const f = fixture(t);
  const projectNote = f.file('projects/billing/flow.md');
  denied(f.run('Read', {file_path: projectNote}), /memory\.cjs read.*--historical/);
  denied(f.run('functions.read_file', {path: projectNote}), /memory\.cjs read/);
  for (const target of [f.file('projects/billing/MEMORY.md'), f.file('shared/note.md'), f.file('README.md'), path.join(f.workspace, 'code.md')]) {
    allowed(f.run('Read', {file_path: target}));
  }
});

test('direct index creation checks links and verbose mode reports the index', t => {
  const f = fixture(t, {verbose: true});
  const index = f.file('shared/MEMORY.md');
  denied(f.run('Write', {file_path: index, content: '# Shared\n[Fact][link]\n\n[link]: missing.md'}), /отсутствующий/);
  fs.writeFileSync(f.file('shared/fact.md'), 'Existing');
  const result = f.run('Write', {file_path: index, content: '# Shared\n[Fact][link]\n\n[link]: fact.md "Title"'});
  allowed(result);
  assert.ok(result.output.systemMessage.includes(index));
  assert.equal(fs.existsSync(index), false);
});

test('manual indexes and protocol remain editable while a patch adding a note is indivisible', t => {
  const f = fixture(t);
  const index = f.file('shared/MEMORY.md');
  allowed(f.patch(f.add(index, '# Shared\n[Web](<https://example.com>)')));
  denied(f.patch(f.add(index, '# Shared'), f.add(f.file('shared/note.md'), 'New')), /memory\.cjs write/);
  fs.writeFileSync(index, '# Old');
  allowed(f.run('Edit', {file_path: index, old_string: '# Old', new_string: '# New'}));
  allowed(f.run('Write', {file_path: f.file('README.md'), content: '# Protocol'}));
});

test('index links in fenced examples and inline code are ignored, real references still work', t => {
  const f = fixture(t);
  const index = f.file('shared/MEMORY.md');
  const content = '# Shared\n\n```md\n[Example](missing.md)\n[example]: missing.md\n```\n\n' +
    '~~~\n[Another example](missing.md)\n~~~\n\n``Example `[Inline](missing.md)` example``\n\n[Actual](note.md)';
  denied(f.run('Write', {file_path: index, content}), /note\.md/);
  fs.writeFileSync(f.file('shared/note.md'), 'Existing note');
  allowed(f.run('Write', {file_path: index, content}));
});

test('ordinary code files and tools without structured paths are outside the hook protocol', t => {
  const f = fixture(t);
  const code = path.join(f.workspace, 'new.js');
  const note = f.file('shared/note.md');
  allowed(f.run('Write', {file_path: code, content: 'No metadata'}));
  allowed(f.patch(f.add(code, '*** Add File: ' + note)));
  allowed(f.run('Bash', {command: 'cat ' + note}));
  allowed(f.run('mcp__filesystem__write_file', {file_path: note, content: 'No metadata'}));
});

test('a symlink cannot mask a managed record or publish outside the memory root', t => {
  const f = fixture(t);
  const alias = path.join(f.workspace, 'alias.md');
  fs.symlinkSync(f.file('shared/note.md'), alias);
  denied(f.run('Write', {file_path: alias, content: 'New'}), /memory\.cjs write/);
  fs.symlinkSync(path.join(f.root, 'outside-new.md'), f.file('shared/link.md'));
  denied(f.run('Write', {file_path: f.file('shared/link.md'), content: 'New'}), /symlink/);
});
