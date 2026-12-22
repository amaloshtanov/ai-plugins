import { createHash } from "node:crypto";

function canonicalFingerprint(operations) {
  const canonical = operations.map(({ changeIndex, path, edits, version }) =>
    ({ changeIndex, path, edits, version }));
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export { canonicalFingerprint };
