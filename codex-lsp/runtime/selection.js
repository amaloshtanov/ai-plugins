import { BUILTIN_SERVERS } from "./catalog.js";
import { getMergedServers, projectConfigPathsFor } from "./config.js";
import { resolveServerBinary, withHostJsRuntime, isServerInstalled } from "./executables.js";

import { findWorkspaceRoot, resolveTargetPath } from "./lsp/workspace.js";
import { contextCwd, lspRequestContext, isPathInside } from "./context.js";

function withResolvedCommand(command, binaryPath) {
  return [binaryPath, ...command.slice(1)];
}

function usesBuiltinCommand(id, command) {
  const builtin = BUILTIN_SERVERS[id]?.command;
  return builtin !== undefined && builtin.length === command.length && builtin.every((part, index) => part === command[index]);
}

function findServerForExtension(ext, directory = contextCwd(), root = findWorkspaceRoot(resolveTargetPath(directory))) {
  const { cwd, searchPath } = lspRequestContext();
  const servers = getMergedServers(root);
  const localDirectory = isPathInside(root, directory) ? directory : undefined;
  let missing;
  for (const server of servers) {
    if (!server.extensions.includes(ext)) continue;
    const env = { PATH: searchPath, ...server.env };
    const binary = resolveServerBinary(server.command, localDirectory, {
      root,
      pathEnv: env.PATH,
      commandBase: cwd
    });
    if (binary) {
      let command = withResolvedCommand(server.command, binary);
      if (usesBuiltinCommand(server.id, server.command)) {
        command = withHostJsRuntime(server.id, command);
      }
      return { status: "found", server: { ...server, command, env } };
    }
    const standard = usesBuiltinCommand(server.id, server.command);
    const installHint = standard ? BUILTIN_SERVERS[server.id].installHint : undefined;
    const unavailable = { status: "not_installed", server, installHint };
    if (server.explicitCommand) return unavailable;
    missing ??= unavailable;
  }
  return missing ?? { status: "not_configured", extension: ext, projectConfigPaths: projectConfigPathsFor(root), availableServers: servers.map(server => server.id) };
}

function getAllServers() {
  const disabled = new Set();
  const workingDirectory = contextCwd();
  const servers = getMergedServers(workingDirectory, disabled);
  const result = [];
  const seen = new Set;
  for (const server of servers) {
    if (seen.has(server.id))
      continue;
    result.push({
      id: server.id,
      installed: isServerInstalled(server.command, workingDirectory, { pathEnv: server.env?.PATH ?? lspRequestContext().searchPath }),
      extensions: server.extensions,
      disabled: false,
      source: server.source,
      priority: server.priority
    });
    seen.add(server.id);
  }
  for (const id of disabled) {
    if (seen.has(id))
      continue;
    const builtin = Object.hasOwn(BUILTIN_SERVERS, id) ? BUILTIN_SERVERS[id] : undefined;
    result.push({
      id,
      installed: builtin ? isServerInstalled(builtin.command, workingDirectory, { pathEnv: lspRequestContext().searchPath }) : false,
      extensions: builtin?.extensions ?? [],
      disabled: true,
      source: "disabled",
      priority: 0
    });
  }
  return result;
}

export { findServerForExtension, getAllServers };
