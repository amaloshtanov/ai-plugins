'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { copyPluginFixture } = require('./plugin-fixture.cjs');

function fixture(t, diagnostics = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-project-index-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  const flatRoot = path.join(root, 'works');
  const memory = path.join(root, 'memory');
  const cache = path.join(root, 'cache');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(memory, { recursive: true });
  const nested = {root: workspace, match: '{stand}/apps/{group}/{repo}', id: '{stand}--{group}--{repo}'};
  const flat = {root: flatRoot, match: '{repo}', id: 'work--{repo}'};
  const plugin = copyPluginFixture(root, {memoryRoot: memory, projects: [nested, flat], diagnostics});
  const script = path.join(plugin, 'scripts/common/project-index.cjs');
  function configure(projects) {
    fs.writeFileSync(path.join(plugin, 'settings.json'), JSON.stringify({memoryRoot: memory, projects, diagnostics}));
  }
  function project(name, { stand = 'stand', group = 'group', layout = 'nested', id, index = true, gitFile = false } = {}) {
    const repo = layout === 'flat' ? path.join(flatRoot, name) : path.join(workspace, stand, 'apps', group, name);
    const projectId = id ?? (layout === 'flat' ? `work--${name}` : `${stand}--${group}--${name}`);
    const directory = path.join(memory, 'projects', projectId);
    const indexPath = path.join(directory, 'MEMORY.md');
    const marker = `INDEX_${projectId}`;
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    if (gitFile) fs.writeFileSync(path.join(repo, '.git'), 'gitdir: /unused/worktree\n');
    else fs.mkdirSync(path.join(repo, '.git'));
    fs.writeFileSync(path.join(repo, 'src', 'file.txt'), 'code\n');
    if (index) {
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(indexPath, 'LEGACY_FACT_IN_INDEX\nSee [details](details.md)\n');
      fs.writeFileSync(path.join(directory, 'details.md'), `---\nname: ${marker}\n---\nSECRET_DETAILS_${name}\n`);
    }
    return { repo, directory, indexPath, marker, file: path.join(repo, 'src', 'file.txt') };
  }
  function run(event = {}, profile = 'claude', cwd = workspace) {
    const input = typeof event === 'string' ? event : JSON.stringify({
      hook_event_name: 'PreToolUse', session_id: 'session-1', agent_id: 'parent',
      cwd: workspace, tool_name: 'Read', tool_input: {}, ...event,
    });
    const result = spawnSync(process.execPath, [script, profile], {
      cwd, input, encoding: 'utf8', timeout: 10000,
      env: { ...process.env, AGENT_MEMORY_SETTINGS: path.join(plugin, 'settings.json'), MEMORY_ROOT: memory, MEMORY_CACHE_DIR: cache },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const output = result.stdout.trim();
    const json = output ? JSON.parse(output) : {};
    return { text: JSON.stringify(json), json, stderr: result.stderr, output };
  }
  function read(p, extra = {}, profile) {
    return run({ tool_input: { file_path: p.file }, ...extra }, profile);
  }
  return { root, workspace, memory, cache, nested, flat, configure, project, run, read };
}

function contains(result, marker) { assert.ok(result.text.includes(marker), `Expected ${marker} in ${result.text.slice(0, 1000)}`); }
function excludes(result, marker) { assert.ok(!result.text.includes(marker), `Unexpected ${marker} in output`); }
function empty(result) { assert.ok(!result.output || result.output === '{}', `Expected no context, got ${result.output.slice(0, 1000)}`); }

test('loads only the touched project index without registry or detailed records', t => {
  const f = fixture(t), a = f.project('a'), b = f.project('b');
  const result = f.read(a);
  assert.equal(result.json.systemMessage, undefined);
  contains(result, a.marker);
  excludes(result, b.marker);
  excludes(result, 'SECRET_DETAILS_');
  excludes(result, 'LEGACY_FACT_IN_INDEX');
  assert.equal(fs.existsSync(path.join(f.memory, 'projects', 'registry.json')), false);
});

test('verbose project diagnostics expose root, match, ID, index and cache status without index content', t => {
  const f = fixture(t, {verbose: true}), p = f.project('billing', {layout: 'flat'});
  const first = f.read(p);
  const trace = first.json.systemMessage;
  for (const value of [p.file, p.repo, 'root=' + f.flat.root, 'match={repo}', 'id=work--billing', 'Выдан индекс: ' + p.indexPath]) {
    assert.ok(trace.includes(value), value);
  }
  assert.ok(!trace.includes(p.marker));
  contains(first, p.marker);

  const cached = f.read(p);
  assert.match(cached.json.systemMessage, /доставка пропущена по кешу/);
  assert.equal(cached.json.hookSpecificOutput, undefined);
});

test('verbose file diagnostics show the requested memory path without reading it', t => {
  const f = fixture(t, {verbose: true}), p = f.project('billing');
  const file = path.join(p.directory, 'details.md');
  const result = f.run({tool_input: {file_path: file}});
  assert.ok(result.json.systemMessage.includes('Запрошено обращение к памяти через Read: ' + file));
  assert.equal(result.json.hookSpecificOutput, undefined);
  excludes(result, 'SECRET_DETAILS_');
});

for (const [tool_name, field] of [['Read', 'file_path'], ['Edit', 'file_path'], ['Write', 'file_path'], ['Grep', 'path'], ['Glob', 'path']]) {
  test(`${tool_name} resolves its explicit path, including a new file`, t => {
    const f = fixture(t), p = f.project('a');
    const target = tool_name === 'Write' ? path.join(p.repo, 'new', 'file.txt') : p.file;
    contains(f.run({ tool_name, tool_input: { [field]: target } }), p.marker);
  });
}

test('relative file paths use event cwd and .git worktree marker is sufficient', t => {
  const f = fixture(t), p = f.project('worktree', { gitFile: true });
  contains(f.run({ cwd: p.repo, tool_input: { file_path: 'src/file.txt' } }), p.marker);
});

test('stand and group are part of project identity', t => {
  const f = fixture(t), a = f.project('same'), b = f.project('same', { stand: 'other', group: 'other-group' });
  const result = f.read(b);
  contains(result, b.marker);
  excludes(result, a.marker);
});

test('A -> B -> A delivers each index once in the same session', t => {
  const f = fixture(t), a = f.project('billing'), b = f.project('billing', {layout: 'flat'});
  const first = f.read(a);
  contains(first, a.marker);
  excludes(first, b.marker);
  const second = f.read(b, {cwd: a.repo});
  contains(second, b.marker);
  excludes(second, a.marker);
  empty(f.read(a));
});

test('the first fully matching rule determines the project ID', t => {
  const f = fixture(t), p = f.project('billing', {id: 'specific--billing'});
  const mismatched = {...f.nested, match: 'elsewhere/{repo}', id: 'wrong--{repo}'};
  const specific = {root: path.dirname(p.repo), match: '{repo}', id: 'specific--{repo}'};
  f.configure([mismatched, specific, f.nested]);
  contains(f.read(p), p.marker);
});

test('each standalone star matches exactly one independent directory in a vendor path', t => {
  const f = fixture(t);
  const rule = {root: f.workspace, match: '{stand}/apps/*/*/vendor/{vendor}/{package}', id: '{stand}--{vendor}--{package}'};
  f.configure([f.nested, rule]);
  const id = 'development--atlas--logger';
  for (const [group, app] of [['payment', 'gateway'], ['users', 'auth']]) {
    const options = {stand: 'development', group};
    f.project(app, options);
    const pkg = f.project(`${app}/vendor/atlas/logger`, {...options, id});
    contains(f.read(pkg, {session_id: null}), pkg.marker);
  }
  for (const name of ['vendor/atlas/logger', 'extra/app/vendor/atlas/logger', 'app/lib/atlas/logger']) {
    const pkg = f.project(name, {stand: 'development', group: 'other', id});
    empty(f.read(pkg, {session_id: null}));
  }
});

test('stars inside a segment and double stars keep their literal meaning', t => {
  const f = fixture(t), p = f.project('billing');
  for (const segment of ['g*', '**']) {
    f.configure([{...f.nested, match: `{stand}/apps/${segment}/{repo}`, id: '{stand}--{repo}'}]);
    empty(f.read(p, {session_id: null}));
  }
});

test('relative targets fall back to the hook process cwd', t => {
  const f = fixture(t), p = f.project('billing', {layout: 'flat'});
  contains(f.run({cwd: undefined, tool_input: {file_path: 'src/file.txt'}}, 'claude', p.repo), p.marker);
});

test('a configured ID must name a single folder', t => {
  const f = fixture(t), p = f.project('billing', {layout: 'flat'});
  f.configure([{...f.flat, id: 'work/{repo}'}]);
  assert.match(f.read(p).json.systemMessage, /имя одной папки проекта/);
});

test('navigation changes invalidate the cached hash even with identical file size and mtime', t => {
  const f = fixture(t), p = f.project('a');
  contains(f.read(p), p.marker);
  const file = path.join(p.directory, 'details.md');
  const old = fs.statSync(file);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(p.marker, 'CHANG_' + p.marker.slice(6)));
  fs.utimesSync(file, old.atime, old.mtime);
  contains(f.read(p), 'CHANG_');
  empty(f.read(p));
});

test('cache separates sessions, agents and profiles', t => {
  const f = fixture(t), p = f.project('a');
  contains(f.read(p), p.marker);
  contains(f.read(p, { session_id: 'session-2' }), p.marker);
  contains(f.read(p, { agent_id: 'child' }), p.marker);
  contains(f.read(p, {}, 'kimi'), p.marker);
  contains(f.read(p, {}, 'codex'), p.marker);
  empty(f.read(p));
  empty(f.read(p, { session_id: 'session-2' }));
  empty(f.read(p, { agent_id: 'child' }));
  empty(f.read(p, {}, 'kimi'));
  empty(f.read(p, {}, 'codex'));
});

for (const source of ['startup', 'resume', 'compact', 'clear', 'fork']) {
  test(`SessionStart ${source} resets only its own session/agent cache without loading context`, t => {
    const f = fixture(t), p = f.project('a');
    contains(f.read(p), p.marker);
    contains(f.read(p, { agent_id: 'child' }), p.marker);
    contains(f.read(p, { session_id: 'other' }), p.marker);
    contains(f.read(p, {}, 'kimi'), p.marker);
    empty(f.run({ hook_event_name: 'SessionStart', source, cwd: p.repo }));
    contains(f.read(p), p.marker);
    empty(f.read(p, { agent_id: 'child' }));
    empty(f.read(p, { session_id: 'other' }));
    empty(f.read(p, {}, 'kimi'));
  });
}

test('compact followed by a new agent does not inherit parent cache', t => {
  const f = fixture(t), p = f.project('a');
  contains(f.read(p), p.marker);
  empty(f.run({ hook_event_name: 'SessionStart', source: 'compact', agent_id: 'new-agent' }));
  contains(f.read(p, { agent_id: 'new-agent' }), p.marker);
  empty(f.read(p));
});

test('missing session identity bypasses cache', t => {
  const f = fixture(t), p = f.project('a');
  contains(f.read(p, { session_id: undefined }), p.marker);
  contains(f.read(p, { session_id: undefined }), p.marker);
});

test('thread_id supplies session identity for Codex', t => {
  const f = fixture(t), p = f.project('a');
  const event = { session_id: undefined, thread_id: 'thread-1' };
  contains(f.read(p, event, 'codex'), p.marker);
  empty(f.read(p, event, 'codex'));
  contains(f.read(p, { ...event, thread_id: 'thread-2' }, 'codex'), p.marker);
});

test('missing index is reported once, creates no project memory, and later index creation is delivered', t => {
  const f = fixture(t), p = f.project('a', { index: false });
  const result = f.read(p);
  assert.ok(result.output || result.stderr, 'Missing index must produce a diagnostic');
  assert.equal(fs.existsSync(p.directory), false);
  const again = f.read(p);
  empty(again);
  assert.equal(again.stderr, '');
  fs.mkdirSync(p.directory, { recursive: true });
  fs.writeFileSync(path.join(p.directory, 'details.md'), `---\nname: ${p.marker}\n---\n`);
  contains(f.read(p), p.marker);
});

for (const tool_name of ['mcp__filesystem__read_file', 'mcp__zoekt__search', 'mcp__codex__exec_command']) {
  test(`${tool_name} is ignored even with local path arguments`, t => {
    const f = fixture(t), p = f.project('a');
    empty(f.run({ cwd: p.repo, tool_name, tool_input: { path: p.file, file_path: p.file, command: `cat ${p.file}` } }));
    contains(f.read(p), p.marker);
  });
}

for (const [label, command] of [
  ['cat absolute', p => `cat '${p.file}'`],
  ['sed absolute', p => `sed -n '1,20p' '${p.file}'`],
  ['rg absolute', p => `rg -n needle '${p.repo}'`],
  ['git -C', p => `git -C '${p.repo}' status --short`],
  ['cd and relative cat', p => `cd '${p.repo}' && cat src/file.txt`],
  ['bash wrapper', p => `/bin/bash -lc "cat '${p.file}'"`],
]) {
  test(`Bash resolves ${label} without running shell commands`, t => {
    const f = fixture(t), p = f.project('repo with spaces');
    const sentinel = path.join(f.root, 'MUST_NOT_EXIST');
    contains(f.run({ tool_name: 'Bash', tool_input: { command: `${command(p)}; touch '${sentinel}'` } }), p.marker);
    assert.equal(fs.existsSync(sentinel), false);
  });
}

test('exec_command cmd and workdir resolve relative paths', t => {
  const f = fixture(t), p = f.project('a');
  contains(f.run({ tool_name: 'exec_command', tool_input: { cmd: "rg 'needle' src", workdir: p.repo } }, 'codex'), p.marker);
});

test('Bash command and cwd resolve relative paths', t => {
  const f = fixture(t), p = f.project('a');
  contains(f.run({ tool_name: 'Bash', tool_input: { command: 'cat src/file.txt', cwd: p.repo } }), p.marker);
});

test('explicit project B path takes precedence over project A cwd', t => {
  const f = fixture(t), a = f.project('a'), b = f.project('b');
  const result = f.read(b, { cwd: a.repo });
  contains(result, b.marker);
  excludes(result, a.marker);
});

test('reading memory itself does not trigger the code project index', t => {
  const f = fixture(t), p = f.project('a');
  empty(f.run({ cwd: p.repo, tool_input: { file_path: p.indexPath } }));
  contains(f.read(p), p.marker);
});

test('git directory symlink outside workspace cannot establish project identity', t => {
  const f = fixture(t), p = f.project('a');
  fs.rmdirSync(path.join(p.repo, '.git'));
  const external = path.join(f.root, 'external-git');
  fs.mkdirSync(external);
  fs.symlinkSync(external, path.join(p.repo, '.git'));
  excludes(f.read(p), p.marker);
});

test('project index symlink outside memory root cannot disclose content', t => {
  const f = fixture(t), p = f.project('a');
  const external = path.join(f.root, 'private.md');
  fs.writeFileSync(external, 'EXTERNAL_SECRET_INDEX');
  fs.unlinkSync(p.indexPath);
  fs.symlinkSync(external, p.indexPath);
  excludes(f.read(p), 'EXTERNAL_SECRET_INDEX');
});

test('large index is either fully delivered or explicitly shortened and retried', t => {
  const f = fixture(t), p = f.project('a');
  for (let i = 0; i < 160; i++) {
    fs.writeFileSync(path.join(p.directory, `long-${i}.md`), `---\nname: ${'Large index entry '.repeat(5)}END_OF_LARGE_INDEX_${i}\n---\n`);
  }
  const first = f.read(p);
  contains(first, p.marker);
  if (first.text.includes('END_OF_LARGE_INDEX_99')) {
    empty(f.read(p));
  } else {
    assert.match(first.text, /truncat|shorten|сокращ|обрез|limit|лимит/i, 'Partial delivery must be explicitly marked');
    contains(f.read(p), p.marker);
  }
});

test('a bulk patch stays within the complete delivery budget even with long paths and emoji', t => {
  const f = fixture(t);
  const projects = Array.from({length: 36}, (_, i) => f.project('many-' + i + '-xx'.repeat(12)));
  const first = projects[0];
  fs.writeFileSync(path.join(first.directory, 'more.md'), '---\nname: ' + '😀'.repeat(4800) + '\n---\n');
  const input = projects.map(item => '*** Update File: ' + item.file).join('\n');
  const output = f.run({tool_name: 'apply_patch', tool_input: input}).json.hookSpecificOutput.additionalContext;
  assert.ok(output.length <= 8000, String(output.length));
  assert.ok(output.isWellFormed());
  assert.doesNotMatch(output, /😀/);
  assert.match(output, /Индекс сокращён/);
  assert.ok(output.includes(first.indexPath));
  assert.match(output, /Пропущено проектных индексов/);
});

test('index read error remains fail-open and reports a diagnostic', t => {
  const f = fixture(t), p = f.project('a');
  fs.unlinkSync(p.indexPath);
  fs.mkdirSync(p.indexPath);
  const result = f.read(p);
  assert.ok(result.output || result.stderr, 'Index read error must be diagnosed');
  excludes(result, p.marker);
});

test('a bulk request publishes and caches the readable index when another index is unavailable', t => {
  const f = fixture(t), a = f.project('a'), b = f.project('b');
  fs.unlinkSync(b.indexPath);
  fs.mkdirSync(b.indexPath);
  const result = f.run({
    tool_name: 'apply_patch',
    tool_input: `*** Begin Patch\n*** Update File: ${a.file}\n*** Update File: ${b.file}\n*** End Patch`,
  });
  const context = result.json.hookSpecificOutput.additionalContext;
  assert.ok(context.includes(a.marker));
  assert.match(context, /не прочитан/);
  assert.ok(context.includes(b.indexPath));
  assert.ok(!context.includes(b.marker));
  empty(f.read(a));

  fs.rmdirSync(b.indexPath);
  fs.writeFileSync(b.indexPath, '# Index\n');
  contains(f.read(b), b.marker);
  empty(f.read(b));
});

test('invalid JSON is ignored without blocking the tool', t => {
  const f = fixture(t);
  empty(f.run('{not-json'));
});

for (const command of ["sed -n '1,20p' src/file.txt", "rg -n 'needle' src"]) {
  test(`Bash resolves relative operands: ${command}`, t => {
    const f = fixture(t), p = f.project('a');
    contains(f.run({ cwd: p.repo, tool_name: 'Bash', tool_input: { command } }), p.marker);
  });
}

test('reading memory through shell does not trigger the code project index', t => {
  const f = fixture(t), p = f.project('a');
  empty(f.run({ cwd: p.repo, tool_name: 'Bash', tool_input: { command: `cat '${p.indexPath}'` } }));
  contains(f.read(p), p.marker);
});


test('apply_patch delivers both source and destination indexes', t => {
  const f = fixture(t), a = f.project('a'), b = f.project('b');
  const patch = `*** Begin Patch\n*** Update File: ${a.file}\n*** Move to: ${b.file}\n@@\n-old\n+new\n*** End Patch`;
  const result = f.run({ tool_name: 'apply_patch', tool_input: patch });
  contains(result, a.marker); contains(result, b.marker);
});

test('subagent without own identity bypasses cache', t => {
  const f = fixture(t), a = f.project('a');
  const event = { agent_id: undefined, agent_type: 'Explore' };
  contains(f.read(a, event), a.marker);
  contains(f.read(a, event), a.marker);
});

test('a configured root and an uncloned application have no project memory', t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.workspace, '.git'));
  const directory = path.join(f.memory, 'projects/workspace-root');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'MEMORY.md'), 'WORKSPACE_INDEX');
  const target = path.join(f.workspace, 'stand/apps/group/uncloned/file.txt');
  empty(f.run({ tool_input: { file_path: target } }));
  empty(f.run({ tool_input: { file_path: path.join(f.workspace, 'Makefile') } }));
});

