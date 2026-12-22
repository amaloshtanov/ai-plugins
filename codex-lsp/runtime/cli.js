import { startDaemonServer } from "./daemon/server.js";
import { daemonPaths } from "./daemon/paths.js";
import { DaemonAlreadyRunningError, DaemonStartupDeferredError } from "./daemon/ownership.js";
import { argv, stderr } from "node:process";
import { callDiagnosticsViaDaemon, closeFilesViaDaemon, currentRequestContext } from "./daemon/client.js";

import { runMcpStdioProxy } from "./mcp/proxy.js";

async function runDaemon() {
  process.on("uncaughtException", (error) => logNonFatal("uncaughtException", error));
  process.on("unhandledRejection", (reason) => logNonFatal("unhandledRejection", reason));
  try {
    await startDaemonServer(daemonPaths());
  } catch (error) {
    if (error instanceof DaemonAlreadyRunningError)
      return;
    throw error;
  }
}

function logNonFatal(kind, error) {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write(`[lsp-daemon] ${kind}: ${message}
`);
}

async function main() {
  const [command = "mcp"] = argv.slice(2);
  if (command === "hook") {
    const { runHook } = await import("./hooks.js");
    await runHook(argv[3], (filePath, deadlineAt) => callDiagnosticsViaDaemon(filePath, { context: currentRequestContext(), deadlineAt }), closeFilesViaDaemon);
    return;
  }
  if (command === "daemon") {
    await runDaemon();
    return;
  }
  if (command === "mcp") {
    await runMcpStdioProxy();
    return;
  }
  stderr.write(`Usage: codex-lsp [mcp | daemon | hook post-tool-use | hook post-compact]
`);
  process.exitCode = 2;
}

main().catch((error) => {
  if (error instanceof DaemonStartupDeferredError) {
    stderr.write(`[lsp-daemon] startup deferred: ${error.reason}
`);
  } else {
    stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}
`);
  }
  process.exitCode = 1;
});
