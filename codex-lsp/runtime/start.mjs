#!/usr/bin/env node

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const componentsRoot = dirname(fileURLToPath(import.meta.url));
const pluginRoot = dirname(componentsRoot);
const pluginIdentity = createHash("sha256").update(pluginRoot).digest("hex").slice(0, 16);
const runtimeRoot = resolveRuntimeRoot();
process.env.CODEX_LSP_DAEMON_DIR = join(runtimeRoot, "lsp-daemon");

// Codex запускает MCP из кеша плагина. Хуки уже работают в каталоге задачи.
if (process.argv[2] === "mcp" && resolve(process.cwd()) === pluginRoot) {
  const workspace = process.env.LSP_TOOLS_MCP_CWD || process.env.PWD;
  if (workspace && isAbsolute(workspace) && existsSync(workspace)) process.chdir(workspace);
}

await import("./cli.js");

function resolveRuntimeRoot() {
	const explicit = process.env.CODEX_LSP_RUNTIME_DIR?.trim();
	if (explicit) return resolve(explicit);

	const codexHome = process.env.CODEX_HOME?.trim();
	if (codexHome) return join(resolve(codexHome), "lsp-runtime", `codex-lsp-${pluginIdentity}`);

	const xdgCacheHome = process.env.XDG_CACHE_HOME?.trim();
	if (xdgCacheHome) return join(resolve(xdgCacheHome), `codex-lsp-${pluginIdentity}`);

	const home = process.env.HOME?.trim();
	if (home) return join(resolve(home), ".cache", `codex-lsp-${pluginIdentity}`);

	throw new Error("Cannot determine a writable runtime cache; set CODEX_LSP_RUNTIME_DIR");
}
