'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn, spawnSync} = require('node:child_process');
const {copyPluginFixture} = require('./plugin-fixture.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-tool-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const memory = path.join(root, 'memory');
  const workspace = path.join(root, 'work');
  const repository = path.join(workspace, 'billing');
  fs.mkdirSync(path.join(repository, '.git'), {recursive: true});
  const source = path.join(repository, 'retry.js');
  fs.writeFileSync(source, 'const retries = 3;\r\n');
  const plugin = copyPluginFixture(root, {memoryRoot: memory, projects: [{root: workspace, match: '{repo}', id: '{repo}'}]});
  const script = path.join(plugin, 'scripts', 'common', 'memory.cjs');
  const env = {...process.env, AGENT_MEMORY_SETTINGS: path.join(plugin, 'settings.json'), MEMORY_ROOT: memory};
  const projectNote = path.join(memory, 'projects', 'billing', 'retry.md');
  const projectIndex = path.join(path.dirname(projectNote), 'MEMORY.md');
  const task = path.join(memory, 'tasks', 'demo.md');
  function run(args, input) {
    const result = spawnSync(process.execPath, [script, ...args], {env, input: input === undefined ? undefined : JSON.stringify(input), encoding: 'utf8', timeout: 15000});
    assert.ifError(result.error);
    return {code: result.status, result: result.stdout ? JSON.parse(result.stdout) : null, stderr: result.stderr};
  }
  function writeAsync(filename, input) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [script, 'write', filename], {env, stdio: ['pipe', 'pipe', 'pipe']});
      let output = '', stderr = '';
      child.stdout.on('data', chunk => { output += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.stdin.on('error', reject);
      child.on('error', reject);
      child.on('close', code => {
        try { resolve({code, result: output ? JSON.parse(output) : null, stderr}); }
        catch (error) { reject(error); }
      });
      child.stdin.end(JSON.stringify(input));
    });
  }
  function note(digest, sourceFile = source) {
    const snapshot = digest ? `  source_sha256:\n    ${JSON.stringify(sourceFile)}: ${JSON.stringify(digest)}\n` : '';
    return `---\nname: Повторы в billing\ndescription: Непроверенный тезис про таймаут\nmetadata:\n  scope: project\n  repository: ${JSON.stringify(repository)}\n  sources: [${JSON.stringify(sourceFile)}]\n${snapshot}---\nПОВТОРЯЕТ ТРИ РАЗА\n`;
  }
  return {root, memory, workspace, repository, plugin, source, projectNote, projectIndex, task, run, writeAsync, note};
}

function taskText(name, body) {
  return `---\nname: ${name}\nmetadata:\n  scope: task\n  repositories: []\n---\n${body}\n`;
}

test('source snapshot, project write and managed reading hide a stale claim', t => {
  const f = fixture(t);
  const snapshot = f.run(['source', f.source]).result;
  assert.equal(snapshot.content, 'const retries = 3;\r\n');
  const content = f.note(snapshot.sha256);
  const write = f.run(['write', f.projectNote], {expectedRevision: null, content});
  assert.equal(write.code, 0, write.stderr);
  const fresh = f.run(['read', f.projectNote]).result;
  assert.equal(fresh.status, 'verified');
  assert.equal(fresh.content, content);
  assert.equal(fresh.revision, write.result.revision);
  fs.writeFileSync(f.projectIndex, '# Ручной индекс\n- ПОВТОРЯЕТ ТРИ РАЗА\n');
  const index = f.run(['read', f.projectIndex]).result;
  assert.match(index.content, /\[Повторы в billing\]\(retry\.md\)/);
  assert.doesNotMatch(index.content, /ПОВТОРЯЕТ ТРИ РАЗА|Непроверенный тезис/);
  fs.writeFileSync(f.source, 'const retries = 4;\r\n');
  const stale = f.run(['read', f.projectNote]).result;
  assert.equal(stale.status, 'stale');
  assert.deepEqual(stale.differences, [{file: f.source, reason: 'changed'}]);
  assert.equal(stale.content, undefined);
  const historical = f.run(['read', f.projectNote, '--historical']).result;
  assert.equal(historical.historicalContent, content);
  assert.equal(historical.content, undefined);
  fs.unlinkSync(f.source);
  assert.deepEqual(f.run(['read', f.projectNote]).result.differences, [{file: f.source, reason: 'missing'}]);
});

test('legacy records are historical until updated with a declared basis and the same revision', t => {
  const f = fixture(t);
  fs.mkdirSync(path.dirname(f.projectNote), {recursive: true});
  fs.writeFileSync(f.projectNote, 'Исторический текст');
  const legacy = f.run(['read', f.projectNote, '--historical']).result;
  assert.equal(legacy.status, 'unverified');
  assert.equal(legacy.content, undefined);
  assert.equal(legacy.historicalContent, 'Исторический текст');
  const rejected = f.run(['write', f.projectNote], {expectedRevision: legacy.revision, content: f.note('bad')});
  assert.notEqual(rejected.code, 0);
  assert.match(rejected.stderr, /metadata.source_sha256/);
  const migrated = f.note().replace(/^  sources:.*\n/m, '  evidence: nonfile\n').replace('ПОВТОРЯЕТ ТРИ РАЗА', 'Решение владельца задачи');
  assert.equal(f.run(['write', f.projectNote], {expectedRevision: legacy.revision, content: migrated}).code, 0);
  const result = f.run(['read', f.projectNote]).result;
  assert.equal(result.status, 'nonfile');
  assert.equal(result.content, migrated);
});

