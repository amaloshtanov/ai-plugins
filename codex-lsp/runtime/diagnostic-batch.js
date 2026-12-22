import { timedOut } from "./deadline.js";

// Порядок отчёта сохраняем независимо от порядка ответов. Незавершённые
// проверки не должны удерживать выдачу результатов после истечения срока.
export async function checkFiles(files, signal, check) {
  const results = Array(files.length).fill(null);
  let next = 0;
  let closed = false;
  async function worker() {
    while (!closed && !signal?.aborted && next < files.length) {
      const index = next++;
      try {
        const value = await check(files[index]);
        if (!closed) results[index] = { status: "fulfilled", value };
      } catch (reason) {
        if (!closed && !signal?.aborted) results[index] = { status: "rejected", reason };
      }
    }
  }
  const stopped = Promise.withResolvers();
  const onAbort = () => stopped.resolve();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const workers = Array.from({ length: Math.min(4, files.length) }, worker);
    await Promise.race([Promise.all(workers), stopped.promise]);
    if (!timedOut(signal)) signal?.throwIfAborted();
    return { results, attempted: next };
  } finally {
    closed = true;
    signal?.removeEventListener("abort", onAbort);
  }
}
