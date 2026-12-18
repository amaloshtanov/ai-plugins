'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PLUGIN_ROOT = path.resolve(__dirname, '../..');
const PACKAGE_SETTINGS_FILE = path.join(PLUGIN_ROOT, 'settings.json');
const DEFAULT_MEMORY_ROOT = '~/.agent-memory';
let settings;
let resolvedMemoryRoot;

class SettingsError extends Error {
  constructor(reason) {
    super(`Общая память Agent memory недоступна. ${reason}`);
  }
}

function readSettings(file, optional) {
  let contents;
  try {
    contents = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    throw new SettingsError(`Не удалось прочитать ${file}: ${error.code || error.message}`);
  }

  let settings;
  try {
    settings = JSON.parse(contents);
  } catch {
    throw new SettingsError(`Некорректный JSON в ${file}`);
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new SettingsError(`Настройки в ${file} должны быть JSON-объектом`);
  }
  return {file, values: settings};
}

function resolvePath(value, directory) {
  if (value === '~' || value.startsWith('~/')) return path.join(os.homedir(), value.slice(2));
  return path.resolve(directory, value);
}

function loadSettings() {
  const explicit = process.env.AGENT_MEMORY_SETTINGS;
  if (explicit !== undefined) {
    if (!explicit.trim()) throw new SettingsError('AGENT_MEMORY_SETTINGS должен указывать путь к файлу');
    return readSettings(resolvePath(explicit, process.cwd()), false);
  }
  const configRoot = path.isAbsolute(process.env.XDG_CONFIG_HOME || '')
    ? process.env.XDG_CONFIG_HOME
    : path.join(os.homedir(), '.config');
  const userFile = path.join(configRoot, 'agent-memory', 'settings.json');
  return readSettings(userFile, true) ?? readSettings(PACKAGE_SETTINGS_FILE, true) ?? {file: null, values: {}};
}

function configuration() {
  return settings ??= loadSettings();
}

function pluginSettings() {
  return configuration().values;
}

function verboseDiagnostics() {
  return pluginSettings().diagnostics?.verbose === true;
}

function resolveSettingsPath(value) {
  const {file} = configuration();
  return resolvePath(value, file ? path.dirname(file) : PLUGIN_ROOT);
}

function projectSettings() {
  const {projects = []} = pluginSettings();
  if (!Array.isArray(projects)) {
    throw new Error(`projects в ${configuration().file} должен быть массивом правил`);
  }
  return projects;
}

function resolveMemoryRoot() {
  const {memoryRoot = DEFAULT_MEMORY_ROOT} = pluginSettings();
  // Изолированные проверки задают временный корень через окружение.
  if (process.env.MEMORY_ROOT) return path.resolve(process.env.MEMORY_ROOT);

  if (typeof memoryRoot !== 'string' || !memoryRoot.trim()) {
    throw new SettingsError(`memoryRoot в ${configuration().file} должен быть непустой строкой`);
  }
  return resolveSettingsPath(memoryRoot);
}

function getMemoryRoot() {
  return resolvedMemoryRoot ??= resolveMemoryRoot();
}

const DIRS = {
  shared: 'shared',
  tasks: 'tasks',
  projects: 'projects',
  harness: 'harness',
};

// Если на другой машине каталоги обвязки клиентов называются иначе,
// меняются только эти три значения.
const AGENT_MEMORY_DIRS = {
  common: `${DIRS.harness}/common`,
  claude: `${DIRS.harness}/claude`,
  codex: `${DIRS.harness}/codex`,
};

function memoryPath(relative) {
  return path.resolve(getMemoryRoot(), relative);
}

module.exports = {
  PLUGIN_ROOT,
  DIRS,
  AGENT_MEMORY_DIRS,
  SettingsError,
  getMemoryRoot,
  memoryPath,
  pluginSettings,
  projectSettings,
  resolveSettingsPath,
  configuration,
  verboseDiagnostics,
};