test('missing file digests and mixed nonfile evidence are rejected on publication', t => {
  const f = fixture(t);
  const missing = f.run(['write', f.projectNote], {expectedRevision: null, content: f.note()});
  assert.match(missing.stderr, /metadata.source_sha256/);
  const mixed = f.note().replace(/^  sources:/m, '  evidence: nonfile\n  sources:');
  assert.match(f.run(['write', f.projectNote], {expectedRevision: null, content: mixed}).stderr, /несовместимо/);
  assert.equal(fs.existsSync(f.projectNote), false);
});

test('a change between snapshot and publication is rejected without replacing the note', t => {
  const f = fixture(t);
  const {sha256} = f.run(['source', f.source]).result;
  fs.appendFileSync(f.source, '// working tree change\n');
  const stale = f.run(['write', f.projectNote], {expectedRevision: null, content: f.note(sha256)});
  assert.equal(stale.code, 1);
  assert.match(stale.stderr, /changed/);
  assert.equal(fs.existsSync(f.projectNote), false);
  const refreshed = f.run(['source', f.source]).result;
  const first = f.run(['write', f.projectNote], {expectedRevision: null, content: f.note(refreshed.sha256)});
  assert.equal(first.code, 0, first.stderr);
  fs.unlinkSync(f.source);
  const edit = f.run(['write', f.projectNote], {expectedRevision: first.result.revision, content: f.note(refreshed.sha256).replace('ТРИ', 'ЧЕТЫРЕ')});
  assert.equal(edit.code, 1);
  assert.match(edit.stderr, /missing/);
  assert.equal(f.run(['read', f.projectNote]).result.revision, first.result.revision);
});

test('a foreign source warns at creation and update; moving the owner out of the index invalidates read', t => {
  const f = fixture(t);
  const other = path.join(f.workspace, 'other');
  fs.mkdirSync(path.join(other, '.git'), {recursive: true});
  const source = path.join(other, 'helper.js');
  fs.writeFileSync(source, 'const external = 1;\n');
  const {sha256} = f.run(['source', source]).result;
  const content = f.note(sha256, source);
  const created = f.run(['write', f.projectNote], {expectedRevision: null, content});
  assert.equal(created.code, 0, created.stderr);
  assert.match(created.result.warnings[0], /не относится к заявленному репозиторию/);
  const updated = f.run(['write', f.projectNote], {expectedRevision: created.result.revision, content});
  assert.equal(updated.code, 0, updated.stderr);
  assert.match(updated.result.warnings[0], /не относится к заявленному репозиторию/);
  const settings = {projects: [{root: f.workspace, match: 'billing', id: 'moved'}, {root: f.workspace, match: '{repo}', id: '{repo}'}]};
  fs.writeFileSync(path.join(f.plugin, 'settings.json'), JSON.stringify(settings));
  const remapped = f.run(['read', f.projectNote]).result;
  assert.equal(remapped.status, 'unverified');
  assert.match(remapped.reason, /projects\/moved/);
  assert.equal(remapped.content, undefined);
});

test('parallel creates both appear in a virtual index and concurrent same-note edits conflict', async t => {
  const f = fixture(t);
  const second = path.join(path.dirname(f.task), 'second.md');
  const index = path.join(path.dirname(f.task), 'MEMORY.md');
  const created = await Promise.all([
    f.writeAsync(f.task, {expectedRevision: null, content: taskText('Первая задача', 'исходная версия')}),
    f.writeAsync(second, {expectedRevision: null, content: taskText('Вторая задача', 'другая заметка')}),
  ]);
  for (const result of created) assert.equal(result.code, 0, result.stderr);
  assert.equal(fs.existsSync(index), false);
  const listed = f.run(['read', index]).result.content;
  assert.match(listed, /\[Первая задача\]\(demo\.md\)/);
  assert.match(listed, /\[Вторая задача\]\(second\.md\)/);

  const revision = f.run(['read', f.task]).result.revision;
  const writes = await Promise.all(['изменение A', 'изменение B'].map(body =>
    f.writeAsync(f.task, {expectedRevision: revision, content: taskText('Первая задача', body)})));
  const winner = writes.find(result => result.code === 0);
  const conflict = writes.find(result => result.code === 2);
  assert.ok(winner, JSON.stringify(writes));
  assert.equal(conflict?.result.status, 'conflict');
  assert.equal(conflict.result.currentRevision, winner.result.revision);
  assert.equal(f.run(['read', f.task]).result.revision, winner.result.revision);
  assert.notEqual(f.run(['write', index], {expectedRevision: null, content: '# Index'}).code, 0);
});

