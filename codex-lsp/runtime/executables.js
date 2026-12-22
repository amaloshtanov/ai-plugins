import {
  realpathSync,
  openSync,
  readSync,
  closeSync,
  accessSync,
  constants,
  statSync as executableStat,
  existsSync
} from "node:fs";

import { join, resolve, dirname, delimiter, isAbsolute } from "node:path";

import { isPathInside } from "./context.js";

const HOST_RUNTIME_SERVER_IDS = new Set(["typescript"]);

const JS_ENTRY = /\.[cm]?js$/;

const NODE_SHEBANG = /^#![^\n]*\bnode\b/;

function currentHostJsRuntime() {
  return { bunExecPath: process.versions["bun"] === undefined ? undefined : process.execPath };
}

function withHostJsRuntime(serverId, command, host = currentHostJsRuntime()) {
  if (host.bunExecPath === undefined || !HOST_RUNTIME_SERVER_IDS.has(serverId))
    return command;
  const [binary, ...args] = command;
  if (binary === undefined)
    return command;
  const script = nodeScriptPath(binary);
  return script === undefined ? command : [host.bunExecPath, script, ...args];
}

function nodeScriptPath(binary) {
  let real;
  try {
    real = realpathSync(binary);
  } catch {
    return;
  }
  if (JS_ENTRY.test(real))
    return real;
  try {
    return NODE_SHEBANG.test(readHead(real)) ? real : undefined;
  } catch {
    return;
  }
}

function readHead(path) {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(128);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.toString("utf8", 0, bytes);
  } finally {
    closeSync(fd);
  }
}

const LOCAL_BIN_RULES = [
  {
    markers: ["package.json", "bun.lock", "bun.lockb", "package-lock.json", "yarn.lock", "pnpm-lock.yaml"],
    binDirs: [join("node_modules", ".bin")]
  },
  {
    markers: [
      "pyproject.toml",
      "ty.toml",
      "requirements.txt",
      "setup.py",
      "setup.cfg",
      "Pipfile",
      "pyrightconfig.json",
      "ruff.toml",
      ".ruff.toml"
    ],
    binDirs: [
      join(".venv", "bin"),
      join(".venv", "Scripts"),
      join("venv", "bin"),
      join("venv", "Scripts"),
      join(".env", "bin"),
      join(".env", "Scripts")
    ]
  },
  {
    markers: ["Gemfile", "Gemfile.lock"],
    binDirs: [join("vendor", "bundle", "bin"), "bin"]
  },
  {
    markers: ["go.mod", "go.sum", "go.work"],
    binDirs: ["bin"]
  }
];

function isExecutable(path) {
  try {
    accessSync(path, constants.X_OK);
    return executableStat(path).isFile();
  } catch {
    return false;
  }
}

function probe(path) {
  return existsSync(path);
}

function executableSuffixes(platform, pathExt) {
  if (platform !== "win32")
    return [""];
  const configured = pathExt ?? process.env["PATHEXT"] ?? "";
  const systemExts = configured.split(";").filter((entry) => entry.length > 0).map((entry) => entry.toLowerCase());
  return [...new Set(["", ...systemExts, ".exe", ".cmd", ".bat", ".ps1"])];
}

function localPath(path, boundary) {
  try {
    const canonical = realpathSync(path);
    return isPathInside(boundary, canonical) ? canonical : null;
  } catch {
    return null;
  }
}

function probeWithSuffixes(directory, command, suffixes, boundary) {
  for (const suffix of suffixes) {
    const candidate = join(directory, command + suffix);
    if (!isExecutable(candidate)) continue;
    if (boundary === undefined) return candidate;
    const local = localPath(candidate, boundary);
    if (local !== null) return local;
  }
  return null;
}

function resolveLocal(command, workingDirectory, suffixes, boundary) {
  let current = localPath(workingDirectory, boundary);
  if (current === null) return null;
  while (true) {
    for (const rule of LOCAL_BIN_RULES) {
      if (!rule.markers.some((marker) => probe(join(current, marker))))
        continue;
      for (const binDir of rule.binDirs) {
        const found = probeWithSuffixes(join(current, binDir), command, suffixes, boundary);
        if (found !== null)
          return found;
      }
    }
    if (probe(join(current, ".git")))
      return null;
    if (current === boundary)
      return null;
    const parent = dirname(current);
    if (parent === current)
      return null;
    current = parent;
  }
}

function resolveFromPath(command, suffixes, platform, pathEnvOverride) {
  let pathEnv = pathEnvOverride ?? process.env["PATH"] ?? "";
  if (platform === "win32" && !pathEnv) {
    pathEnv = process.env["Path"] ?? "";
  }
  for (const entry of pathEnv.split(delimiter)) {
    if (entry.length === 0)
      continue;
    const found = probeWithSuffixes(entry, command, suffixes);
    if (found !== null)
      return found;
  }
  return null;
}

function resolveServerBinary(command, workingDirectory, options = {}) {
  if (command.length === 0)
    return null;
  const [cmd] = command;
  if (cmd === undefined || cmd.length === 0)
    return null;
  const platform = options.platform ?? process.platform;
  const suffixes = executableSuffixes(platform, options.pathExt);
  if (cmd.includes("/") || cmd.includes("\\")) {
    const explicit = isAbsolute(cmd) ? cmd : resolve(options.commandBase ?? workingDirectory ?? process.cwd(), cmd);
    return isExecutable(explicit) ? explicit : null;
  }
  let resolved = null;
  if (workingDirectory !== undefined && workingDirectory.length > 0) {
    resolved = resolveLocal(cmd, workingDirectory, suffixes, options.root ?? workingDirectory);
  }
  resolved ??= resolveFromPath(cmd, suffixes, platform, options.pathEnv);
  if (resolved === null && cmd === "node")
    resolved = process.execPath;
  return resolved;
}

function isServerInstalled(command, workingDirectory, options = {}) {
  if (command.length === 0)
    return false;
  return resolveServerBinary(command, workingDirectory, options) !== null;
}

export { resolveServerBinary, withHostJsRuntime, isServerInstalled };
