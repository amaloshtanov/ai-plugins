import { awaitWithSignal } from "../deadline.js";
import { reportBestEffortCleanupError, LspClientRespawnBudgetExceededError } from "./errors.js";
import {
  IDLE_TIMEOUT_MS,
  INIT_TIMEOUT_MS,
  MAX_RESIDENT_CLIENTS,
  REAPER_INTERVAL_MS,
  CLIENT_RESPAWN_RETRY_LIMIT,
  CLIENT_RESPAWN_COOLDOWN_MS
} from "./timers.js";
import { LspClient } from "./client.js";
import { canonicalizeExistingOrNearestAncestor } from "../context.js";

import { createHash } from "node:crypto";

function installProcessSignalCleanup(cleanup) {
  const signals = process.platform === "win32" ? ["SIGINT", "SIGTERM", "SIGBREAK"] : ["SIGINT", "SIGTERM"];
  const handler = () => {
    cleanup().catch((error) => {
      reportBestEffortCleanupError("signal cleanup", error);
    });
  };
  for (const signal of signals) {
    process.on(signal, handler);
  }
  return () => {
    for (const signal of signals) {
      process.removeListener(signal, handler);
    }
  };
}

async function stopClientBestEffort(client) {
  try {
    await client.stop();
  } catch (error) {
    reportBestEffortCleanupError("client stop", error);
  }
}

