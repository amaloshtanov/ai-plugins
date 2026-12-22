import { isPlainRecord } from "./record.js";

function mergeOptions(base, override) {
  if (!isPlainRecord(base) || !isPlainRecord(override)) return override;
  const merged = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (key === "__proto__") continue;
    merged[key] = mergeOptions(merged[key], value);
  }
  return merged;
}

function strings(items) {
  return Array.isArray(items) && items.length > 0 && items.every(item => typeof item === "string");
}

export function mergeServers(builtins, user = {}, project = {}, disabled) {
  const servers = [];
  const ids = new Set([...Object.keys(user), ...Object.keys(builtins)]);
  for (const id of ids) {
    const standard = Object.hasOwn(builtins, id) ? builtins[id] : {};
    const personal = Object.hasOwn(user, id) ? user[id] : {};
    const local = Object.hasOwn(project, id) ? project[id] : {};
    if (!isPlainRecord(personal) || !isPlainRecord(local)) throw new Error("Некорректная запись LSP: " + id);
    if (personal.disabled || local.disabled) {
      disabled?.add(id);
      continue;
    }

    const command = personal.command ?? standard.command;
    const extensions = local.extensions ?? personal.extensions ?? standard.extensions;
    const languageId = local.languageId ?? personal.languageId;
    const priority = local.priority ?? personal.priority ?? 0;
    if (!strings(command) || !command[0]?.trim() || !strings(extensions) ||
        !extensions.every(ext => ext.startsWith(".")) || !Number.isFinite(priority) ||
        (languageId !== undefined && (typeof languageId !== "string" || !languageId.trim()))) {
      throw new Error("Проверь command, extensions, languageId и priority для " + id);
    }
    const server = { id, command, extensions, languageId, priority,
      explicitCommand: personal.command !== undefined, source: "builtin" };
    if (Object.hasOwn(user, id)) server.source = "user";
    // Проект может уточнить параметры, но команду и окружение задаёт пользователь.
    if (["initialization", "extensions", "languageId", "priority"].some(key => Object.hasOwn(local, key))) {
      server.source = "project";
    }
    if (personal.env !== undefined) {
      if (!isPlainRecord(personal.env) || !Object.values(personal.env).every(value => typeof value === "string")) {
        throw new Error("Проверь env для " + id);
      }
      server.env = personal.env;
    }
    const sameCommand = JSON.stringify(command) === JSON.stringify(standard.command);
    let initialization = sameCommand ? standard.initialization : undefined;
    for (const options of [personal.initialization, local.initialization]) {
      if (options === undefined) continue;
      if (!isPlainRecord(options)) throw new Error("Проверь initialization для " + id);
      initialization = mergeOptions(initialization, options);
    }
    if (initialization !== undefined) server.initialization = initialization;
    servers.push(server);
  }
  // Уточнение настроек не должно менять маршрут для расширения.
  return servers.sort((a, b) => {
    if (a.explicitCommand !== b.explicitCommand) return a.explicitCommand ? -1 : 1;
    return b.priority - a.priority;
  });
}
