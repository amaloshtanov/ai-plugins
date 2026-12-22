import {
  acquireStartupLease,
  endpointIdentity,
  writeDaemonOwner,
  removeDaemonMetadataForOwner,
  DaemonStartupDeferredError
} from "./ownership.js";
import { pingDaemon } from "./start.js";
import { createServer } from "node:net";
import { createLineDecoder, encodeJsonLine } from "./socket.js";
import { chmodSync } from "node:fs";
import { reapStaleDaemonVersions } from "./reap.js";
import { disposeDefaultLspManager, getLspManager } from "../lsp/pool.js";
import { handleDaemonMessage } from "./routing.js";

import { setPrivateFileMode } from "./protocol.js";

const DEFAULT_IDLE_SHUTDOWN_MS = 30 * 60000;

const DEFAULT_IDLE_CHECK_INTERVAL_MS = 60000;

async function startDaemonServer(paths, options = {}) {
  const idleShutdownMs = options.idleShutdownMs ?? DEFAULT_IDLE_SHUTDOWN_MS;
  const idleCheckIntervalMs = options.idleCheckIntervalMs ?? DEFAULT_IDLE_CHECK_INTERVAL_MS;
  const lease = await acquireStartupLease(paths, (token) => pingDaemon(paths, token));
  const connections = new Set;
  let lastActiveAt = Date.now();
  const touch = () => {
    lastActiveAt = Date.now();
  };
  let routeOwner = lease.owner;
  const server = createServer((socket) => {
    connections.add(socket);
    const activeRequests = new Map;
    touch();
    const decoder = createLineDecoder((message) => {
      touch();
      respond(socket, message, lease.token, routeOwner, activeRequests);
    });
    socket.on("data", (chunk) => decoder.push(chunk));
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      for (const controller of activeRequests.values())
        controller.abort();
      activeRequests.clear();
      connections.delete(socket);
      touch();
    });
  });
  server.on("error", (error) => logServerError(error));
  let owner;
  try {
    await listen(server, paths.socket);
    if (process.platform !== "win32")
      chmodSync(paths.socket, 384);
    owner = { ...lease.owner, endpoint: endpointIdentity(paths.socket) };
    routeOwner = owner;
    writeDaemonOwner(paths, owner);
    await assertSelfProbe(paths, lease.token, owner);
  } catch (error) {
    lease.lock.release();
    throw error;
  }
  lease.lock.release();
  reapStaleDaemonVersions(paths).catch((error) => logServerError(error));
  let closed = false;
  const close = async () => {
    if (closed)
      return;
    closed = true;
    clearInterval(idleTimer);
    for (const socket of connections)
      socket.destroy();
    connections.clear();
    await closeServer(server);
    removeDaemonMetadataForOwner(paths, owner);
    await disposeDefaultLspManager();
  };
  const idleTimer = setInterval(() => {
    if (connections.size > 0)
      return;
    if (getLspManager().clientCount() > 0) {
      touch();
      return;
    }
    if (Date.now() - lastActiveAt < idleShutdownMs)
      return;
    if (options.onIdleShutdown) {
      options.onIdleShutdown();
      return;
    }
    close().then(() => process.exit(0));
  }, idleCheckIntervalMs);
  idleTimer.unref();
  installSignalHandlers(close);
  return { server, close };
}

async function respond(socket, message, token, owner, activeRequests) {
  try {
    const response = await handleDaemonMessage(message, { token, owner, activeRequests });
    if (response && socket.writable)
      socket.write(encodeJsonLine(response));
  } catch (error) {
    if (!(error instanceof Error))
      throw error;
    logServerError(error);
  }
}

async function assertSelfProbe(paths, token, owner) {
  setPrivateFileMode(paths.pid);
  setPrivateFileMode(paths.endpoint);
  setPrivateFileMode(paths.owner);
  const ping = await pingDaemon(paths, token);
  if (!ping || ping.nonce !== owner.nonce)
    throw new DaemonStartupDeferredError("self_probe_failed");
}

function listen(server, socketPath) {
  return new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once("error", onError);
    server.listen(socketPath, () => {
      server.removeListener("error", onError);
      resolve();
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

function installSignalHandlers(close) {
  const handler = () => {
    close().then(() => process.exit(0));
  };
  process.once("SIGTERM", handler);
  process.once("SIGINT", handler);
}

function logServerError(error) {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write(`[lsp-daemon] ${message}
`);
}

export { startDaemonServer };