test('generated task index entries list current project IDs without duplicating manual links', t => {
  const f = fixture(t);
  const directory = path.dirname(f.task);
  const index = path.join(directory, 'MEMORY.md');
  const duplicate = path.join(f.workspace, 'billing-copy');
  const gateway = path.join(f.workspace, 'gateway');
  for (const repo of [duplicate, gateway]) fs.mkdirSync(path.join(repo, '.git'), {recursive: true});
  fs.writeFileSync(path.join(f.plugin, 'settings.json'), JSON.stringify({projects: [
    {root: f.workspace, match: 'billing-copy', id: 'billing'},
    {root: f.workspace, match: '{repo}', id: '{repo}'},
  ]}));
  const content = taskText('Проектная задача', 'Ход работы')
    .replace('metadata:', 'description: Проверить оплату\nmetadata:')
    .replace('repositories: []', 'repositories: ' + JSON.stringify([f.repository, duplicate, gateway]));
  for (const [file, body] of [
    [f.task, content],
    [path.join(directory, 'general.md'), taskText('Общая задача', 'Текст')],
    [path.join(directory, 'manual.md'), content],
  ]) {
    const written = f.run(['write', file], {expectedRevision: null, content: body});
    assert.equal(written.code, 0, written.stderr);
  }
  const manual = '# Задачи\n\n- [Ручная ссылка](manual.md)\n';
  fs.writeFileSync(index, manual);
  const read = () => {
    const listed = f.run(['read', index]);
    assert.equal(listed.code, 0, listed.stderr);
    return listed.result.content;
  };
  const before = read();
  assert.ok(before.startsWith(manual));
  assert.match(before, /\[Проектная задача\]\(demo\.md\) - Проверить оплату · Проекты: billing, gateway$/m);
  assert.match(before, /\[Общая задача\]\(general\.md\)$/m);
  assert.equal((before.match(/\(manual\.md\)/g) || []).length, 1);
  fs.renameSync(gateway, gateway + '-moved');
  assert.match(read(), /\[Проектная задача\]\(demo\.md\) - Проверить оплату · Проекты: billing · Не удалось определить проекты: 1$/m);
  assert.equal(fs.readFileSync(index, 'utf8'), manual);
});

test('a task remains writable and discoverable when no project rules are configured', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.plugin, 'settings.json'), JSON.stringify({projects: []}));
  const content = taskText('Задача без проектного ID', 'Ход работы')
    .replace('repositories: []', 'repositories: ' + JSON.stringify([f.repository]));
  const written = f.run(['write', f.task], {expectedRevision: null, content});
  assert.equal(written.code, 0, written.stderr);
  assert.equal(f.run(['read', f.task]).result.content, content);
  const index = f.run(['read', path.join(path.dirname(f.task), 'MEMORY.md')]);
  assert.match(index.result.content, /\[Задача без проектного ID\]\(demo\.md\) - Не удалось определить проекты: 1$/m);
  assert.equal(f.run(['audit']).result.counts.record, 1);
});

test('audit is read-only and reports ownership, evidence, and all invalid index links without note bodies', t => {
  const f = fixture(t);
  const absent = f.run(['audit']).result;
  assert.ok(absent.issues.some(issue => issue.code === 'directory'));
  assert.equal(fs.existsSync(f.memory), false);

  const digest = f.run(['source', f.source]).result.sha256;
  const created = f.run(['write', f.projectNote], {expectedRevision: null, content: f.note(digest)});
  assert.equal(created.code, 0, created.stderr);
  const legacy = path.join(path.dirname(f.projectNote), 'legacy.md');
  fs.writeFileSync(legacy, 'PRIVATE LEGACY TEXT');
  fs.mkdirSync(path.join(f.memory, 'shared'));
  const index = path.join(f.memory, 'shared/MEMORY.md');
  fs.writeFileSync(index, '# Shared\n[One](missing-one.md)\n[Two](missing-two.md)\n[Virtual](../projects/billing/MEMORY.md)\n');
  const invalid = path.join(f.memory, 'bad-location.md');
  fs.writeFileSync(invalid, 'PRIVATE CORRUPT DATA');
  const readOnlyTree = fs.readdirSync(f.memory, {recursive: true}).sort();
  const first = f.run(['audit']).result;
  assert.deepEqual(first.counts, {index: 1, record: 0, nonfile: 0, verified: 1, stale: 0, unverified: 1, invalid: 1});
  assert.equal(first.issues.filter(issue => issue.code === 'index').length, 2);
  assert.ok(first.issues.some(issue => issue.file === invalid));
  assert.ok(first.issues.some(issue => issue.file === legacy && issue.code === 'unverified'));
  assert.doesNotMatch(JSON.stringify(first), /PRIVATE|ПОВТОРЯЕТ ТРИ РАЗА/);
  assert.equal(fs.existsSync(f.projectIndex), false);

  fs.appendFileSync(f.source, '// changed\n');
  const stale = f.run(['audit']).result;
  assert.equal(stale.counts.stale, 1);
  assert.deepEqual(stale.issues.find(issue => issue.code === 'stale').details, [{file: f.source, reason: 'changed'}]);
  assert.deepEqual(fs.readdirSync(f.memory, {recursive: true}).sort(), readOnlyTree);
});
