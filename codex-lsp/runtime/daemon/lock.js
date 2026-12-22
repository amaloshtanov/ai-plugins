import { readFileSync, mkdirSync, openSync, writeSync, closeSync, unlinkSync } from "node:fs";

import { dirname } from "node:path";

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0)
    return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error)
      return errorCode(error) === "EPERM";
    throw error;
  }
}

function readLockPid(lockPath) {
  try {
    const pid = Number.parseInt(readFileSync(lockPath, "utf8").trim(), 10);
    return Number.isInteger(pid) ? pid : null;
  } catch {
    return null;
  }
}

function tryAcquireLock(lockPath, ownerPid = process.pid) {
  mkdirSync(dirname(lockPath), { recursive: true });
  for (let attempt = 0;attempt < 2; attempt += 1) {
    const handle = writeLockFile(lockPath, ownerPid);
    if (handle)
      return handle;
    if (!reapStaleLock(lockPath))
      return null;
  }
  return null;
}

function writeLockFile(lockPath, ownerPid) {
  try {
    const fd = openSync(lockPath, "wx", 384);
    writeSync(fd, `${ownerPid}
`);
    closeSync(fd);
    return { release: () => unlinkQuietly(lockPath) };
  } catch (error) {
    if (errorCode(error) === "EEXIST")
      return null;
    throw error;
  }
}

function reapStaleLock(lockPath) {
  const pid = readLockPid(lockPath);
  if (pid !== null && isProcessAlive(pid))
    return false;
  unlinkQuietly(lockPath);
  return true;
}

function unlinkQuietly(path) {
  try {
    unlinkSync(path);
  } catch (error) {
    if (error instanceof Error)
      return;
    throw error;
  }
}

function errorCode(error) {
  if (!error || typeof error !== "object" || !("code" in error))
    return;
  const code = Reflect.get(error, "code");
  return typeof code === "string" ? code : undefined;
}

export { tryAcquireLock, unlinkQuietly, isProcessAlive, readLockPid };
