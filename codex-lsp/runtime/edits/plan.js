import { snapshotPath, canonicalWorkspaceRoot } from "./paths.js";
import { dirname } from "node:path";
import { failureResult, parseWorkspaceEdit } from "./parser.js";
import { canonicalFingerprint } from "./fingerprint.js";

import { simulateOperations } from "./simulation.js";

function snapshotOperations(operations, workspaceRoot) {
  const snapshots = new Map();
  for (const { path, changeIndex } of operations) {
    // Проверяем и родительские каталоги на случай подмены ссылкой перед записью.
    for (let current = path; !snapshots.has(current); current = dirname(current)) {
      try {
        snapshots.set(current, snapshotPath(current));
      } catch (error) {
        return { success: false, result: failureResult([{ changeIndex, message: error.message }]) };
      }
      if (current === workspaceRoot) break;
    }
  }
  return { success: true, snapshots };
}

function fingerprintWorkspaceEdit(edit, workspaceRoot) {
  const root = canonicalWorkspaceRoot(workspaceRoot);
  if (!root.success)
    return { success: false, result: failureResult([{ changeIndex: 0, message: root.error }]) };
  const parsed = parseWorkspaceEdit(edit, root.path);
  if (parsed.failures.length > 0)
    return { success: false, result: failureResult(parsed.failures) };
  return { success: true, fingerprint: canonicalFingerprint(parsed.operations) };
}

function planWorkspaceEdit(edit, workspaceRoot) {
  const root = canonicalWorkspaceRoot(workspaceRoot);
  if (!root.success)
    return { success: false, result: failureResult([{ changeIndex: 0, message: root.error }]) };
  const parsed = parseWorkspaceEdit(edit, root.path);
  if (parsed.failures.length > 0)
    return { success: false, result: failureResult(parsed.failures) };
  const captured = snapshotOperations(parsed.operations, root.path);
  if (!captured.success) return captured;
  const { snapshots } = captured;
  const simulated = simulateOperations(parsed.operations, snapshots);
  if (simulated.failures.length > 0)
    return { success: false, result: failureResult(simulated.failures) };
  const firstChangeByPath = new Map();
  const reportedPathByCanonical = new Map();
  for (const { path, reportedPath, changeIndex } of parsed.operations) {
    if (firstChangeByPath.has(path)) continue;
    firstChangeByPath.set(path, changeIndex);
    reportedPathByCanonical.set(path, reportedPath);
  }
  const plan = {
    workspaceRoot: root.path,
    operations: simulated.operations,
    snapshots,
    firstChangeByPath,
    reportedPathByCanonical,
    fingerprint: canonicalFingerprint(parsed.operations)
  };
  return { success: true, plan };
}

export { fingerprintWorkspaceEdit, planWorkspaceEdit };
