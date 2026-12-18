'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {execFileSync} = require('node:child_process');
const {load, split} = require('./session-start.cjs');
const root = path.resolve(__dirname, '../..');
const rules = fs.readFileSync(path.join(root, 'rules/work-code.md'), 'utf8');

function profile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codecraft-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return {...process.env, CODEX_HOME: dir};
}

for (const client of ['claude', 'codex']) {
  const limit = client === 'claude' ? 10000 : 8000;
  const size = client === 'codex' ? s => Buffer.byteLength(s) : s => s.length;
  test(`${client} - полная доставка через команды манифеста без лишних вызовов`, t => {
    const env = profile(t);
    const manifest = require(path.join(root, `.${client}-plugin/plugin.json`));
    const [group] = require(path.join(root, manifest.hooks)).hooks.SessionStart;
    for (const source of ['startup', 'resume', 'clear', 'compact', 'fork']) {
      assert.match(source, new RegExp(group.matcher));
    }
    assert.equal(group.hooks.length, Math.ceil(size(rules) / limit));
    const variable = client === 'codex' ? 'PLUGIN_ROOT' : 'CLAUDE_PLUGIN_ROOT';
    const parts = group.hooks.map(({command}, i) => {
      const prefix = 'node "${' + variable + '}/hooks/scripts/session-start.cjs" ';
      assert.equal(command, prefix + client + ' ' + (i + 1));
      const raw = execFileSync(process.execPath, [path.join(root, 'hooks/scripts/session-start.cjs'), client, String(i + 1)], {
        env, cwd: __dirname, input: JSON.stringify({source: 'startup'}), encoding: 'utf8'
      });
      const {hookSpecificOutput, systemMessage} = JSON.parse(raw);
      if (client === 'codex' && i === 0) assert.match(systemMessage, /Перезапусти Codex/);
      else assert.equal(systemMessage, undefined);
      assert.equal(hookSpecificOutput.hookEventName, 'SessionStart');
      let text = hookSpecificOutput.additionalContext;
      assert.ok(size(text) <= limit);
      if (client === 'codex' && i === 0) {
        assert.match(text.split('\n')[0], /перезапусти Codex/);
        text = text.slice(text.indexOf('\n') + 1);
      }
      assert.ok(text.startsWith(`# Обязательные правила работы с кодом - часть ${i + 1} из ${group.hooks.length}\nЧитай все части по номерам.\nИсточник: ${path.join(root, 'rules/work-code.md')}\n\n`));
      return text;
    });
    const delivered = client === 'claude' ? parts.reverse() : parts;
    const restored = [];
    for (const text of delivered) {
      const number = Number(text.match(/часть (\d+) из/)[1]);
      const body = text.slice(text.indexOf('\n\n') + 2);
      if (client === 'claude') assert.match(body, /^#{1,2} /);
      restored[number - 1] = body;
    }
    assert.equal(restored.join(''), rules);
    assert.equal(fs.existsSync(path.join(env.CODEX_HOME, 'agents')), client === 'codex');
  });

  test(`${client} - длинная строка и многобайтные символы`, () => {
    const text = 'я😀'.repeat(5000);
    const parts = split(text, client);
    assert.equal(parts.map(s => Buffer.from(s).toString()).join(''), text);
  });

  test(`${client} - недоступный файл и переполнение`, () => {
    const missing = path.join(__dirname, 'missing.md');
    assert.ok(load(client, 1, missing).hookSpecificOutput.additionalContext.includes(missing));
    assert.equal(load(client, 2, missing), undefined);
    assert.throws(() => split('x'.repeat(50000), client), /не помещаются/);
  });
}

function fixture(t) {
  const env = profile(t);
  const dir = path.join(env.CODEX_HOME, 'agents');
  const copy = path.join(env.CODEX_HOME, 'package');
  fs.cpSync(path.join(root, 'agents'), path.join(copy, 'agents'), {recursive: true});
  const scripts = path.join(copy, 'hooks/scripts');
  fs.cpSync(__dirname, scripts, {recursive: true});
  fs.mkdirSync(path.join(copy, 'rules'));
  fs.writeFileSync(path.join(copy, 'rules/work-code.md'), rules);
  const start = () => JSON.parse(execFileSync(process.execPath, [path.join(scripts, 'session-start.cjs'), 'codex', '1'],
    {env, input: '{}', encoding: 'utf8'}));
  const file = role => path.join(dir, 'agent-code-' + role + '-reviewer.toml');
  return {env, dir, copy, scripts, start, file};
}

function assertQuiet(result) {
  assert.equal(result.systemMessage, undefined);
  assert.match(result.hookSpecificOutput.additionalContext, /^# Обязательные правила работы с кодом/);
  assert.doesNotMatch(result.hookSpecificOutput.additionalContext, /перезапусти Codex/i);
}

test('Codex - установка, обновление, защита чужих ролей и очистка', t => {
  const {env, dir, copy, scripts, start, file} = fixture(t);
  const owned = file('independent');
  const other = file('security');
  const edited = file('architecture');
  fs.mkdirSync(dir);
  fs.writeFileSync(other, 'user file');
  const first = start();
  assert.match(first.systemMessage, /чужой/);
  assert.ok(first.hookSpecificOutput.additionalContext.includes('Обязательные правила'));
  assert.equal(fs.readFileSync(other, 'utf8'), 'user file');
  fs.unlinkSync(other);
  start();
  assert.equal(fs.readdirSync(dir).length, 3);
  const before = fs.statSync(owned);
  assertQuiet(start());
  assert.equal(fs.statSync(owned).mtimeMs, before.mtimeMs);
  fs.appendFileSync(path.join(copy, 'agents/independent-reviewer.md'), '\nНовая редакция');
  fs.appendFileSync(edited, '# Ручная правка');
  assert.match(start().systemMessage, /изменённый/);
  assert.match(fs.readFileSync(owned, 'utf8'), /Новая редакция/);
  const remove = () => require('node:child_process').spawnSync(process.execPath,
    [path.join(scripts, 'codex-agents.cjs'), '--remove'], {env, encoding: 'utf8'});
  assert.equal(remove().status, 1);
  assert.deepEqual(fs.readdirSync(dir), [path.basename(edited)]);
  assert.match(fs.readFileSync(edited, 'utf8'), /Ручная правка/);
  fs.unlinkSync(edited);
  assert.equal(remove().status, 0);
});

test('Codex - три TOML полностью воспроизводят описание и инструкции Markdown', t => {
  const {copy, dir, start} = fixture(t);
  const source = path.join(copy, 'agents');
  fs.appendFileSync(path.join(source, 'security-reviewer.md'), '\nКавычки "пример", путь C:\\test и Unicode 🧠\n');
  start();
  const parsed = JSON.parse(execFileSync('python3', ['-c', `
import json, pathlib, sys, tomllib
folder = pathlib.Path(sys.argv[1])
print(json.dumps({p.stem: tomllib.loads(p.read_text(encoding="utf-8")) for p in folder.glob("*.toml")}))
`, dir], {encoding: 'utf8'}));
  assert.equal(Object.keys(parsed).length, 3);
  for (const filename of fs.readdirSync(source).filter(name => name.endsWith('.md'))) {
    const markdown = fs.readFileSync(path.join(source, filename), 'utf8').replaceAll('\r\n', '\n');
    const end = markdown.indexOf('\n---\n');
    const header = markdown.slice(0, end);
    const name = header.match(/^name: (.+)$/m)[1];
    assert.deepEqual(parsed[name], {
      name,
      description: header.match(/^description: (.+)$/m)[1],
      sandbox_mode: 'read-only',
      developer_instructions: markdown.slice(end + 5).trim()
    });
  }
});

test('Codex - уведомление появляется один раз при установке и один раз после обновления', t => {
  const {copy, start} = fixture(t);
  for (const phase of ['install', 'update']) {
    if (phase === 'update') fs.appendFileSync(path.join(copy, 'agents/security-reviewer.md'), '\nИзменение');
    const result = start();
    assert.match(result.systemMessage, /Перезапусти Codex/);
    const text = result.hookSpecificOutput.additionalContext;
    assert.equal(text.match(/перезапусти Codex/gi)?.length, 1);
    assert.ok(Buffer.byteLength(text) <= 8000);
    assertQuiet(start());
  }
});

// Вторая сессия завершается в заданной точке первой. Используем реальные файлы и отдельные процессы.
for (const phase of ['create', 'beforeRename', 'afterRename']) {
  test('Codex - одновременная синхронизация: ' + phase, t => {
    const {env, dir, scripts, start, copy, file} = fixture(t);
    if (phase !== 'create') {
      start();
      fs.appendFileSync(path.join(copy, 'agents/architecture-reviewer.md'), '\nИзменение');
    }
    const preload = path.join(copy, 'interleave.cjs');
    fs.writeFileSync(preload, `
      const fs = require('node:fs');
      const method = process.env.PHASE === 'create' ? 'linkSync' : 'renameSync';
      const original = fs[method];
      fs[method] = (...args) => {
        fs[method] = original;
        const after = process.env.PHASE === 'afterRename';
        if (after) original(...args);
        const other = require('node:child_process').execFileSync(process.execPath, process.argv.slice(1), {input: '{}'});
        fs.writeFileSync(process.env.REPORT, other);
        if (!after) original(...args);
      };
    `);
    const report = path.join(copy, 'other.json');
    const result = execFileSync(process.execPath,
      ['--require', preload, path.join(scripts, 'session-start.cjs'), 'codex', '1'],
      {env: {...env, PHASE: phase, REPORT: report}, input: '{}', encoding: 'utf8'});
    assertQuiet(JSON.parse(result));
    const other = JSON.parse(fs.readFileSync(report, 'utf8'));
    assert.match(other.systemMessage, /Перезапусти Codex/);
    assert.doesNotMatch(other.hookSpecificOutput.additionalContext, /конфликт/);
    assert.equal(fs.readdirSync(dir).length, 3);
    if (phase !== 'create') assert.match(fs.readFileSync(file('architecture'), 'utf8'), /Изменение/);
    assertQuiet(start());
  });
}
