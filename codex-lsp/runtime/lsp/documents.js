import { resolve } from "node:path";
import { realpathSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { getLanguageId } from "./language.js";

import { effectiveExtension } from "../catalog.js";

const WATCHED_FILE_BATCH_SIZE = 128;

const DEFAULT_VERSIONLESS_PUBLISH_QUIESCENCE_MS = 250;

function canonicalPath(filePath) {
  const absolute = resolve(filePath);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

function normalizeDocumentUri(uri) {
  let decoded = uri;
  try {
    decoded = decodeURIComponent(uri);
  } catch {
    decoded = uri;
  }
  if (process.platform !== "win32")
    return decoded;
  return decoded.replace(/^(file:\/\/\/)([a-z]):/, (_match, prefix, drive) => `${prefix}${drive.toUpperCase()}:`);
}

class WorkspaceDocumentState {
  constructor(sendNotification, clearDiagnostics, options = {}) {
    this.sendNotification = sendNotification;
    this.languageId = options.languageId;
    this.incrementalSync = options.incrementalSync ?? (() => false);
    this.clearDiagnostics = clearDiagnostics;
    this.openDocuments = new Map;
    this.openByUri = new Map;
    this.openPromises = new Map;
    this.openVersion = 1;
    this.timerProvider = options.timerProvider ?? {
      now: options.now ?? (() => Date.now()),
      setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
      clearTimeout: (handle) => clearTimeout(handle)
    };
    this.now = () => this.timerProvider.now();
    this.versionlessPublishQuiescenceMs = options.versionlessPublishQuiescenceMs ?? DEFAULT_VERSIONLESS_PUBLISH_QUIESCENCE_MS;
  }
  async openFile(filePath) {
    const path = canonicalPath(filePath);
    const existingOpen = this.openPromises.get(path);
    if (existingOpen) {
      await existingOpen;
      return this.openFile(path);
    }
    const text = readFileSync(path, "utf-8");
    const existing = this.openDocuments.get(path);
    if (!existing)
      return this.openDocumentSingleFlight(path, text);
    if (existing.text === text)
      return;
    await this.changeDocument(existing, text);
  }
  async closeFile(path) {
    const state = this.openDocuments.get(path);
    if (!state) return;
    // Поздний ответ по закрытому URI не должен совпасть с версией нового документа.
    this.openVersion = Math.max(this.openVersion, state.version + 1);
    this.openDocuments.delete(path);
    this.openByUri.delete(normalizeDocumentUri(state.uri));
    this.clearDiagnostics(state.uri);
    this.notifyWaiters(state);
    await this.sendNotification("textDocument/didClose", { textDocument: { uri: state.uri } });
  }
  captureOpenDocuments() {
    const snapshots = new Map();
    for (const [path, { text, version }] of this.openDocuments) {
      snapshots.set(path, { text, version });
    }
    return snapshots;
  }
  getText(filePath) {
    const state = this.openDocuments.get(canonicalPath(filePath));
    if (!state) throw new Error("Document is not open: " + filePath);
    return state.text;
  }
  getVersion(filePath) {
    return this.openDocuments.get(canonicalPath(filePath))?.version;
  }
  getStoredDiagnostics(uri) {
    const state = this.openByUri.get(normalizeDocumentUri(uri));
    if (!state)
      return [];
    return state.lastPublish?.diagnostics ?? state.pullCache?.diagnostics ?? [];
  }
  captureDiagnosticSnapshot(filePath) {
    const state = this.openDocuments.get(canonicalPath(filePath));
    if (!state)
      return null;
    return {
      path: state.path,
      uri: state.uri,
      version: state.version,
      documentGeneration: state.generation,
      publishGeneration: state.publishGeneration
    };
  }
  isCurrentSnapshot(snapshot) {
    const state = this.openDocuments.get(snapshot.path);
    return state !== undefined && state.uri === snapshot.uri && state.version === snapshot.version && state.generation === snapshot.documentGeneration;
  }
  getPullCache(snapshot) {
    const state = this.openByUri.get(normalizeDocumentUri(snapshot.uri));
    if (!state?.pullCache || state.pullCache.documentVersion !== snapshot.version)
      return null;
    return state.pullCache;
  }
  recordPullDiagnostics(snapshot, report) {
    const state = this.openByUri.get(normalizeDocumentUri(snapshot.uri));
    if (!state)
      return;
    state.pullCache = {
      documentVersion: snapshot.version,
      diagnostics: [...report.diagnostics],
      ...report.resultId === undefined ? {} : { resultId: report.resultId }
    };
  }
  recordPublishedDiagnostics(params) {
    const state = this.openByUri.get(normalizeDocumentUri(params.uri));
    if (!state || (params.version !== undefined && params.version !== state.version))
      return false;
    state.publishGeneration += 1;
    state.lastPublish = {
      diagnostics: [...params.diagnostics],
      publishGeneration: state.publishGeneration,
      documentGenerationAtArrival: state.generation,
      arrivedAt: this.now(),
      ...params.version === undefined ? {} : { version: params.version }
    };
    this.notifyWaiters(state);
    return true;
  }
  resolvePushDiagnostics(snapshot) {
    const state = this.openByUri.get(normalizeDocumentUri(snapshot.uri));
    if (!state?.lastPublish)
      return { status: "missing" };
    const publish = state.lastPublish;
    if (publish.version !== undefined) {
      return publish.version === snapshot.version ? { status: "ready", diagnostics: publish.diagnostics } : { status: "missing" };
    }
    if (publish.documentGenerationAtArrival < snapshot.documentGeneration)
      return { status: "missing" };
    const readyAt = publish.arrivedAt + this.versionlessPublishQuiescenceMs;
    const waitMs = Math.max(0, readyAt - this.now());
    return waitMs === 0 ? { status: "ready", diagnostics: publish.diagnostics } : { status: "wait", waitMs };
  }
  waitForDiagnosticsActivity(snapshot, timeoutMs) {
    const state = this.openByUri.get(normalizeDocumentUri(snapshot.uri));
    if (!state || timeoutMs <= 0)
      return Promise.resolve();
    if (state.publishGeneration !== snapshot.publishGeneration)
      return Promise.resolve();
    return new Promise((resolveActivity) => {
      let settled = false;
      const finish = () => {
        if (settled)
          return;
        settled = true;
        this.timerProvider.clearTimeout(timer);
        state.waiters.delete(finish);
        resolveActivity();
      };
      const timer = this.timerProvider.setTimeout(finish, timeoutMs);
      if (typeof timer.unref === "function")
        timer.unref();
      state.waiters.add(finish);
    });
  }
  validateVersions(operations) {
    const versions = new Map([...this.openDocuments].map(([path, state]) => [path, state.version]));
    for (const operation of operations) {
      const current = versions.get(operation.path);
      if (operation.documentVersion !== null && current !== operation.documentVersion) {
        const observed = current === undefined ? "closed document" : "open document version " + current;
        return {
          changeIndex: operation.changeIndex,
          message: "document version " + operation.documentVersion + " does not match " + observed + " for " + operation.path
        };
      }
      if (current !== undefined) versions.set(operation.path, current + 1);
    }
    return null;
  }
  async synchronize(delta) {
    const watched = [];
    for (const mutation of delta.operations)
      await this.synchronizeMutation(mutation, watched);
    for (let index = 0;index < watched.length; index += WATCHED_FILE_BATCH_SIZE) {
      await this.sendNotification("workspace/didChangeWatchedFiles", {
        changes: watched.slice(index, index + WATCHED_FILE_BATCH_SIZE)
      });
    }
  }
  async synchronizeMutation(mutation, watched) {
    const state = this.openDocuments.get(mutation.path);
    if (state)
      await this.changeDocument(state, mutation.afterText);
    else
      watched.push({ uri: pathToFileURL(mutation.path).href, type: 2 });
  }
  async openDocumentSingleFlight(path, text) {
    const existing = this.openPromises.get(path);
    if (existing)
      return existing;
    const open = (async () => {
      const state = {
        path,
        uri: pathToFileURL(path).href,
        languageId: this.languageId ?? getLanguageId(effectiveExtension(path)),
        text,
        version: this.openVersion,
        generation: 1,
        publishGeneration: 0,
        waiters: new Set
      };
      this.openDocuments.set(path, state);
      this.openByUri.set(normalizeDocumentUri(state.uri), state);
      this.notifyWaiters(state);
      await this.sendNotification("textDocument/didOpen", {
        textDocument: { uri: state.uri, languageId: state.languageId, version: state.version, text }
      });
    })().finally(() => {
      this.openPromises.delete(path);
    });
    this.openPromises.set(path, open);
    return open;
  }
  async changeDocument(state, text) {
    const change = { text };
    if (this.incrementalSync()) {
      // Для Incremental диапазон замены относится к предыдущей версии документа.
      const lines = state.text.split(/\r\n|\r|\n/);
      change.range = {
        start: { line: 0, character: 0 },
        end: { line: lines.length - 1, character: lines.at(-1).length }
      };
    }
    state.text = text;
    state.version += 1;
    const version = state.version;
    state.generation += 1;
    this.clearDiagnostics(state.uri);
    this.notifyWaiters(state);
    await this.sendNotification("textDocument/didChange", {
      textDocument: { uri: state.uri, version },
      contentChanges: [change]
    });
    if (this.openDocuments.get(state.path) !== state || state.version !== version) return;
    await this.sendNotification("textDocument/didSave", { textDocument: { uri: state.uri }, text });
  }
  notifyWaiters(state) {
    for (const waiter of [...state.waiters])
      waiter();
  }
}

export { WorkspaceDocumentState };
