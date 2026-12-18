'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn, spawnSync} = require('node:child_process');
const {copyPluginFixture} = require('./plugin-fixture.cjs');
function fixture(t, options = {}) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-session-index-'));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));
  const root = path.join(temporary, 'memory');
  fs.mkdirSync(path.join(root, 'shared'), {recursive: true});
  fs.writeFileSync(path.join(root, 'MEMORY.md'), 'ROOT_OVERVIEW_MARKER\n');
  const plugin = copyPluginFixture(temporary, {memoryRoot: root, ...options});
  const settingsFile = path.join(plugin, 'settings.json');
  const rules = path.join(plugin, 'rules/memory-rules.md');
  fs.writeFileSync(rules, '# RULES_BEGIN\nRequired instructions\nRULES_END\n');
  fs.writeFileSync(path.join(root, 'memory-rules.md'), '# STORAGE_RULES_NOT_AUTOLOADED\n');
  const index = path.join(root, 'shared/MEMORY.md');
  fs.writeFileSync(index, 'SHARED_INDEX_MARKER\n- [Topic](topic.md)\n');
  fs.writeFileSync(path.join(root, 'shared/topic.md'), 'TOPIC_BODY_NOT_AUTOLOADED\n');
  function runHook(script, args, event, withRootOverride = true) {
    const env = {...process.env, AGENT_MEMORY_SETTINGS: settingsFile};
    if (withRootOverride) env.MEMORY_ROOT = root;
    else delete env.MEMORY_ROOT;
    const result = spawnSync(process.execPath, [path.join(plugin, 'scripts/common', script), ...args], {
      input: JSON.stringify({cwd: temporary, ...event}),
      encoding: 'utf8', env, timeout: 10000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout ? JSON.parse(result.stdout) : null;
  }
  function run(source, agent = 'claude', part = null, withRootOverride = true) {
    const args = part === null ? [agent] : [agent, String(part)];
    const event = {hook_event_name: 'SessionStart', source};
    return runHook('session-start.cjs', args, event, withRootOverride);
  }
  const writingFile = mode => path.join(plugin, 'rules', 'writing', mode + '.md');
  return {root, plugin, index, rules, run, runHook, settingsFile, writingFile};
}
for (const agent of ['claude', 'codex']) {
  for (const source of ['startup', 'resume', 'clear', 'compact', 'fork']) {
    test(`${agent}/${source}: mandatory rules and both indexes load without topic files or registry`, t => {
      const {root, index, run, writingFile} = fixture(t);
      const output = run(source, agent);
      assert.equal(output.systemMessage, undefined);
      const context = output.hookSpecificOutput.additionalContext;
      assert.ok(context.startsWith('## Правило записи в память\n' + fs.readFileSync(writingFile('autonomous'), 'utf8').trim()));
      assert.ok(context.includes('RULES_BEGIN'));
      assert.ok(context.includes('RULES_END'));
      assert.ok(context.includes('ROOT_OVERVIEW_MARKER'));
      assert.ok(context.includes('SHARED_INDEX_MARKER'));
      assert.ok(!context.includes('STORAGE_RULES_NOT_AUTOLOADED'));
      assert.ok(context.includes(`## ${index}`));
      assert.ok(context.includes(`Относительные ссылки этого блока разрешать от ${path.dirname(index)}`));
      assert.ok(!context.includes('TOPIC_BODY_NOT_AUTOLOADED'));
      assert.ok(!context.includes('registry.json'));
      assert.ok(!context.includes('current-agreements.md'));
      assert.deepEqual(fs.readdirSync(root).sort(), ['MEMORY.md', 'harness', 'memory-rules.md', 'projects', 'shared', 'tasks']);
      assert.deepEqual(fs.readdirSync(path.join(root, 'shared')).sort(), ['MEMORY.md', 'topic.md']);
    });
  }
  test(`${agent}: resume and compact deliver the updated shared index`, t => {
    const {index, run} = fixture(t);
    assert.ok(run('startup', agent).hookSpecificOutput.additionalContext.includes('SHARED_INDEX_MARKER'));
    for (const source of ['resume', 'compact']) {
      const marker = `UPDATED_SHARED_${source}`;
      fs.writeFileSync(index, marker);
      const output = run(source, agent);
      assert.equal(output.systemMessage, undefined);
      assert.ok(output.hookSpecificOutput.additionalContext.includes(marker));
      assert.ok(!output.hookSpecificOutput.additionalContext.includes('SHARED_INDEX_MARKER'));
    }
  });
}
for (const [description, contents, reason] of [
  ['malformed JSON', '{', /Некорректный JSON/],
  ['a JSON array', '[]', /должны быть JSON-объектом/],
]) {
  test(`${description} reports unavailable memory in the first startup part`, t => {
    const {root, run, settingsFile} = fixture(t);
    fs.writeFileSync(settingsFile, contents);
    for (const [agent, withRootOverride] of [['claude', false], ['codex', true]]) {
      const {systemMessage, hookSpecificOutput} = run('startup', agent, 1, withRootOverride);
      assert.match(systemMessage, /^Общая память Agent memory недоступна\./);
      assert.match(systemMessage, reason);
      assert.ok(systemMessage.includes(settingsFile));
      assert.deepEqual(hookSpecificOutput, {hookEventName: 'SessionStart', additionalContext: systemMessage});
      assert.equal(run('startup', agent, 2, withRootOverride), null);
    }
    fs.writeFileSync(settingsFile, JSON.stringify({memoryRoot: root}));
    const recovered = run('resume', 'claude', 1, false);
    assert.equal(recovered.systemMessage, undefined);
    assert.match(recovered.hookSpecificOutput.additionalContext, /RULES_END/);
  });
}

test('a configuration error during a tool call is reported without a write denial', t => {
  const {root, runHook, settingsFile} = fixture(t);
  fs.writeFileSync(settingsFile, '{');
  const event = {
    hook_event_name: 'PreToolUse',
    tool_name: 'Write',
    tool_input: {file_path: path.join(root, 'shared/new.md'), content: 'Test'},
  };
  const {systemMessage, hookSpecificOutput} = runHook('project-index.cjs', ['claude'], event, false);
  assert.match(systemMessage, /^Общая память Agent memory недоступна\./);
  assert.ok(systemMessage.includes(settingsFile));
  assert.deepEqual(hookSpecificOutput, {hookEventName: 'PreToolUse', additionalContext: systemMessage});
  assert.equal(runHook('write-guard.cjs', [], event, false), null);
});

test('a missing index is restored before delivery and an existing edited index is preserved', t => {
  const {root, plugin, index, run} = fixture(t);
  fs.unlinkSync(path.join(path.dirname(index), 'topic.md'));
  fs.unlinkSync(index);
  const projectNote = path.join(root, 'projects', 'billing', 'note.md');
  fs.mkdirSync(path.dirname(projectNote), {recursive: true});
  fs.writeFileSync(projectNote, 'Existing project note');
  const rootIndex = path.join(root, 'MEMORY.md');
  const before = fs.statSync(rootIndex);
  const output = run('resume', 'codex');
  const template = fs.readFileSync(path.join(plugin, 'templates/memory/shared/MEMORY.md'), 'utf8');
  assert.equal(output.systemMessage, undefined);
  assert.ok(output.hookSpecificOutput.additionalContext.includes(template.trim()));
  assert.equal(fs.readFileSync(index, 'utf8'), template);
  assert.equal(fs.readFileSync(projectNote, 'utf8'), 'Existing project note');
  assert.equal(fs.readFileSync(rootIndex, 'utf8'), 'ROOT_OVERVIEW_MARKER\n');
  assert.equal(fs.statSync(rootIndex).ino, before.ino);
  assert.equal(fs.statSync(rootIndex).mtimeMs, before.mtimeMs);
  fs.writeFileSync(index, '# Ручная правка\n');
  assert.ok(run('startup').hookSpecificOutput.additionalContext.includes('# Ручная правка'));
  assert.equal(fs.readFileSync(index, 'utf8'), '# Ручная правка\n');
});

test('parallel Claude and Codex startup prepare a missing memory root from the full template', async t => {
  const {root, plugin} = fixture(t);
  fs.rmSync(root, {recursive: true});
  const script = path.join(plugin, 'scripts/common/session-start.cjs');
  const event = JSON.stringify({hook_event_name: 'SessionStart', source: 'startup'});
  const targets = [['claude', '1'], ['claude', '2'], ['codex', '1'], ['codex', '2']];
  await Promise.all(targets.map(args => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {env: {...process.env, AGENT_MEMORY_SETTINGS: path.join(plugin, 'settings.json'), MEMORY_ROOT: root}});
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.on('close', code => {
      try {
        assert.equal(code, 0, stderr);
        if (args[1] === '1') {
          const output = JSON.parse(stdout);
          assert.equal(output.systemMessage, undefined);
          assert.match(output.hookSpecificOutput.additionalContext, /RULES_END/);
          assert.match(output.hookSpecificOutput.additionalContext, /# Общая память\n/);
        }
        resolve();
      } catch (error) { reject(error); }
    });
    child.stdin.end(event);
  })));
  const template = path.join(plugin, 'templates/memory');
  const entries = fs.readdirSync(template, {recursive: true}).sort();
  assert.deepEqual(fs.readdirSync(root, {recursive: true}).sort(), entries);
  for (const relative of entries.filter(item => path.basename(item) === 'MEMORY.md')) {
    assert.deepEqual(fs.readFileSync(path.join(root, relative)), fs.readFileSync(path.join(template, relative)));
  }
});

