import {
  readFileSync,
  unlinkSync,
  openSync,
  writeSync,
  closeSync,
  mkdirSync,
  constants,
  fchmodSync,
  fstatSync,
  chmodSync,
  lstatSync
} from "node:fs";
import { isPlainRecord } from "../record.js";
import { dirname } from "node:path";

import { randomBytes, timingSafeEqual } from "node:crypto";

const CODEX_DAEMON_PROTOCOL_VERSION = 1;

const AUTH_ERROR_CODE = -32001;

const PROTOCOL_ERROR_CODE = -32002;

const AUTH_TOKEN_BYTES = 32;

class UnsafePrivateDirectoryError extends Error {
  constructor(path, reason) {
    super(`unsafe private directory ${path}: ${reason}`);
    this.path = path;
    this.reason = reason;
    this.name = "UnsafePrivateDirectoryError";
    this.code = "unsafe_private_directory";
  }
}

function authEnvelope(token) {
  return { protocolVersion: CODEX_DAEMON_PROTOCOL_VERSION, token };
}

function readAuthToken(paths) {
  try {
    const token = readFileSync(paths.auth, "utf8").trim();
    return token.length > 0 ? token : null;
  } catch (error) {
    if (error instanceof Error)
      return null;
    throw error;
  }
}

function readOrCreateAuthToken(paths) {
  const existing = readAuthToken(paths);
  if (existing)
    return existing;
  return createAuthToken(paths);
}

function rotateAuthToken(paths) {
  try {
    unlinkSync(paths.auth);
  } catch (error) {
    if (!(error instanceof Error))
      throw error;
  }
  return createAuthToken(paths);
}

function authenticateMessage(raw, expectedToken) {
  const id = jsonRpcId(raw);
  if (!isPlainRecord(raw))
    return authError(id);
  const params = raw["params"];
  if (!isPlainRecord(params))
    return authError(id);
  const envelope = params["_codexLsp"];
  if (!isPlainRecord(envelope))
    return authError(id);
  const protocolVersion = envelope["protocolVersion"];
  if (protocolVersion !== CODEX_DAEMON_PROTOCOL_VERSION)
    return protocolError(id);
  const token = envelope["token"];
  if (typeof token !== "string" || !tokenMatches(token, expectedToken))
    return authError(id);
  const cleanParams = { ...params };
  delete cleanParams["_codexLsp"];
  return { input: { ...raw, params: cleanParams }, id, method: typeof raw["method"] === "string" ? raw["method"] : undefined };
}

function isAuthErrorResponse(message) {
  if (!isPlainRecord(message))
    return false;
  const error = message["error"];
  if (!isPlainRecord(error))
    return false;
  const data = error["data"];
  return error["code"] === AUTH_ERROR_CODE && isPlainRecord(data) && data["code"] === "daemon_authentication_failed";
}

function writePrivateFile(path, data) {
  const fd = openSync(path, "w", 384);
  try {
    writeSync(fd, data);
  } finally {
    closeSync(fd);
  }
  setPrivateFileMode(path);
}

function ensurePrivateDirectory(path, options = {}) {
  try {
    mkdirSync(path, { recursive: true, mode: 448 });
  } catch (error) {
    if (errorCode(error) !== "EEXIST")
      throw error;
  }
  if (process.platform === "win32")
    return;
  const before = validatePrivateDirectory(path, options);
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fchmodSync(fd, 448);
    const after = validatePrivateDirectory(path, options);
    const openStats = fstatSync(fd);
    if (!sameDirectory(before, after) || !sameDirectory(before, openStats)) {
      throw new UnsafePrivateDirectoryError(path, "changed_during_chmod");
    }
  } finally {
    closeSync(fd);
  }
}

function setPrivateFileMode(path) {
  if (process.platform !== "win32")
    chmodSync(path, 384);
}

function createAuthToken(paths) {
  ensurePrivateDirectory(dirname(paths.auth));
  const token = randomBytes(AUTH_TOKEN_BYTES).toString("base64url");
  let fd;
  try {
    fd = openSync(paths.auth, "wx", 384);
  } catch (error) {
    if (errorCode(error) === "EEXIST") {
      const existing = readAuthToken(paths);
      if (existing)
        return existing;
    }
    throw error;
  }
  try {
    writeSync(fd, `${token}
`);
  } finally {
    closeSync(fd);
  }
  setPrivateFileMode(paths.auth);
  return token;
}

function errorCode(error) {
  if (!error || typeof error !== "object" || !("code" in error))
    return;
  const code = Reflect.get(error, "code");
  return typeof code === "string" ? code : undefined;
}

function validatePrivateDirectory(path, options) {
  const stats = options.lstat ? options.lstat(path) : lstatPrivateDirectory(path);
  if (stats.isSymbolicLink())
    throw new UnsafePrivateDirectoryError(path, "symlink");
  if (!stats.isDirectory())
    throw new UnsafePrivateDirectoryError(path, "not_directory");
  const currentUid = options.currentUid ? options.currentUid() : process.getuid?.();
  if (currentUid !== undefined && stats.uid !== currentUid) {
    throw new UnsafePrivateDirectoryError(path, "wrong_owner");
  }
  return stats;
}

function lstatPrivateDirectory(path) {
  return lstatSync(path);
}

function sameDirectory(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

function tokenMatches(candidate, expected) {
  const candidateBytes = Buffer.from(candidate);
  const expectedBytes = Buffer.from(expected);
  return candidateBytes.length === expectedBytes.length && timingSafeEqual(candidateBytes, expectedBytes);
}

function jsonRpcId(raw) {
  if (!isPlainRecord(raw))
    return null;
  const id = raw["id"];
  return typeof id === "string" || typeof id === "number" || id === null ? id : null;
}

function authError(id) {
  return {
    jsonrpc: "2.0",
    id,
    error: { code: AUTH_ERROR_CODE, message: "daemon authentication failed", data: { code: "daemon_authentication_failed" } }
  };
}

function protocolError(id) {
  return {
    jsonrpc: "2.0",
    id,
    error: { code: PROTOCOL_ERROR_CODE, message: "daemon protocol mismatch", data: { code: "daemon_protocol_mismatch" } }
  };
}

export {
  readAuthToken,
  ensurePrivateDirectory,
  writePrivateFile,
  readOrCreateAuthToken,
  rotateAuthToken,
  authEnvelope,
  isAuthErrorResponse,
  authenticateMessage,
  CODEX_DAEMON_PROTOCOL_VERSION,
  setPrivateFileMode
};
