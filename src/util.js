import fs from "node:fs";
import path from "node:path";

/** 判断 child 是否等于 parent 或位于 parent 目录内（path.relative 在 Windows 自带大小写不敏感比较）。 */
export function isPathInsideOrEqual(parent, child) {
  if (typeof parent !== "string" || typeof child !== "string") return false;
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function isPathStrictlyInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** 安全 realpath（不存在或权限不足时返回 null）。 */
export function safeRealpath(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

/**
 * 创建带超时与外部 AbortSignal 联动的子信号。
 * clear() 必须在 finally 中调用，清理定时器与监听器，不留悬挂句柄。
 */
export function createDeadline(timeoutMs, parentSignal, label = "operation") {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`${label} timed out after ${timeoutMs} ms`));
  }, timeoutMs);

  const onParentAbort = () => {
    controller.abort(parentSignal.reason ?? new Error("Aborted by caller"));
  };
  if (parentSignal) {
    if (parentSignal.aborted) onParentAbort();
    else parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }

  return {
    signal: controller.signal,
    deadlineAt: Date.now() + timeoutMs,
    isTimedOut: () => timedOut,
    clear() {
      clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
    },
  };
}

/** 将任意错误转为单行、定长、可展示的安全摘要（不含堆栈/环境变量）。 */
export function briefError(err, maxLen = 240) {
  const msg = err instanceof Error ? err.message : String(err ?? "unknown error");
  const clean = msg.replace(/\s+/g, " ").trim();
  return clean.length > maxLen ? clean.slice(0, maxLen) + "..." : clean;
}
