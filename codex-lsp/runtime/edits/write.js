import {
  closeSync,
  fchmodSync,
  openSync,
  lstatSync,
  readFileSync,
  writeFileSync,
  renameSync,
  unlinkSync
} from "node:fs";
import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";

export function readEditableText(filePath) {
  const bytes = readFileSync(filePath);
  if (!isUtf8(bytes))
    throw new Error("Cannot edit a file with invalid UTF-8: " + filePath);
  return bytes.toString("utf8");
}

export function writeAtomically(filePath, before, content, action) {
  const tempPath = join(dirname(filePath), ".codex-lsp-" + randomUUID());
  const stats = lstatSync(filePath);
  if (!stats.isFile()) throw new Error("Expected a regular file: " + filePath);
  const permissions = stats.mode & 0o777;
  const fd = openSync(tempPath, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, content, "utf8");
      fchmodSync(fd, permissions);
    } finally {
      closeSync(fd);
    }
    if (readEditableText(filePath) !== before)
      throw new Error("File changed during " + action + ": " + filePath);
    renameSync(tempPath, filePath);
  } catch (error) {
    unlinkSync(tempPath);
    throw error;
  }
}