class LspManager {
  constructor(options = {}) {
    this.clients = new Map;
    this.pendingStops = new Map;
    this.respawnBudgets = new Map;
    this.reaperHandle = null;
    this.signalDisposer = null;
    this.disposed = false;
    this.idleTimeoutMs = options.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
    this.initTimeoutMs = options.initTimeoutMs ?? INIT_TIMEOUT_MS;
    this.maxResidentClients = options.maxResidentClients ?? MAX_RESIDENT_CLIENTS;
    this.reaperIntervalMs = options.reaperIntervalMs ?? REAPER_INTERVAL_MS;
    this.clientFactory = options.clientFactory ?? ((root, server) => new LspClient(root, server));
    this.now = options.now ?? (() => Date.now());
    this.startReaper();
    this.signalDisposer = installProcessSignalCleanup(() => this.stopAll());
  }
  startReaper() {
    if (this.reaperHandle)
      return;
    this.reaperHandle = setInterval(() => {
      this.reapStale();
    }, this.reaperIntervalMs);
    if (typeof this.reaperHandle.unref === "function") {
      this.reaperHandle.unref();
    }
  }
  getKey(root, server) {
    // Разные профили и изменения настроек не должны переиспользовать старый процесс.
    const fingerprint = createHash("sha256").update(JSON.stringify(server)).digest("hex");
    return JSON.stringify([root, server.id, fingerprint]);
  }
  tombstoneStop(key, client) {
    const stop = stopClientBestEffort(client);
    this.pendingStops.set(key, stop);
    stop.finally(() => {
      if (this.pendingStops.get(key) === stop) {
        this.pendingStops.delete(key);
      }
    });
    return stop;
  }
  recordDeadGeneration(key) {
    let budget = this.respawnBudgets.get(key);
    if (budget === undefined) {
      budget = { deadGenerations: 0, exhaustedAt: null };
      this.respawnBudgets.set(key, budget);
    }
    budget.deadGenerations += 1;
  }
  markHealthyGeneration(key) {
    this.respawnBudgets.delete(key);
  }
  ensureRespawnAllowed(key, root, serverId) {
    const budget = this.respawnBudgets.get(key);
    if (budget === undefined || budget.deadGenerations < CLIENT_RESPAWN_RETRY_LIMIT)
      return;
    if (budget.exhaustedAt === null) {
      budget.exhaustedAt = this.now();
      throw new LspClientRespawnBudgetExceededError(serverId, root, CLIENT_RESPAWN_RETRY_LIMIT);
    }
    if (this.now() - budget.exhaustedAt < CLIENT_RESPAWN_COOLDOWN_MS) {
      throw new LspClientRespawnBudgetExceededError(serverId, root, CLIENT_RESPAWN_RETRY_LIMIT);
    }
    budget.deadGenerations = 0;
    budget.exhaustedAt = null;
  }
  reapStale() {
    const t = this.now();
    for (const [key, managed] of this.clients) {
      if (managed.isInitializing && managed.initializingSince !== null && t - managed.initializingSince > this.initTimeoutMs) {
        this.clients.delete(key);
        this.tombstoneStop(key, managed.client);
        continue;
      }
      if (!managed.isInitializing && managed.refCount === 0 && managed.pendingWaiters === 0 && t - managed.lastUsedAt > this.idleTimeoutMs) {
        this.clients.delete(key);
        this.tombstoneStop(key, managed.client);
      }
    }
  }
  evictForAdmission() {
    while (this.clients.size >= this.maxResidentClients) {
      const victim = this.leastRecentlyUsedIdleClient();
      if (!victim)
        return;
      this.clients.delete(victim.key);
      this.tombstoneStop(victim.key, victim.managed.client);
    }
  }
  leastRecentlyUsedIdleClient() {
    let candidate = null;
    for (const [key, managed] of this.clients) {
      if (managed.refCount > 0 || managed.pendingWaiters > 0 || managed.isInitializing)
        continue;
      if (candidate === null || managed.lastUsedAt < candidate.managed.lastUsedAt) {
        candidate = { key, managed };
      }
    }
    return candidate;
  }
  async getClient(root, server, signal) {
    if (this.disposed) {
      throw new Error("LspManager has been disposed");
    }
    signal?.throwIfAborted();
    const key = this.getKey(root, server);
    for (;; ) {
      const pendingStop = this.pendingStops.get(key);
      if (pendingStop === undefined)
        break;
      await awaitWithSignal(pendingStop, signal);
      signal?.throwIfAborted();
    }
    if (this.disposed) {
      throw new Error("LspManager has been disposed");
    }
    let managed = this.clients.get(key);
    if (managed) {
      const t = this.now();
      if (managed.isInitializing && managed.initializingSince !== null && t - managed.initializingSince > this.initTimeoutMs) {
        this.clients.delete(key);
        await this.tombstoneStop(key, managed.client);
        managed = undefined;
      }
    }
    signal?.throwIfAborted();
    if (!managed) managed = this.startClient(key, root, server);
    // Время ожидания принадлежит запросу, а запуск сервера — всему пулу.
    if (managed.initPromise) {
      managed.pendingWaiters++;
      try {
        await awaitWithSignal(managed.initPromise, signal);
      } finally {
        managed.pendingWaiters--;
      }
    }
    signal?.throwIfAborted();
    if (this.clients.get(key) !== managed)
      return this.getClient(root, server, signal);
    if (!managed.client.isAlive()) {
      this.recordDeadGeneration(key);
      this.clients.delete(key);
      await this.tombstoneStop(key, managed.client);
      return this.getClient(root, server, signal);
    }
    this.markHealthyGeneration(key);
    managed.refCount++;
    managed.lastUsedAt = this.now();
    return managed.client;
  }
  releaseClient(root, server) {
    const key = this.getKey(root, server);
    const managed = this.clients.get(key);
    if (managed && managed.refCount > 0) {
      managed.refCount--;
      managed.lastUsedAt = this.now();
    }
  }
  invalidateClient(root, server, client) {
    const key = this.getKey(root, server);
    const managed = this.clients.get(key);
    if (!managed)
      return;
    if (client && managed.client !== client)
      return;
    this.clients.delete(key);
    this.tombstoneStop(key, managed.client);
  }
  startClient(key, root, server) {
    this.evictForAdmission();
    this.ensureRespawnAllowed(key, root, server.id);
    const client = this.clientFactory(root, server);
    const initStartedAt = this.now();
    const initPromise = (async () => {
      await client.start();
      await client.initialize();
    })();
    const managed = {
      client,
      refCount: 0,
      pendingWaiters: 0,
      lastUsedAt: initStartedAt,
      initPromise,
      isInitializing: true,
      initializingSince: initStartedAt
    };
    this.clients.set(key, managed);
    initPromise.then(() => {
      managed.isInitializing = false;
      managed.initializingSince = null;
      managed.initPromise = null;
      managed.lastUsedAt = this.now();
    }, () => {
      if (this.clients.get(key) === managed) {
        this.clients.delete(key);
      }
      this.tombstoneStop(key, client);
    });
    return managed;
  }
  isServerInitializing(root, server) {
    const managed = this.clients.get(this.getKey(root, server));
    return managed?.isInitializing ?? false;
  }
  getSnapshot() {
    const snapshots = [];
    for (const [key, managed] of this.clients) {
      const [root, serverId] = JSON.parse(key);
      snapshots.push({
        root,
        serverId,
        refCount: managed.refCount,
        pendingWaiters: managed.pendingWaiters,
        lastUsedAt: managed.lastUsedAt,
        isInitializing: managed.isInitializing,
        alive: managed.client.isAlive(),
        command: managed.client.command()
      });
    }
    return snapshots;
  }
  hasClient(root, server) {
    return this.clients.has(this.getKey(root, server));
  }
  async closeFiles(paths) {
    // Удалённый файл мог быть открыт через ссылку на каталог или несколькими клиентами.
    const files = new Set(paths.map(canonicalizeExistingOrNearestAncestor));
    const pending = [];
    for (const { client } of this.clients.values()) {
      for (const file of files) pending.push(client.documents.closeFile(file));
    }
    await Promise.all(pending);
  }
  clientCount() {
    return this.clients.size;
  }
  async stopAll() {
    this.disposed = true;
    if (this.reaperHandle) {
      clearInterval(this.reaperHandle);
      this.reaperHandle = null;
    }
    if (this.signalDisposer) {
      this.signalDisposer();
      this.signalDisposer = null;
    }
    const stopPromises = [];
    for (const managed of this.clients.values()) {
      stopPromises.push(stopClientBestEffort(managed.client));
    }
    const tombstonedStops = [...this.pendingStops.values()];
    this.clients.clear();
    this.respawnBudgets.clear();
    await Promise.allSettled([...stopPromises, ...tombstonedStops]);
    this.pendingStops.clear();
  }
}

let _defaultInstance = null;

function getLspManager() {
  if (!_defaultInstance) {
    _defaultInstance = new LspManager;
  }
  return _defaultInstance;
}

async function disposeDefaultLspManager() {
  if (_defaultInstance) {
    const m = _defaultInstance;
    _defaultInstance = null;
    await m.stopAll();
  }
}

export { getLspManager, disposeDefaultLspManager };
