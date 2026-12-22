import * as path from "node:path";
import { isAbsolute } from "node:path";
import { statSync } from "node:fs";
import manifest from "../package.json" with { type: "json" };
import { fileURLToPath } from "node:url";
import { homedir, tmpdir, userInfo } from "node:os";

import { createHash } from "node:crypto";

const CODEX_LSP_DAEMON_DIR = "CODEX_LSP_DAEMON_DIR";

const CODEX_LSP_DAEMON_CLI = "CODEX_LSP_DAEMON_CLI";

const CODEX_LSP_DAEMON_VERSION = "CODEX_LSP_DAEMON_VERSION";

const DAEMON_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;

class InvalidRuntimeOverrideError extends Error {
  constructor(reason, message) {
    super(message);
    this.code = "invalid_runtime_override";
    this.name = "InvalidRuntimeOverrideError";
    this.reason = reason;
  }
}

class InvalidDaemonVersionError extends Error {
  constructor(version) {
    super("LSP daemon version must match [A-Za-z0-9][A-Za-z0-9._+-]{0,127}");
    this.code = "invalid_daemon_version";
    this.name = "InvalidDaemonVersionError";
    this.version = version;
  }
}

function validateDaemonVersion(version) {
  if (!DAEMON_VERSION_PATTERN.test(version))
    throw new InvalidDaemonVersionError(version);
  return version;
}

function resolveDaemonRuntime(env, defaults) {
  const cliOverride = env[CODEX_LSP_DAEMON_CLI];
  const versionOverride = env[CODEX_LSP_DAEMON_VERSION];
  const hasCliOverride = cliOverride !== undefined;
  const hasVersionOverride = versionOverride !== undefined;
  if (hasCliOverride !== hasVersionOverride) {
    throw new InvalidRuntimeOverrideError("paired_values_required", `${CODEX_LSP_DAEMON_CLI} and ${CODEX_LSP_DAEMON_VERSION} must be set together`);
  }
  if (!hasCliOverride || !hasVersionOverride) {
    if (!isAbsolute(defaults.cliPath)) {
      throw new InvalidRuntimeOverrideError("packaged_cli_must_be_absolute", "Packaged LSP daemon CLI path must be absolute");
    }
    return { cliPath: defaults.cliPath, version: validateDaemonVersion(defaults.version) };
  }
  if (!isAbsolute(cliOverride)) {
    throw new InvalidRuntimeOverrideError("cli_must_be_absolute", `${CODEX_LSP_DAEMON_CLI} must be an absolute path to an existing regular file`);
  }
  let cliStats;
  try {
    cliStats = statSync(cliOverride);
  } catch (error) {
    if (!(error instanceof Error))
      throw error;
    throw new InvalidRuntimeOverrideError("cli_not_found", `${CODEX_LSP_DAEMON_CLI} must name an existing regular file`);
  }
  if (!cliStats.isFile()) {
    throw new InvalidRuntimeOverrideError("cli_not_file", `${CODEX_LSP_DAEMON_CLI} must name an existing regular file`);
  }
  return { cliPath: cliOverride, version: validateDaemonVersion(versionOverride) };
}

const MAX_SOCKET_PATH_LENGTH = 100;

class InvalidDaemonDirectoryError extends Error {
  constructor(directory) {
    super(`${CODEX_LSP_DAEMON_DIR} must be an absolute path`);
    this.code = "invalid_daemon_directory";
    this.name = "InvalidDaemonDirectoryError";
    this.directory = directory;
  }
}

function packagedRuntimeDefaults() {
  return {
    cliPath: fileURLToPath(new URL("../cli.js", import.meta.url)),
    version: validateDaemonVersion(manifest.version)
  };
}

function daemonBaseDir(env = process.env, platform = defaultDaemonPlatform()) {
  const override = env[CODEX_LSP_DAEMON_DIR];
  if (override !== undefined) {
    if (!platform.path.isAbsolute(override))
      throw new InvalidDaemonDirectoryError(override);
    return platform.path.resolve(override);
  }
  return platform.path.resolve(platform.path.join(platform.homedir(), ".codex", "lsp-daemon"));
}

function daemonPaths(env = process.env, runtimeDefaults = packagedRuntimeDefaults(), platform = defaultDaemonPlatform()) {
  const runtime = resolveDaemonRuntime(env, runtimeDefaults);
  const baseDir = daemonBaseDir(env, platform);
  const dir = platform.path.resolve(platform.path.join(baseDir, `v${runtime.version}`));
  return {
    version: runtime.version,
    cliPath: runtime.cliPath,
    dir,
    socket: resolveSocketPath(dir, runtime.version, platform),
    lock: platform.path.join(dir, "daemon.lock"),
    pid: platform.path.join(dir, "daemon.pid"),
    auth: platform.path.join(dir, "daemon.auth"),
    endpoint: platform.path.join(dir, "daemon.endpoint"),
    owner: platform.path.join(dir, "daemon.owner"),
    log: platform.path.join(dir, "daemon.log")
  };
}

function defaultDaemonPlatform() {
  return {
    platform: process.platform,
    homedir: homedir,
    tmpdir: tmpdir,
    getuid: () => typeof process.getuid === "function" ? process.getuid() : undefined,
    username: () => userInfo().username,
    path
  };
}

function resolveSocketPath(dir, version, platform) {
  const canonicalVersionDir = platform.path.resolve(dir);
  if (platform.platform === "win32") {
    const currentUserDiscriminator = `${platform.getuid() ?? "win"}:${platform.username()}:${platform.path.resolve(platform.homedir())}`;
    const digest = shortDigest(`${canonicalVersionDir}\x00${currentUserDiscriminator}`);
    return `\\\\.\\pipe\\codex-lsp-${version}-${digest}`;
  }
  const natural = platform.path.join(canonicalVersionDir, "daemon.sock");
  if (natural.length < MAX_SOCKET_PATH_LENGTH)
    return natural;
  return platform.path.join(platform.tmpdir(), `codex-lsp-${version}-${shortDigest(canonicalVersionDir)}`, "daemon.sock");
}

function shortDigest(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

export { daemonPaths, CODEX_LSP_DAEMON_DIR };