test('unexpected paths do not overwrite existing data or prevent preparing other sections', t => {
  const {root, run} = fixture(t);
  const outside = path.join(path.dirname(root), 'outside-memory');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(root, 'harness'), 'dir');
  fs.writeFileSync(path.join(root, 'projects'), 'Existing data');
  const result = run('startup', 'claude', 1);
  assert.match(result.systemMessage, /Не удалось подготовить память.*harness/);
  assert.match(result.systemMessage, /Не удалось подготовить память.*projects/);
  assert.match(result.hookSpecificOutput.additionalContext, /RULES_END/);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.equal(fs.readFileSync(path.join(root, 'projects'), 'utf8'), 'Existing data');
  assert.ok(fs.statSync(path.join(root, 'tasks', 'MEMORY.md')).isFile());
});

test('startup delivers the indexes from a storage root reached through a symbolic link', t => {
  const {root, run, settingsFile} = fixture(t);
  const alias = path.join(path.dirname(root), 'memory-alias');
  fs.symlinkSync(root, alias, 'dir');
  fs.writeFileSync(settingsFile, JSON.stringify({memoryRoot: alias}));
  const result = run('startup', 'codex', 1, false);
  assert.equal(result.systemMessage, undefined);
  assert.match(result.hookSpecificOutput.additionalContext, /ROOT_OVERVIEW_MARKER/);
  assert.match(result.hookSpecificOutput.additionalContext, /SHARED_INDEX_MARKER/);
});

