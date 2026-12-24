import { performance } from "node:perf_hooks";
import { searchNative } from "./backends/native.js";

// 所有工作区共享并发上限。排队时间计入调用超时，取消时直接移除等待项。
const pending = new Set();
const capacity = 4;
let running = 0;

export async function runNative(options) {
  const { signal, timeoutMs } = options;
  const end = performance.now() + timeoutMs;
  signal?.throwIfAborted();
  if (running >= capacity) {
    if (pending.size >= 64) throw new Error("Native search queue full");
    await new Promise((resolve, reject) => {
      const finish = (error) => {
        pending.delete(finish);
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (error !== undefined) reject(error);
        else resolve();
      };
      const abort = () => finish(signal.reason ?? new Error("Search aborted"));
      const timer = setTimeout(() => finish(new Error("Native search queue timeout")), timeoutMs);
      signal?.addEventListener("abort", abort, { once: true });
      pending.add(finish);
    });
  } else {
    running++;
  }
  try {
    signal?.throwIfAborted();
    const remaining = Math.ceil(end - performance.now());
    if (remaining <= 0) throw new Error("Native search timeout");
    return await searchNative({ ...options, timeoutMs: remaining });
  } finally {
    const next = pending.values().next().value;
    if (next) next();
    else running--;
  }
}