test('an unmatched nested repository does not inherit the parent repository index', t => {
  const f = fixture(t), p = f.project('billing', {layout: 'flat'});
  const nested = path.join(p.repo, 'tools', 'separate');
  fs.mkdirSync(path.join(nested, '.git'), {recursive: true});
  empty(f.run({cwd: p.repo, tool_input: {file_path: path.join(nested, 'file.txt')}}));
  contains(f.read(p), p.marker);
});

test('dynamic shell expressions are not evaluated', t => {
  const f = fixture(t), a = f.project('a');
  empty(f.run({ tool_name: 'Bash', tool_input: { command: `cat $PROJECT/${path.basename(a.file)}` } }));
});


for (const build of [
  b => `rg --files "${b.repo}"`,
  b => `grep -f "${b.file}" "${b.file}"`,
  b => `head -n 1 "${b.file}"`,
  b => `tail --lines 1 "${b.file}"`,
  b => `find "${b.repo}" -type f`,
  b => `sed -f "${b.file}" "${b.file}"`,
  b => `rg --regexp needle "${b.repo}"`,
  b => `grep -e needle "${b.file}"`,
]) {
  test(`shell file operands exclude option values: ${build({repo: 'B', file: 'B/file'})}`, t => {
    const f = fixture(t), a = f.project('a'), b = f.project('b');
    const result = f.run({cwd: a.repo, tool_name: 'Bash', tool_input: {command: build(b)}});
    contains(result, b.marker); excludes(result, a.marker);
  });
}


for (const flag of ['-H', '-L', '-P']) {
  test(`find ${flag} B resolves starting path after symlink option`, t => {
    const f = fixture(t), a = f.project('a'), b = f.project('b');
    const result = f.run({cwd: a.repo, tool_name: 'Bash', tool_input: {command: `find ${flag} "${b.repo}" -type f`}});
    contains(result, b.marker); excludes(result, a.marker);
  });
}