test('a configured memory root inside the template never modifies the template', t => {
  const {plugin, run, settingsFile} = fixture(t);
  const memoryRoot = path.join(plugin, 'templates/memory/nested');
  fs.writeFileSync(settingsFile, JSON.stringify({memoryRoot}));
  const result = run('startup', 'codex', 1, false);
  assert.match(result.systemMessage, /memoryRoot находится внутри шаблонов пакета/);
  assert.match(result.hookSpecificOutput.additionalContext, /RULES_END/);
  assert.equal(fs.existsSync(memoryRoot), false);
});

for (const [loadRootIndex, loadSharedIndex] of [[false, true], [true, false], [false, false]]) {
  test(`startup index switches work independently (${loadRootIndex}, ${loadSharedIndex})`, t => {
    const {run} = fixture(t, {startup: {loadRootIndex, loadSharedIndex}});
    const output = run('startup');
    const context = output.hookSpecificOutput.additionalContext;
    assert.equal(context.includes('ROOT_OVERVIEW_MARKER'), loadRootIndex);
    assert.equal(context.includes('SHARED_INDEX_MARKER'), loadSharedIndex);
    assert.ok(context.includes('RULES_END'));
    assert.ok(context.startsWith('## Правило записи в память'));
    assert.equal(output.systemMessage, undefined);
  });
}

