#!/usr/bin/env node
// PreToolUse(Read|Edit|Write|Bash): подкладывает указатели на записи harness/claude,
// чьи paths в metadata frontmatter совпали с файлом или командой вызова.
// Каждая запись подкладывается один раз за сессию. Fail-open.
// Кейсы: tests/memory-hooks-cases.sh и tests/memory-trigger.test.cjs.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {createHash} = require('node:crypto');
const { AGENT_MEMORY_DIRS, getMemoryRoot, memoryPath, verboseDiagnostics } = require('../common/paths.cjs');
const {frontmatter} = require('../common/markdown.cjs');
const {canonical, resolveManagedPath} = require('../common/filesystem-paths.cjs');

const HOME = os.homedir();
const PROFILE = process.argv[2] || 'claude';
if (!['claude', 'kimi'].includes(PROFILE)) {
    process.stderr.write('Неизвестный профиль memory-trigger: ' + PROFILE + '\n');
    process.exit(2);
}
const STATE_DIR = process.env.MEMORY_TRIGGER_STATE_DIR || path.join(os.tmpdir(), 'memory-trigger-' + PROFILE);

let data = '';
process.stdin.on('data', (c) => (data += c));
process.stdin.on('end', () => {
    try {
        main(JSON.parse(data));
    } catch (e) {
        // fail-open
    }
});

function isNoteName(filename) {
    return filename.endsWith('.md') && filename !== 'MEMORY.md';
}

function parseRecord(directory, filename) {
    try {
        const file = canonical(path.join(directory, filename));
        if (path.dirname(file) !== directory || !isNoteName(path.basename(file)) || !fs.statSync(file).isFile()) return null;
        const document = frontmatter(fs.readFileSync(file, 'utf8'))?.document;
        const paths = document?.metadata?.paths;
        if (!Array.isArray(paths) || !paths.length || paths.some(item => typeof item !== 'string' || !item.trim())) return null;
        const name = typeof document.name === 'string' && document.name.trim() ? document.name.trim() : path.basename(file, '.md');
        const description = typeof document.description === 'string' ? document.description.trim() : '';
        return {file, name, description, paths};
    } catch { return null; }
}

function claim(directory, file) {
    const key = createHash('sha256').update(file).digest('hex');
    try {
        fs.closeSync(fs.openSync(path.join(directory, key), 'wx', 0o600));
        return true;
    } catch (error) {
        if (error.code === 'EEXIST') return false;
        throw error;
    }
}

/** Абсолютные формы пути из записи: с `~` и с раскрытым $HOME. */
function forms(p) {
    const abs = p.replace(/^~(?=\/|$)/, HOME);
    return abs === p ? [p] : [abs, p];
}

function matches(entry, target, isCommand) {
    if (!/^[~/]/.test(entry)) return target.includes(entry);
    return forms(entry).some((f) => {
        const base = f.replace(/\/+$/, '');
        if (isCommand) return target.includes(base);
        return target === base || target.startsWith(base + '/');
    });
}

function main(input) {
    const tool = input.tool_name;
    const ti = input.tool_input || {};
    let target;
    let isCommand = false;
    if (tool === 'Bash') {
        target = String(ti.command || '');
        isCommand = true;
    } else {
        target = ti.file_path ? path.resolve(ti.workdir || ti.cwd || input.cwd || process.cwd(), String(ti.file_path)) : '';
    }
    if (!target) return;

    const {file: directory} = resolveManagedPath(getMemoryRoot(), memoryPath(AGENT_MEMORY_DIRS.claude));
    const records = fs.readdirSync(directory)
        .filter(isNoteName)
        .map((f) => parseRecord(directory, f))
        .filter(Boolean);

    const hits = records.filter((r) => r.paths.some((p) => matches(p, target, isCommand)));
    if (!hits.length) return;

    const session = createHash('sha256').update(String(input.session_id || 'nosession')).digest('hex');
    const sessionDirectory = path.join(STATE_DIR, session);
    fs.mkdirSync(sessionDirectory, {recursive: true, mode: 0o700});
    const fresh = hits.filter((r) => claim(sessionDirectory, r.file));
    if (!fresh.length) return;

    const lines = fresh.map((r) => `- ${r.name} — ${r.description} (\`${r.file}\`)`);
    const result = {
        hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            additionalContext: [
                'Память обвязки по файлу этого вызова — прочитать, прежде чем менять или делать выводы:',
                ...lines,
            ].join('\n'),
        },
    };
    if (verboseDiagnostics()) {
        result.systemMessage = 'Предложены записи обвязки агента: ' + fresh.map((r) => r.file).join(', ');
    }
    process.stdout.write(JSON.stringify(result));
}
