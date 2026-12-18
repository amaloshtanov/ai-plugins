'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {copyPluginFixture} = require('./plugin-fixture.cjs');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-record-policy-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const memory = path.join(root, 'memory'), workspace = path.join(root, 'workspace');
  const flatRoot = path.join(root, 'works');
  fs.mkdirSync(memory); fs.mkdirSync(workspace); fs.mkdirSync(path.join(workspace, '.git'));
  const plugin = copyPluginFixture(root, {memoryRoot: memory, projects: [
    {root: workspace, match: '{stand}/apps/{group}/{repo}', id: '{stand}--{group}--{repo}'},
    {root: flatRoot, match: '{repo}', id: 'work--{repo}'},
  ]});
  const script = path.join(plugin, 'scripts/common/record-policy.cjs');
  function repo(name, layout = 'nested') {
    const directory = layout === 'flat' ? path.join(flatRoot, name) : path.join(workspace, 'stand/apps/group', name);
    fs.mkdirSync(path.join(directory, '.git'), {recursive: true}); return directory;
  }
  function note(scope, extra = '') { return `---\nname: Test\nmetadata:\n  scope: ${scope}\n${extra}---\nBody\n`; }
  function run(relative, text, isNew = true) {
    const filename = path.resolve(memory, relative);
    const result = spawnSync(process.execPath, ['-e', `const p=require(process.argv[1]);let raw='';process.stdin.on('data',c=>raw+=c);process.stdin.on('end',()=>{const v=JSON.parse(raw);try{const info=p.validate(v.filename,v.text,{isNew:v.isNew});process.stdout.write(JSON.stringify({ok:true,kind:info&&info.kind}));}catch(e){process.stdout.write(JSON.stringify({ok:false,error:e.message}));}});`, script], {
      encoding:'utf8', input:JSON.stringify({filename,text,isNew}), timeout:10000,
      env:{...process.env,AGENT_MEMORY_SETTINGS: path.join(plugin, 'settings.json'), MEMORY_ROOT:memory},
    });
    assert.ifError(result.error); assert.equal(result.status,0,result.stderr);
    return JSON.parse(result.stdout);
  }
  return {root,memory,workspace,repo,note,run};
}
function allowed(result) { assert.equal(result.ok,true,result.error); }
function denied(result, pattern) { assert.equal(result.ok,false); if(pattern) assert.match(result.error,pattern); }