for (const mode of ['constrain', 'confirm']) {
  test(`only the configured ${mode} rule is delivered, and edits take effect on resume`, t => {
    const {run, writingFile} = fixture(t, {writing: {mode}});
    const first = run('startup', 'codex', 1).hookSpecificOutput.additionalContext;
    const chosen = fs.readFileSync(writingFile(mode), 'utf8').trim();
    assert.match(first, /^# Контекст общей памяти: часть 1 из /);
    assert.ok(first.includes('\n\n## Правило записи в память\n' + chosen));
    assert.ok(first.indexOf(chosen) < first.indexOf('RULES_BEGIN'));
    for (const other of ['autonomous', 'constrain', 'confirm'].filter(item => item !== mode)) {
      assert.ok(!first.includes(fs.readFileSync(writingFile(other), 'utf8').trim()));
    }

    fs.writeFileSync(writingFile(mode), 'Изменённый текст выбранного правила');
    const resumed = run('resume').hookSpecificOutput.additionalContext;
    assert.ok(resumed.startsWith('## Правило записи в память\nИзменённый текст выбранного правила'));
    assert.ok(!resumed.includes(chosen));
  });
}

const restrictedWriting = '## Правило записи в память\nЗаписывай в память только по прямому поручению или после явного согласия пользователя.';

for (const writing of [{mode: '../memory-rules'}, {mode: null}, []]) {
  test(`invalid writing configuration ${JSON.stringify(writing)} restricts writing`, t => {
    const {run, writingFile} = fixture(t, {writing});
    const {systemMessage, hookSpecificOutput} = run('startup');
    assert.match(systemMessage, /Некорректная настройка writing.mode/);
    assert.ok(hookSpecificOutput.additionalContext.startsWith(restrictedWriting));
    assert.ok(hookSpecificOutput.additionalContext.includes('RULES_END'));
    assert.ok(!hookSpecificOutput.additionalContext.includes(fs.readFileSync(writingFile('autonomous'), 'utf8').trim()));
  });
}

for (const [description, contents, reason] of [
  ['missing', null, /confirm\.md: ENOENT/],
  ['empty', ' \n', /Файл пуст/],
  ['oversized', 'я'.repeat(8000), /не помещается в первую часть/],
]) {
  test(`${description} confirm rule restricts writing in the first part for both clients`, t => {
    const {run, writingFile} = fixture(t, {writing: {mode: 'confirm'}});
    const target = writingFile('confirm');
    const defaultRule = fs.readFileSync(writingFile('autonomous'), 'utf8').trim();
    if (contents === null) fs.unlinkSync(target);
    else fs.writeFileSync(target, contents);
    for (const agent of ['claude', 'codex']) {
      const {systemMessage, hookSpecificOutput} = run('startup', agent, 1);
      assert.match(systemMessage, reason);
      assert.ok(hookSpecificOutput.additionalContext.includes('\n\n' + restrictedWriting));
      assert.ok(hookSpecificOutput.additionalContext.includes('RULES_END'));
      assert.ok(hookSpecificOutput.additionalContext.includes('SHARED_INDEX_MARKER'));
      assert.ok(!hookSpecificOutput.additionalContext.includes(defaultRule));
    }
    fs.writeFileSync(target, 'Восстановленное правило');
    const recovered = run('resume', 'codex', 1);
    assert.equal(recovered.systemMessage, undefined);
    assert.ok(recovered.hookSpecificOutput.additionalContext.includes('Восстановленное правило'));
    assert.ok(!recovered.hookSpecificOutput.additionalContext.includes(restrictedWriting));
  });
}

test('missing default rule restricts writing even when mandatory rules are unavailable', t => {
  const {rules, run, writingFile} = fixture(t);
  fs.unlinkSync(writingFile('autonomous'));
  fs.unlinkSync(rules);
  const {systemMessage, hookSpecificOutput} = run('startup', 'codex', 1);
  assert.match(systemMessage, /autonomous\.md: ENOENT/);
  assert.ok(systemMessage.includes(rules));
  assert.ok(hookSpecificOutput.additionalContext.startsWith(restrictedWriting));
  assert.ok(hookSpecificOutput.additionalContext.includes(rules));
});

test('verbose startup reports sources and disabled indexes without reading their content', t => {
  const {root, index, rules, run, writingFile} = fixture(t, {startup: {loadSharedIndex: false}, diagnostics: {verbose: true}});
  fs.unlinkSync(index);
  const result = run('startup', 'claude', 1);
  assert.ok(result.systemMessage.includes(root));
  assert.ok(result.systemMessage.includes(writingFile('autonomous')));
  assert.ok(result.systemMessage.includes(rules));
  assert.ok(result.systemMessage.includes('Загружен индекс: ' + path.join(root, 'MEMORY.md')));
  assert.ok(result.systemMessage.includes('Индекс отключён настройкой: ' + index));
  assert.ok(!result.systemMessage.includes('Не удалось прочитать'));
  assert.ok(!result.systemMessage.includes('ROOT_OVERVIEW_MARKER'));
  assert.ok(fs.statSync(index).isFile());
});

for (const source of ['startup', 'resume', 'compact', 'clear', 'fork']) {
  test(`${source}: Claude chunks reassemble complete long rules and indexes below native cap`, t => {
    const {rules, run} = fixture(t);
    let body = '# RULES_BEGIN\n';
    while (body.length < 20500) body += 'Обязательное правило: сохранять полезные знания автономно\n\n';
    body += 'RULES_END'; fs.writeFileSync(rules, body);
    const whole = run(source).hookSpecificOutput.additionalContext;
    assert.ok(whole.includes(body));
    assert.ok(Buffer.byteLength(whole, 'utf8') < 80000);
    let restored = '', delivered = 0;
    for (let part = 1; part <= 5; part++) {
      const result = run(source, 'claude', part);
      if (!result) continue;
      const text = result.hookSpecificOutput.additionalContext;
      assert.ok(text.length < 10000, 'each native hook result must stay below Claude cap');
      assert.ok(text.includes(`часть ${part} из`));
      restored += text.slice(text.indexOf('\n\n') + 2); delivered++;
    }
    assert.ok(delivered >= 3);
    assert.equal(restored, whole);
  });
}
test('Claude - разделы штатных правил можно собрать при обратном порядке доставки', t => {
  const {rules, run} = fixture(t);
  fs.copyFileSync(path.join(__dirname, '../rules/memory-rules.md'), rules);
  const whole = run('startup').hookSpecificOutput.additionalContext;
  const restored = [];
  for (let part = 5; part >= 1; part--) {
    const result = run('startup', 'claude', part);
    if (!result) continue;
    const text = result.hookSpecificOutput.additionalContext;
    assert.match(text, /Читай по номерам. До записи учти правило из части 1/);
    const number = Number(text.match(/часть (\d+) из/)[1]);
    const body = text.slice(text.indexOf('\n\n') + 2);
    assert.match(body, /^#{1,6} /);
    restored[number - 1] = body;
  }
  assert.match(restored[0], /^## Правило записи в память/);
  assert.equal(restored.join(''), whole);
});
test('Claude delivers a fifth part when the rules split at paragraph boundaries', t => {
  const {rules, run} = fixture(t);
  const body = '# RULES_BEGIN\n' + ('A'.repeat(5100) + '\n\n').repeat(4) + 'B'.repeat(3200) + '\nRULES_END';
  fs.writeFileSync(rules, body);
  const whole = run('startup', 'claude').hookSpecificOutput.additionalContext;
  assert.ok(whole.includes(body));
  const parts = [];
  for (let part = 1; part <= 5; part++) {
    const text = run('startup', 'claude', part).hookSpecificOutput.additionalContext;
    assert.ok(text.startsWith(`# Контекст общей памяти: часть ${part} из 5`));
    parts.push(text.slice(text.indexOf('\n\n') + 2));
  }
  assert.equal(parts.join(''), whole);
});
test('Codex chunks preserve complete UTF-8 context within a per-response byte budget', t => {
  const {rules, run} = fixture(t);
  const body = '# RULES_BEGIN\n'
    + 'Обязательное правило 🧠.\n'.repeat(150)
    + '界🧠'.repeat(5900)
    + '\nRULES_END';
  fs.writeFileSync(rules, body);
  const whole = run('startup', 'codex').hookSpecificOutput.additionalContext;
  assert.ok(whole.includes(body));
  const chunks = [];
  for (let part = 1; part <= 7; part++) {
    const result = run('startup', 'codex', part);
    if (!result) continue;
    const text = result.hookSpecificOutput.additionalContext;
    assert.ok(Buffer.byteLength(text, 'utf8') <= 8000);
    assert.match(text, new RegExp(`^# Контекст общей памяти: часть ${part} из `));
    chunks.push(text.slice(text.indexOf('\n\n') + 2));
  }
  assert.equal(chunks.length, 7);
  assert.equal(chunks.join(''), whole);
});
test('Codex delivers all packaged rules when an optional index exceeds its byte budget', t => {
  const {index, rules, run} = fixture(t);
  const body = fs.readFileSync(path.join(__dirname, '../rules/memory-rules.md'), 'utf8').trim();
  const sharedIndex = '# Shared\n' + '界'.repeat(3300);
  fs.writeFileSync(rules, body + '\n');
  fs.writeFileSync(index, sharedIndex + '\n');

  const chunks = [];
  for (let part = 1; part <= 7; part++) {
    const result = run('startup', 'codex', part);
    if (!result) continue;
    assert.equal(result.systemMessage, undefined);
    const text = result.hookSpecificOutput.additionalContext;
    assert.ok(Buffer.byteLength(text, 'utf8') <= 8000);
    assert.ok(text.startsWith(`# Контекст общей памяти: часть ${part} из `));
    chunks.push(text.slice(text.indexOf('\n\n') + 2));
  }
  const context = chunks.join('');
  assert.ok(context.includes(body));
  assert.ok(context.includes('ROOT_OVERVIEW_MARKER'));
  assert.ok(context.includes('Дополнительный индекс, прочитать по необходимости: ' + index));
  assert.ok(!context.includes(sharedIndex));
});

test('Codex requests a complete read when the context exceeds the registered parts', t => {
  const {rules, run, writingFile} = fixture(t, {writing: {mode: 'constrain'}});
  const body = '# RULES_BEGIN\n' + '界'.repeat(20000) + '\nRULES_END';
  fs.writeFileSync(rules, body);
  assert.ok(run('startup', 'codex').hookSpecificOutput.additionalContext.includes(body));
  const first = run('startup', 'codex', 1);
  assert.match(first.systemMessage, /больше зарегистрированных частей/);
  assert.ok(first.hookSpecificOutput.additionalContext.startsWith('## Правило записи в память\n' + fs.readFileSync(writingFile('constrain'), 'utf8').trim()));
  assert.ok(first.hookSpecificOutput.additionalContext.includes(rules));
  assert.equal(run('startup', 'codex', 2), null);
});
for (const agent of ['claude', 'codex']) {
  test(`${agent}: updated mandatory rules arrive after resume and compact`, t => {
    const {rules, run} = fixture(t);
    for (const source of ['startup', 'resume', 'compact']) {
      const marker = 'FRESH_RULES_' + source;
      fs.writeFileSync(rules, marker);
      assert.ok(run(source, agent).hookSpecificOutput.additionalContext.includes(marker));
    }
  });
}
for (const agent of ['claude', 'codex']) {
  for (const reason of ['missing', 'oversized']) {
    test(`${agent}: ${reason} mandatory rules fall back with the memory root and command`, t => {
      const {root, plugin, rules, run, writingFile} = fixture(t, {writing: {mode: 'constrain'}});
      if (reason === 'missing') fs.unlinkSync(rules);
      else fs.writeFileSync(rules, 'MANDATORY_BEGIN' + 'X'.repeat(27000) + 'MANDATORY_END');
      const first = run('startup', agent, 1);
      assert.match(first.systemMessage, reason === 'missing' ? /ENOENT/ : /превышают бюджет/);
      const context = first.hookSpecificOutput.additionalContext;
      assert.ok(context.includes(fs.readFileSync(writingFile('constrain'), 'utf8').trim()));
      assert.ok(context.includes(rules));
      assert.ok(context.includes('полностью'));
      assert.ok(context.includes('Корень: ' + root));
      assert.ok(context.includes('node ' + JSON.stringify(path.join(plugin, 'scripts/common/memory.cjs'))));
      assert.ok(!context.includes('MANDATORY_BEGIN'));
      assert.equal(run('startup', agent, 2), null);
    });
  }
}

for (const agent of ['claude', 'codex']) {
  for (const [label, body] of [['empty', ''], ['whitespace-only', ' \t\r\n\n']]) {
    test(`${agent}: ${label} mandatory rules restrict writing until restored`, t => {
      const {root, plugin, rules, run, writingFile} = fixture(t, {diagnostics: {verbose: true}});
      const autonomous = fs.readFileSync(writingFile('autonomous'), 'utf8').trim();
      fs.writeFileSync(rules, body);

      const first = run('startup', agent, 1);
      assert.match(first.systemMessage, /пуст/);
      assert.ok(first.systemMessage.includes(rules));
      assert.doesNotMatch(first.systemMessage, /Загружены обязательные правила/);
      const context = first.hookSpecificOutput.additionalContext;
      assert.match(context, /только по прямому поручению или после явного согласия/);
      assert.match(context, /нужно восстановить/);
      assert.ok(context.includes(rules));
      assert.ok(context.includes('Корень: ' + root));
      assert.ok(context.includes('node ' + JSON.stringify(path.join(plugin, 'scripts/common/memory.cjs'))));
      assert.ok(!context.includes(autonomous));
      assert.equal(run('startup', agent, 2), null);

      fs.writeFileSync(rules, 'RESTORED_RULES\n');
      const resumed = run('resume', agent, 1).hookSpecificOutput.additionalContext;
      assert.ok(resumed.includes(autonomous));
      assert.ok(resumed.includes('RESTORED_RULES'));
    });
  }
}

test('Codex keeps a long writing rule intact when the fallback needs two parts', t => {
  const {root, plugin, rules, run, settingsFile, writingFile} = fixture(t);
  const longRoot = path.join(root, ...Array(5).fill('a'.repeat(180)));
  const writingBody = 'WRITING_BEGIN\n' + 'x'.repeat(7100) + '\nWRITING_END';
  fs.writeFileSync(settingsFile, JSON.stringify({memoryRoot: longRoot}));
  fs.writeFileSync(writingFile('autonomous'), writingBody);
  fs.unlinkSync(rules);

  const first = run('startup', 'codex', 1, false);
  const second = run('startup', 'codex', 2, false);
  assert.match(first.systemMessage, /ENOENT/);
  assert.ok(second);
  assert.equal(second.systemMessage, undefined);
  const restored = [first, second].map((result, index) => {
    const text = result.hookSpecificOutput.additionalContext;
    assert.ok(text.startsWith(`# Контекст общей памяти: часть ${index + 1} из 2`));
    assert.ok(Buffer.byteLength(text, 'utf8') <= 8000);
    return text.slice(text.indexOf('\n\n') + 2);
  });
  assert.ok(restored[0].includes(writingBody));
  const context = restored.join('');
  assert.ok(context.includes(rules));
  assert.ok(context.includes('Корень: ' + longRoot));
  assert.ok(context.includes('node ' + JSON.stringify(path.join(plugin, 'scripts/common/memory.cjs'))));
  assert.equal(run('startup', 'codex', 3, false), null);
});

test('single-line startup index is cut without leaving an unpaired surrogate', t => {
  const {index, run} = fixture(t);
  const suffix = '\n[Индекс сокращён; полный файл по пути выше.]';
  fs.writeFileSync(index, 'a'.repeat(10000 - suffix.length - 1) + '😀' + 'x'.repeat(500));
  const context = run('startup').hookSpecificOutput.additionalContext;
  assert.ok(context.isWellFormed());
  assert.ok(context.includes(suffix));
  assert.ok(context.includes(index));
});
