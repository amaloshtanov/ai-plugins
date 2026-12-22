import { existsSync, statSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { contextCwd, isPathInside, canonicalizeExistingOrNearestAncestor, lspRequestContext } from "../context.js";
import { LspInvalidPathError } from "./errors.js";

const PROJECT_MARKERS = [
  "package.json", "composer.json", "pyproject.toml", "Cargo.toml",
  "go.mod", "go.work", "pom.xml", "build.gradle", "Gemfile"
];

function isDirectoryPath(filePath) {
  try {
    return statSync(filePath).isDirectory();
  } catch {
    return false;
  }
}

function resolveTargetPath(filePath) {
  return canonicalizeExistingOrNearestAncestor(resolve(contextCwd(), filePath));
}

// Общий корень для выбора команды, конфигурации, запуска LSP и проверки WorkspaceEdit.
function findWorkspaceRoot(directory, cwd = contextCwd()) {
  const inside = isPathInside(cwd, directory);
  let project;
  for (let dir = directory; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (!project && PROJECT_MARKERS.some(marker => existsSync(join(dir, marker))))
      project = dir;
    if (dir === cwd || dir === dirname(dir)) break;
  }
  if (project) return project;
  if (inside) return cwd;
  throw new LspInvalidPathError("Cannot identify a project for " + directory);
}

function formatServerLookupError(result) {
  if (result.status === "not_installed") {
    return formatNotInstalled(result);
  }
  const context = lspRequestContext();
  return [
    `No LSP server configured for extension: ${result.extension}`,
    "",
    `Available servers: ${result.availableServers.slice(0, 10).join(", ")}${result.availableServers.length > 10 ? "..." : ""}`,
    "",
    `Configure a custom server in '${context.userConfigPath}':`,
    "  {",
    '    "lsp": {',
    '      "my-server": {',
    '        "command": ["my-lsp", "--stdio"],',
    `        "extensions": ["${result.extension}"]`,
    "      }",
    "    }",
    "  }"
  ].join("\n");
}

function formatNotInstalled({ server, installHint }) {
  const message = [
    "Сервер LSP " + server.id + " недоступен. Команда не найдена: " + server.command[0],
    "Сообщи пользователю. Сервер устанавливает сам пользователь."
  ];
  if (installHint) message.push("Подсказка по установке для пользователя: " + installHint);
  return message.join("\n");
}

export {
  resolveTargetPath,
  isDirectoryPath,
  formatServerLookupError,
  findWorkspaceRoot
};
