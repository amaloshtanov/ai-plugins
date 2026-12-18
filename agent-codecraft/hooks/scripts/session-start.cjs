'use strict';

const fs = require('node:fs');
const path = require('node:path');
const rules = path.resolve(__dirname, '../../rules/work-code.md');
const limits = {claude: 10000, codex: 8000};
const noticeBytes = 480;
const slots = {claude: 2, codex: 5};

function heading(part, total) {
  return `# Обязательные правила работы с кодом - часть ${part} из ${total}\nЧитай все части по номерам.\nИсточник: ${rules}\n\n`;
}

function split(text, client) {
  const size = client === 'codex' ? s => Buffer.byteLength(s) : s => s.length;
  const capacity = limits[client] - size(heading(slots[client], slots[client]));
  const parts = [];
  while (text.length) {
    const budget = capacity - (client === 'codex' && !parts.length ? noticeBytes : 0);
    if (budget < 4) throw new Error('Путь к правилам слишком длинный');
    let used = 0, end = 0, paragraph = 0, line = 0;
    for (const char of text) {
      used += size(char);
      if (used > budget) break;
      end += char.length;
      if (char === '\n' && used >= budget - 800) {
        line = end;
        if (text[end - 2] === '\n') paragraph = end;
      }
    }
    if (end < text.length) {
      // В Claude обе половины должны помещаться независимо от порядка их доставки.
      const minimum = client === 'claude' ? Math.max(1, text.length - capacity) : 1;
      const section = text.lastIndexOf('\n## ', end - 1) + 1;
      if (client === 'claude' && section >= minimum) end = section;
      else if (paragraph >= minimum) end = paragraph;
      else if (line >= minimum) end = line;
    }
    parts.push(text.slice(0, end));
    if (parts.length > slots[client]) throw new Error('Правила не помещаются в зарегистрированные части');
    text = text.slice(end);
  }
  return parts;
}

function load(client, part, file = rules) {
  let additionalContext, systemMessage;
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.trim()) throw new Error('Файл правил пуст');
    const parts = split(text, client);
    if (part > parts.length) return;
    additionalContext = heading(part, parts.length) + parts[part - 1];
  } catch (error) {
    if (part !== 1) return;
    systemMessage = `Agent Codecraft - автоматическая загрузка правил не удалась. ${error.message}`;
    additionalContext = `Перед работой обязательно прочитай полностью ${file}. Если файл пуст или недоступен, сообщи об этом пользователю.`;
  }
  return {hookSpecificOutput: {hookEventName: 'SessionStart', additionalContext}, systemMessage};
}

if (require.main === module) {
  const [, , client, number] = process.argv;
  const part = Number(number);
  if (!Object.hasOwn(slots, client) || !Number.isInteger(part) || part < 1 || part > slots[client]) {
    throw new Error('Некорректный клиент или номер части');
  }
  process.stdin.resume();
  process.stdin.on('end', () => {
    const result = load(client, part);
    if (client === 'codex' && part === 1) {
      let notice = '';
      try {
        const {message, failed, updated} = require('./codex-agents.cjs').sync();
        if (message) result.systemMessage = [result.systemMessage, message].filter(Boolean).join('\n');
        if (updated) notice += ' Роли обновлены. Для их загрузки перезапусти Codex.';
        if (failed) notice += ' Часть ролей не синхронизирована. Проверь конфликты в каталоге agents профиля Codex.';
      } catch (error) {
        result.systemMessage = [result.systemMessage, 'Agent Codecraft - ' + error.message].filter(Boolean).join('\n');
        notice = ' Синхронизация ролей не удалась. Проверь каталог agents профиля Codex.';
      }
      if (notice) {
        const status = 'Передай пользователю сообщение Agent Codecraft.' + notice + '\n';
        result.hookSpecificOutput.additionalContext = status + result.hookSpecificOutput.additionalContext;
      }
    }
    if (result) process.stdout.write(JSON.stringify(result));
  });
}

module.exports = {load, split};
