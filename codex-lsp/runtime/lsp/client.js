import { LspClientConnection } from "./connection.js";
import { WorkspaceDocumentState } from "./documents.js";
import { WorkspaceMutationController } from "../edits/controller.js";
import { pathToFileURL } from "node:url";
import { LspRequestTimeoutError } from "./errors.js";

import { resolve } from "node:path";

const DIAGNOSTICS_FRESHNESS_TIMEOUT_MS = 3000;

const VERSIONLESS_PUBLISH_QUIESCENCE_MS = 250;

class LspClient extends LspClientConnection {
  constructor(root, server, options = {}) {
    super(root, server, options);
    this.diagnosticPullErrors = [];
    this.diagnosticsFreshnessTimeoutMs = options.diagnosticsFreshnessTimeoutMs ?? DIAGNOSTICS_FRESHNESS_TIMEOUT_MS;
    this.firstDiagnosticsTimeoutMs = options.diagnosticsFreshnessTimeoutMs ?? 6000;
    this.documents = new WorkspaceDocumentState((method, params) => this.sendNotification(method, params), (uri) => this.diagnosticsStore.delete(uri), {
      languageId: server.languageId,
      incrementalSync: () => this.incrementalSync,
      timerProvider: this.timerProvider,
      versionlessPublishQuiescenceMs: options.versionlessPublishQuiescenceMs ?? VERSIONLESS_PUBLISH_QUIESCENCE_MS
    });
    this.workspaceMutations = new WorkspaceMutationController(root, this.documents);
    this.setWorkspaceApplyEditHandler((params) => this.workspaceMutations.handleApplyEdit(params));
  }
  getDiagnosticPullErrors() {
    return this.diagnosticPullErrors;
  }
  async openFile(filePath) {
    const absPath = this.resolveWorkspacePath(filePath);
    await this.documents.openFile(absPath);
  }
  getOpenDocumentVersion(filePath) {
    return this.documents.getVersion(this.resolveWorkspacePath(filePath));
  }
  getStoredDiagnostics(uri) {
    return [...this.documents.getStoredDiagnostics(uri)];
  }
  setWorkspaceEditIo(io) {
    this.workspaceMutations.setIo(io);
  }
  handlePublishDiagnostics(params) {
    if (this.documents.recordPublishedDiagnostics(params))
      super.handlePublishDiagnostics(params);
  }
  async definition(filePath, line, character, signal) {
    const absPath = this.resolveWorkspacePath(filePath);
    await this.openFile(absPath);
    const options = signal === undefined ? {} : { signal };
    return this.sendRequest("textDocument/definition", {
      textDocument: { uri: pathToFileURL(absPath).href },
      position: { line: line - 1, character }
    }, options);
  }
  async references(filePath, line, character, includeDeclaration = true, signal) {
    const absPath = this.resolveWorkspacePath(filePath);
    await this.openFile(absPath);
    const options = signal === undefined ? {} : { signal };
    return this.sendRequest("textDocument/references", {
      textDocument: { uri: pathToFileURL(absPath).href },
      position: { line: line - 1, character },
      context: { includeDeclaration }
    }, options);
  }
  async documentSymbols(filePath, signal) {
    const absPath = this.resolveWorkspacePath(filePath);
    await this.openFile(absPath);
    const options = signal === undefined ? {} : { signal };
    return this.sendRequest("textDocument/documentSymbol", {
      textDocument: { uri: pathToFileURL(absPath).href }
    }, options);
  }
  async formatDocument(filePath, options, signal) {
    if (!this.isDocumentFormattingSupported())
      return null;
    const absPath = this.resolveWorkspacePath(filePath);
    await this.openFile(absPath);
    const requestOptions = signal === undefined ? {} : { signal };
    const before = this.documents.getText(absPath);
    const version = this.documents.getVersion(absPath);
    const edits = await this.sendRequest("textDocument/formatting", {
      textDocument: { uri: pathToFileURL(absPath).href },
      options
    }, requestOptions);
    if (version !== this.documents.getVersion(absPath))
      throw new Error("Document changed during formatting: " + absPath);
    return { before, edits: edits ?? [] };
  }
  async workspaceSymbols(query, signal) {
    const options = signal === undefined ? {} : { signal };
    return this.sendRequest("workspace/symbol", { query }, options);
  }
  isUnsupportedDiagnosticPullError(error) {
    if (!(error instanceof Error))
      return false;
    const code = "code" in error && typeof error.code === "number" ? error.code : undefined;
    if (code === -32601)
      return true;
    return /unsupported|not supported|method not found|unknown request/i.test(error.message);
  }
  freshnessTimeout(absPath, timeoutMs) {
    return {
      items: [],
      transientError: {
        kind: "freshness_timeout",
        message: `Timed out waiting for fresh diagnostics for ${absPath} within ${timeoutMs}ms.`
      }
    };
  }
  async diagnostics(filePath, signal) {
    signal?.throwIfAborted();
    const absPath = this.resolveWorkspacePath(filePath);
    const uri = pathToFileURL(absPath).href;
    await this.openFile(absPath);
    const firstPush = !this.isDiagnosticPullSupported() &&
      this.documents.captureDiagnosticSnapshot(absPath)?.publishGeneration === 0;
    const timeoutMs = firstPush ? this.firstDiagnosticsTimeoutMs : this.diagnosticsFreshnessTimeoutMs;
    const deadlineAt = this.timerProvider.now() + timeoutMs;
    for (;; ) {
      signal?.throwIfAborted();
      const snapshot = this.documents.captureDiagnosticSnapshot(absPath);
      if (!snapshot)
        return this.freshnessTimeout(absPath, timeoutMs);
      const push = this.documents.resolvePushDiagnostics(snapshot);
      if (push.status === "ready")
        return { items: [...push.diagnostics] };
      let pushFallbackOnly = !this.isDiagnosticPullSupported();
      if (!pushFallbackOnly) {
        const cached = this.documents.getPullCache(snapshot);
        try {
          const remainingMs = deadlineAt - this.timerProvider.now();
          if (remainingMs <= 0)
            return this.freshnessTimeout(absPath, timeoutMs);
          const result = await this.sendRequest("textDocument/diagnostic", {
            textDocument: { uri },
            ...this.diagnosticIdentifier === undefined ? {} : { identifier: this.diagnosticIdentifier },
            ...cached?.resultId === undefined ? {} : { previousResultId: cached.resultId }
          }, { timeoutMs: remainingMs, ...signal === undefined ? {} : { signal } });
          if (!this.documents.isCurrentSnapshot(snapshot))
            continue;
          // unchanged сохраняет сообщения, но сервер может сменить ID для следующего запроса.
          if (result.kind === "unchanged" && cached?.resultId === undefined)
            throw new Error("LSP returned unchanged without a previousResultId for " + absPath);
          const diagnostics = result.kind === "unchanged" ? cached.diagnostics : result.items ?? [];
          this.documents.recordPullDiagnostics(snapshot, { diagnostics, resultId: result.resultId });
          return { items: [...diagnostics] };
        } catch (error) {
          if (this.isUnsupportedDiagnosticPullError(error)) {
            this.setDiagnosticPullSupported(false);
            continue;
          } else if (error instanceof LspRequestTimeoutError) {
            pushFallbackOnly = true;
          } else {
            this.diagnosticPullErrors.push(error instanceof Error ? error : new Error(String(error)));
            throw error;
          }
        }
      }
      if (!pushFallbackOnly)
        continue;
      const remainingMs = deadlineAt - this.timerProvider.now();
      if (remainingMs <= 0) return this.freshnessTimeout(absPath, timeoutMs);
      const waitMs = push.status === "wait" ? Math.min(push.waitMs, remainingMs) : remainingMs;
      await waitForDiagnosticsActivity(this.documents.waitForDiagnosticsActivity(snapshot, waitMs), signal);
    }
  }
  async prepareRename(filePath, line, character, signal) {
    const absPath = this.resolveWorkspacePath(filePath);
    await this.openFile(absPath);
    const options = signal === undefined ? {} : { signal };
    return this.sendRequest("textDocument/prepareRename", {
      textDocument: { uri: pathToFileURL(absPath).href },
      position: { line: line - 1, character }
    }, options);
  }
  async rename(filePath, line, character, newName, signal) {
    const absPath = this.resolveWorkspacePath(filePath);
    await this.openFile(absPath);
    const acquired = this.workspaceMutations.acquire(signal);
    if (!acquired.success)
      return { edit: null, apply: acquired.result };
    const preCommitSignal = createPreCommitAbortSignal(signal, () => this.workspaceMutations.isBeforeCommit(acquired.lease));
    try {
      const renameParams = {
        textDocument: { uri: pathToFileURL(absPath).href },
        position: { line: line - 1, character },
        newName
      };
      const requestRename = () => this.sendRequest("textDocument/rename", renameParams,
        preCommitSignal ? { signal: preCommitSignal.signal } : {});
      const preview = await requestRename();
      const rejected = await this.workspaceMutations.prepareRepeat(acquired.lease, preview);
      if (rejected) return { edit: preview, apply: rejected };
      signal?.throwIfAborted();
      let edit;
      try {
        edit = await requestRename();
      } catch (error) {
        // Сервер мог уже записать правки через applyEdit и потерять ответ на rename.
        if (!acquired.lease.applyCompletion) throw error;
        return await this.workspaceMutations.reconcileRename(acquired.lease, null);
      }
      return await this.workspaceMutations.reconcileRename(acquired.lease, edit);
    } finally {
      preCommitSignal?.dispose();
      this.workspaceMutations.release(acquired.lease);
    }
  }
  resolveWorkspacePath(filePath) {
    return resolve(this.root, filePath);
  }
}

function waitForDiagnosticsActivity(wait, signal) {
  if (!signal)
    return wait;
  if (signal.aborted)
    return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    wait.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, (error) => {
      signal.removeEventListener("abort", onAbort);
      reject(error);
    });
  });
}

function createPreCommitAbortSignal(source, isBeforeCommit) {
  if (!source)
    return;
  const controller = new AbortController;
  const onAbort = () => {
    if (isBeforeCommit() && !controller.signal.aborted)
      controller.abort(preCommitAbortReason(source));
  };
  if (source.aborted)
    onAbort();
  else
    source.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    dispose: () => source.removeEventListener("abort", onAbort)
  };
}

function preCommitAbortReason(source) {
  const reason = source.reason;
  if (reason instanceof Error && reason.name !== "AbortError")
    return reason;
  return new Error("LSP request cancelled before workspace edit commit");
}

function abortError(signal) {
  const reason = signal.reason;
  if (reason instanceof Error)
    return reason;
  const error = new Error(typeof reason === "string" ? reason : "operation cancelled");
  error.name = "AbortError";
  return error;
}

export { LspClient };