test('shared scope works and another scope is rejected for the same path', t=>{
  const f=fixture(t); allowed(f.run('shared/user.md',f.note('shared')));
  denied(f.run('shared/user.md',f.note('project')),/scope должен быть shared/);
});
test('project path follows knowledge owner B even with another project present',t=>{
  const f=fixture(t), a=f.repo('a'), b=f.repo('b');
  allowed(f.run('projects/stand--group--b/fact.md',f.note('project',`  repository: ${b}\n  evidence: nonfile\n`)));
  denied(f.run('projects/stand--group--a/fact.md',f.note('project',`  repository: ${b}\n`)),/stand--group--b/);
  allowed(f.run('projects/stand--group--a/fact.md',f.note('project',`  repository: ${a}\n  evidence: nonfile\n`)));
});
test('a configured root is not a project even with a Git marker',t=>{
  const f=fixture(t);denied(f.run('projects/root/fact.md',f.note('project',`  repository: ${f.workspace}\n`)),/правила projects/);
});
test('project repository must exist and point at the actual repository root',t=>{
  const f=fixture(t), a=f.repo('a');fs.mkdirSync(path.join(a,'src'));
  denied(f.run('projects/stand--group--a/fact.md',f.note('project',`  repository: ${a}/src\n`)),/не подтверждён/);
  denied(f.run('projects/stand--group--a/fact.md',f.note('project','  repository: relative\n')),/абсолютным/);
  denied(f.run('projects/stand--group--a/fact.md',f.note('project',`  repository: ${f.workspace}/stand/apps/group/missing\n`)),/не подтверждён/);
});
test('tasks support an explicit empty list or repositories from different roots',t=>{
  const f=fixture(t), a=f.repo('a'), b=f.repo('b', 'flat');
  allowed(f.run('tasks/task.md',f.note('task','  repositories: []\n')));
  allowed(f.run('tasks/task.md',f.note('task',`  repositories:\n    - ${a}\n    - ${b}\n`)));
  denied(f.run('tasks/task.md',f.note('task')),/repositories/);
});
test('task repositories require an absolute Git root independently of project rules', t => {
  const f = fixture(t);
  const repo = path.join(f.root, 'outside-project-rules');
  const worktree = path.join(f.root, 'worktree');
  const child = path.join(repo, 'src');
  fs.mkdirSync(path.join(repo, '.git'), {recursive: true});
  fs.mkdirSync(child);
  fs.mkdirSync(worktree);
  fs.writeFileSync(path.join(worktree, '.git'), 'gitdir: ../outside-project-rules/.git\n');
  const task = (...repositories) => f.run('tasks/task.md',
    f.note('task', '  repositories: ' + JSON.stringify(repositories) + '\n'));

  allowed(task(repo, worktree));
  denied(task(child), /корень Git-репозитория/);
  denied(task(path.join(f.root, 'missing')), /корень Git-репозитория/);
  denied(task('relative'), /абсолютные пути/);
  denied(f.run('projects/outside/fact.md',
    f.note('project', '  repository: ' + JSON.stringify(repo) + '\n  evidence: nonfile\n')), /правила projects/);
});
test('harness applicability follows common and client directories',t=>{
  const f=fixture(t);
  allowed(f.run('harness/common/fact.md',f.note('harness','  applies_to: [claude, kimi, codex]\n')));
  allowed(f.run('harness/codex/fact.md',f.note('harness','  applies_to: [codex]\n')));
  allowed(f.run('harness/claude/fact.md',f.note('harness','  applies_to: [kimi]\n  paths:\n    - /root/.claude-profiles/kimi/settings.json\n')));
  denied(f.run('harness/common/fact.md',f.note('harness','  applies_to: [kimi]\n')),/двум профилям/);
  denied(f.run('harness/codex/fact.md',f.note('harness','  applies_to: [claude]\n')),/applies_to/);
  denied(f.run('harness/claude/fact.md',f.note('harness','  applies_to: [codex]\n')),/только к claude/);
});
test('new Claude harness record retains paths requirement; existing record can be amended',t=>{
  const f=fixture(t),text=f.note('harness','  applies_to: [claude]\n');
  denied(f.run('harness/claude/fact.md',text),/paths/);
  allowed(f.run('harness/claude/fact.md',text,false));
});
test('missing metadata and invalid YAML produce an actionable template',t=>{
  const f=fixture(t);
  denied(f.run('shared/fact.md','Body without metadata'),/metadata:\n  scope: shared/);
  denied(f.run('shared/fact.md','---\nmetadata: [\n---\nBody'),/Некорректный YAML/);
  denied(f.run('shared/fact.md','---\nmetadata:\n  scope: shared\n  scope: task\n---\nBody'),/Некорректный YAML/);
  denied(f.run('shared/fact.md','---\nmetadata: !unknown {}\n---\nBody'),/Некорректный YAML/);
});
test('record policy rejects text without metadata even when no paths requirement is requested',t=>{
  const f=fixture(t);denied(f.run('shared/fact.md','Historical record',false),/metadata/);
});
test('indexes require no record metadata and resolve existing links',t=>{
  const f=fixture(t);fs.mkdirSync(path.join(f.memory,'shared'));fs.writeFileSync(path.join(f.memory,'shared/fact.md'),'old record');
  allowed(f.run('shared/MEMORY.md','# Shared\n- [Fact](fact.md)'));
  denied(f.run('shared/MEMORY.md','# Shared\n- [Missing](missing.md)'),/отсутствующий/);
  denied(f.run('shared/MEMORY.md','# Shared\n- [Outside](../../outside.md)'),/выходит/);
});
test('root protocol does not use record metadata; unknown layouts are rejected',t=>{
  const f=fixture(t);allowed(f.run('README.md','# Protocol'));allowed(f.run('memory-rules.md','# Mandatory memory rules'));
  denied(f.run('random/fact.md',f.note('shared')),/Недопустимое/);
  denied(f.run('shared/deep/fact.md',f.note('shared')),/Недопустимое/);
});
test('symlink escape from the memory root is rejected',t=>{
  const f=fixture(t);fs.mkdirSync(path.join(f.memory,'shared'));fs.symlinkSync(f.root,path.join(f.memory,'shared/escape'));
  denied(f.run('shared/escape/fact.md',f.note('shared')),/symlink/);
});
test('files outside memory do not use memory validation',t=>{
  const f=fixture(t);allowed(f.run('../ordinary-file.md','No metadata'));
});
