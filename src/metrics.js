// 每个工作区、每个工具独立累计。只保存数值，不保留请求、路径、错误或结果。
export function createMeter() {
  const totals = { calls: 0, failures: 0, fallbacks: 0, hits: 0, elapsedMs: 0 };
  const backends = {};
  return async function measure(run) {
    const start = performance.now();
    let result, elapsedMs;
    try {
      result = await run();
    } finally {
      elapsedMs = Math.round((performance.now() - start) * 100) / 100;
      totals.calls++;
      totals.elapsedMs = Math.round((totals.elapsedMs + elapsedMs) * 100) / 100;
      if (!result) totals.failures++;
    }
    const meta = result.metadata ?? {};
    const count = result.output?.length ?? (Number.isSafeInteger(meta.count) ? meta.count : 0);
    const fallback = meta.fallbackReason !== undefined;
    totals.hits += count;
    if (fallback) totals.fallbacks++;
    backends[meta.backend] = (backends[meta.backend] ?? 0) + 1;
    return { ...result, metadata: { ...meta, count, fallback, elapsedMs,
      stats: { ...totals, backends: { ...backends } } } };
  };
}
