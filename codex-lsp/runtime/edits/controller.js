import { isPlainRecord } from "../record.js";
import { workspaceApplyEditConcurrentFailureReason } from "./failure.js";
import { fingerprintWorkspaceEdit, planWorkspaceEdit } from "./plan.js";

import { commitWorkspaceEditPlan } from "./commit.js";

function failure(message, failedChange, base) {
  return {
    success: false,
    filesModified: base?.filesModified ?? [],
    totalEdits: base?.totalEdits ?? 0,
    errors: [message],
    ...failedChange === undefined ? {} : { failedChange },
    ...base?.lateAbort ? { lateAbort: true } : {}
  };
}

function responseFor(result) {
  if (result.success)
    return { applied: true };
  return {
    applied: false,
    failureReason: result.errors[0] ?? "workspace edit failed",
    ...result.failedChange === undefined ? {} : { failedChange: result.failedChange }
  };
}

class WorkspaceMutationController {
  constructor(workspaceRoot, documents) {
    this.workspaceRoot = workspaceRoot;
    this.documents = documents;
    this.activeLease = null;
    this.nextLeaseId = 1;
  }
  setIo(io) {
    this.io = io;
  }
  acquire(signal) {
    if (this.activeLease)
      return { success: false, result: failure("workspace mutation is already in progress") };
    if (signal?.aborted)
      return { success: false, result: failure("cancelled before mutating request") };
    const lease = {
      id: this.nextLeaseId,
      preview: true,
      documents: this.documents.captureOpenDocuments(),
      phase: "idle",
      ...signal === undefined ? {} : { signal }
    };
    this.nextLeaseId += 1;
    this.activeLease = lease;
    return { success: true, lease };
  }
  release(lease) {
    if (this.activeLease?.id !== lease.id)
      return;
    this.activeLease.phase = "sealed";
    this.activeLease = null;
  }
  isBeforeCommit(lease) {
    return this.activeLease?.id === lease.id && (lease.preview || lease.phase === "idle");
  }
  async handleApplyEdit(params) {
    const lease = this.activeLease;
    if (!lease)
      return { applied: false, failureReason: "workspace/applyEdit requires an active workspace mutation" };
    if (lease.phase !== "idle") {
      return {
        applied: false,
        failureReason: workspaceApplyEditConcurrentFailureReason(lease.phase === "applying" ? "applying" : "settled")
      };
    }
    const edit = isPlainRecord(params) ? params.edit : undefined;
    if (lease.preview) {
      // Не подтверждаем запись, которой ещё не было. Некоторые серверы
      // возвращают null и присылают весь набор только через applyEdit.
      lease.previewRequest = { edit };
      lease.phase = "settled";
      return { applied: false, failureReason: "Rename preview only. No changes applied." };
    }
    lease.phase = "applying";
    lease.applyCompletion = new Promise((resolve) => {
      lease.resolveApply = resolve;
    });
    const record = edit === undefined ? { fingerprint: null, result: failure("workspace/applyEdit params.edit is required", 0) } : await this.applyEdit(edit, lease);
    lease.serverApply = record;
    lease.phase = "settled";
    lease.resolveApply?.();
    return responseFor(record.result);
  }
  async prepareRepeat(lease, edit) {
    lease.phase = "sealed";
    const preview = lease.previewRequest ? lease.previewRequest.edit : edit;
    if (!preview) return failure("No edit provided");
    const planned = planWorkspaceEdit(preview, this.workspaceRoot);
    if (!planned.success) return planned.result;
    const { plan } = planned;
    if (lease.previewRequest && edit) {
      const other = fingerprintWorkspaceEdit(edit, this.workspaceRoot);
      if (!other.success || other.fingerprint !== plan.fingerprint)
        return failure("rename preview conflicts with workspace/applyEdit");
    }
    const targets = new Map();
    for (const [path, index] of plan.firstChangeByPath) {
      lease.signal?.throwIfAborted();
      const text = plan.snapshots.get(path).content;
      const initial = lease.documents.get(path);
      if (!initial) await this.documents.openFile(path);
      const version = initial?.version ?? this.documents.getVersion(path);
      if ((initial && initial.text !== text) || this.documents.getText(path) !== text ||
          this.documents.getVersion(path) !== version)
        return failure("File changed during rename: " + path, index);
      targets.set(path, { text, version });
    }
    lease.targets = targets;
    lease.preview = false;
    lease.phase = "idle";
    return null;
  }
  async reconcileRename(leaseToken, edit) {
    const lease = this.requireActiveLease(leaseToken);
    if (!lease)
      return { edit, apply: failure("workspace mutation lease ended before rename reconciliation") };
    if (lease.phase === "applying")
      await lease.applyCompletion;
    if (lease.serverApply)
      return this.reconcileServerApply(lease.serverApply, edit);
    lease.phase = "sealed";
    if (!edit)
      return { edit, apply: failure("No edit provided") };
    const applied = await this.applyEdit(edit, lease);
    return { edit, apply: applied.result };
  }
  reconcileServerApply(record, edit) {
    if (!edit)
      return { edit, apply: record.result };
    const fingerprint = fingerprintWorkspaceEdit(edit, this.workspaceRoot);
    if (fingerprint.success && record.fingerprint !== null && fingerprint.fingerprint === record.fingerprint) {
      return { edit, apply: record.result };
    }
    return {
      edit,
      apply: failure("rename result conflicts with server-applied workspace edit", 0, record.result)
    };
  }
  async applyEdit(edit, lease) {
    const planned = planWorkspaceEdit(edit, this.workspaceRoot);
    if (!planned.success)
      return { fingerprint: null, result: planned.result };
    const { firstChangeByPath, snapshots } = planned.plan;
    if (firstChangeByPath.size !== lease.targets.size)
      return { fingerprint: null, result: failure("Target files changed during rename") };
    for (const [path, index] of firstChangeByPath) {
      const initial = lease.targets.get(path);
      if (!initial)
        return { fingerprint: null, result: failure("Unexpected rename target: " + path, index) };
      if (initial.text !== snapshots.get(path).content || initial.version !== this.documents.getVersion(path))
        return { fingerprint: null, result: failure("File changed during rename: " + path, index) };
    }
    const versionFailure = this.documents.validateVersions(planned.plan.operations);
    if (versionFailure) {
      return {
        fingerprint: planned.plan.fingerprint,
        result: failure(versionFailure.message, versionFailure.changeIndex)
      };
    }
    const commit = commitWorkspaceEditPlan(planned.plan, {
      ...lease.signal === undefined ? {} : { signal: lease.signal },
      ...this.io === undefined ? {} : { io: this.io }
    });
    let result = commit.result;
    if (commit.delta.operations.length > 0) {
      try {
        await this.documents.synchronize(commit.delta);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result = failure(`document synchronization failed after filesystem commit: ${message}`, undefined, result);
      }
    }
    if (lease.signal?.aborted && !result.lateAbort)
      result = { ...result, lateAbort: true };
    return { fingerprint: planned.plan.fingerprint, result };
  }
  requireActiveLease(lease) {
    return this.activeLease?.id === lease.id ? this.activeLease : null;
  }
}

export { WorkspaceMutationController };
