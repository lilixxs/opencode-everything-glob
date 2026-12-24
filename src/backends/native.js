import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { StringDecoder } from "node:string_decoder";
import { createDeadline } from "../util.js";

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
// stderr 仅保留有限头部用于诊断，防止子进程刷 stderr 撑爆内存或写满管道死锁
const MAX_STDERR_BYTES = 8192;
// Windows NTFS 路径上限约 32767 个 UTF-16 码元，单行 JSON 远超 64K 字符即视为异常协议
const MAX_LINE_CHARS = 64 * 1024;

// 只复用随插件构建的进程。短暂保留一个空闲进程，避免频繁启动和常驻占用。
let idle;
function acquire() {
  if (!idle) return;
  const { child, timer } = idle;
  idle = undefined;
  clearTimeout(timer);
  if (child.exitCode === null && !child.killed && child.stdin.writable && child.stdout.readable) {
    for (const handle of [child, ...child.stdio]) handle?.ref?.();
    return child;
  }
  child.kill();
}

function release(child) {
  if (idle || child.exitCode !== null || child.killed) {
    child.stdin.end();
    return;
  }
  const timer = setTimeout(() => {
    idle = undefined;
    child.stdin.end();
  }, 1500);
  // 空闲时不阻止短命令退出。宿主关闭管道后 Rust 读到 EOF 自行退出。
  timer.unref();
  for (const handle of [child, ...child.stdio]) handle?.unref?.();
  idle = { child, timer };
}

// 固定默认二进制路径：<仓库根>/native/target/release/everything-glob[.exe]（相对本模块定位，不依赖 cwd，也不开放任意路径配置）
const DEFAULT_EXECUTABLE = fileURLToPath(
  new URL(
    "../../native/target/release/everything-glob.exe",
    import.meta.url,
  ),
);

/**
 * 检查内置默认路径下的原生可执行文件是否存在且可执行。
 * 不接受路径参数，避免用户通过配置注入任意可执行文件。
 * @returns {boolean}
 */
export function nativeAvailable() {
  try {
    return process.platform === "win32" && fs.statSync(DEFAULT_EXECUTABLE).isFile();
  } catch {
    return false;
  }
}

/**
 * 调用原生 everything-glob 子进程并解析逐行 JSON 协议。
 *
 * 协议约定：
 * - 启动：spawn(executable, [], { shell: false, windowsHide: true })，无额外命令行参数
 * - 输入：内置进程每行一个 JSON 请求，独立测试进程用 EOF 标记结束
 * - 输出：stdout 每行为一个 JSON 字符串（非空、'/' 分隔相对路径，禁止绝对路径、'..' 与 '.' 段），
 *   最后一行为 {"truncated":boolean,"skipped":非负整数}，独立测试进程还须正常退出
 *
 * 安全与资源约束：
 * - 条数不超过 request.limit（超出视为协议违规立即杀进程，不无限累积）
 * - stdout 字节不超过 maxOutputBytes；单行长度有上限；stderr 限量排空并只保留前 8 KiB
 * - 超时、外部 AbortSignal、协议错误、字节超限、子进程异常均及时 SIGKILL 并销毁 stdio
 * - 全程挂载 child/stdin/stdout/stderr 的 error 监听，杜绝 EPIPE 或未处理异常导致宿主进程崩溃
 *
 * @param {{
 *   request: Record<string, any>,
 *   timeoutMs?: number,
 *   signal?: AbortSignal,
 *   maxOutputBytes?: number,
 *   executable?: string,
 * }} [opts]
 * @returns {Promise<{ items: Array<{ fullPath: string }>, truncated: boolean, skipped: number }>}
 */
export async function searchNative({
  request,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  executable,
} = {}) {
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    throw new Error("native search requires request to be an object");
  }
  if (typeof request.root !== "string" || request.root.trim() === "") {
    throw new Error("native search requires request.root (non-empty string)");
  }

  const exePath = executable === undefined || executable === null ? DEFAULT_EXECUTABLE : executable;
  if (typeof exePath !== "string" || exePath.trim() === "") {
    throw new Error("native executable must be a non-empty string");
  }

  const effectiveTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  const effectiveMaxBytes =
    Number.isFinite(maxOutputBytes) && maxOutputBytes > 0
      ? Math.floor(maxOutputBytes)
      : DEFAULT_MAX_OUTPUT_BYTES;

  let maxItems;
  if (request.limit === undefined || request.limit === null) {
    // 调用方未提供 limit 时由 maxOutputBytes 兜底内存上限
    maxItems = Number.MAX_SAFE_INTEGER;
  } else {
    const n = Number(request.limit);
    if (!Number.isFinite(n) || n < 0) {
      throw new Error(`Invalid request.limit for native search: ${String(request.limit)}`);
    }
    maxItems = Math.floor(n);
  }

  // 在 spawn 前完成序列化，避免循环引用等错误导致子进程已启动却无输入
  let payload;
  try {
    payload = JSON.stringify(request);
  } catch (err) {
    throw new Error(`Failed to serialize native request: ${err?.message ?? String(err)}`);
  }

  if (Buffer.byteLength(payload) >= 4194304) throw new Error("Native request too large");
  const reusable = exePath === DEFAULT_EXECUTABLE;
  const rootAbs = path.resolve(request.root);
  const deadline = createDeadline(effectiveTimeoutMs, signal, "native search");

  if (deadline.signal.aborted) {
    const msg = deadline.isTimedOut()
      ? `native search timed out after ${effectiveTimeoutMs} ms`
      : "native search aborted by caller";
    deadline.clear();
    throw new Error(msg);
  }

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = (reusable && acquire()) || spawn(exePath, [], {
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      deadline.clear();
      reject(new Error(`Failed to spawn native executable at "${exePath}": ${err?.message ?? String(err)}`));
      return;
    }

    const decoder = new StringDecoder("utf8");
    const items = [];
    const errChunks = [];
    let errBytes = 0;
    let lineBuf = "";
    let totalOutBytes = 0;
    let sawTrailer = false;
    let trailerValue = null;
    let stdinError = null;
    let settled = false;

    const onDeadlineAbort = () => {
      const msg = deadline.isTimedOut()
        ? `native search timed out after ${effectiveTimeoutMs} ms`
        : "native search aborted by caller";
      fail(new Error(msg));
    };

    const cleanup = () => {
      deadline.clear();
      deadline.signal.removeEventListener("abort", onDeadlineAbort);
    };

    const killAndDestroy = () => {
      try {
        if (child && child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      } catch {
        // 忽略 kill 竞态错误
      }
      // 销毁 stdio 立即停止数据流入并断开管道，促使子进程尽快退出并被回收
      try { child.stdout?.destroy(); } catch { /* ignore */ }
      try { child.stderr?.destroy(); } catch { /* ignore */ }
      try { child.stdin?.destroy(); } catch { /* ignore */ }
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      killAndDestroy();
      const e = err instanceof Error ? err : new Error(String(err));
      reject(e);
    };

    const succeed = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (reusable) {
        child.off("error", onChildError);
        child.off("close", onClose);
        child.stdout.off("data", onStdoutData);
        child.stderr.off("data", onStderrData);
        child.stdin.off("error", onStdinError);
        child.stdout.off("error", onStdoutError);
        release(child);
      }
      resolve(val);
    };

    const handleLine = (line) => {
      if (settled) return;
      if (line.length > MAX_LINE_CHARS) return fail(new Error("Native stdout line too long"));

      if (sawTrailer) {
        // trailer 之后仅允许结尾空白，任何额外内容都视为协议违规
        if (line.trim() !== "") {
          fail(new Error("Invalid native protocol: unexpected output after trailer line"));
        }
        return;
      }

      if (line.trim() === "") {
        fail(new Error("Invalid native protocol: unexpected empty line on stdout"));
        return;
      }

      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        fail(new Error(`Invalid native protocol: invalid JSON line: ${line.slice(0, 120)}`));
        return;
      }

      if (typeof parsed === "string") {
        if (parsed.length === 0) {
          fail(new Error("Invalid native protocol: empty relative path"));
          return;
        }
        // 先检查条数上限再分配完整路径对象，严格保证 items.length <= maxItems
        if (items.length >= maxItems) {
          fail(new Error(`Invalid native protocol: item count exceeds request.limit (${maxItems})`));
          return;
        }
        if (parsed.includes("\\") || parsed.includes("\0")) {
          fail(
            new Error(
              `Invalid native protocol: path must use '/' separator without backslash/NUL: ${JSON.stringify(parsed.slice(0, 120))}`,
            ),
          );
          return;
        }
        if (
          parsed.startsWith("/") ||
          /^[a-zA-Z]:/.test(parsed) ||
          path.posix.isAbsolute(parsed) ||
          path.win32.isAbsolute(parsed)
        ) {
          fail(new Error(`Invalid native protocol: absolute path is not allowed: ${JSON.stringify(parsed.slice(0, 120))}`));
          return;
        }
        const segs = parsed.split("/");
        for (const seg of segs) {
          if (seg === "" || seg === "." || seg === "..") {
            fail(new Error(`Invalid native protocol: invalid '.'/'..'/empty segment in ${JSON.stringify(parsed.slice(0, 120))}`));
            return;
          }
        }
        const fullPath = path.resolve(rootAbs, ...segs);
        const rel = path.relative(rootAbs, fullPath);
        if (rel === "" || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
          fail(new Error("Invalid native protocol: resolved path escapes request.root"));
          return;
        }
        items.push({ fullPath });
        return;
      }

      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        if (typeof parsed.truncated !== "boolean" || !Number.isInteger(parsed.skipped) || parsed.skipped < 0) {
          fail(
            new Error(
              'Invalid native protocol: trailer must be {"truncated":boolean,"skipped":non-negative integer}',
            ),
          );
          return;
        }
        sawTrailer = true;
        trailerValue = { truncated: parsed.truncated, skipped: parsed.skipped };
        return;
      }

      fail(new Error("Invalid native protocol: expected JSON string path or trailer object"));
    };

    const feedText = (text, flushDecoder = false) => {
      lineBuf += text;
      let start = 0;
      for (;;) {
        const nl = lineBuf.indexOf("\n", start);
        if (nl === -1) break;
        let line = lineBuf.slice(start, nl);
        start = nl + 1;
        if (line.endsWith("\r")) line = line.slice(0, -1);
        handleLine(line);
        if (settled) {
          lineBuf = "";
          return;
        }
      }
      lineBuf = lineBuf.slice(start);

      if (lineBuf.length > MAX_LINE_CHARS) {
        fail(new Error(`Invalid native protocol: stdout line exceeds ${MAX_LINE_CHARS} characters`));
        return;
      }

      if (flushDecoder && !settled && lineBuf.trim() !== "") {
        // 处理末尾未以换行结束的最后一行（允许 trailer 后无结尾 \n）
        let last = lineBuf;
        if (last.endsWith("\r")) last = last.slice(0, -1);
        lineBuf = "";
        handleLine(last);
      } else if (flushDecoder) {
        lineBuf = "";
      }
    };

    const onStdoutData = (chunk) => {
      if (settled) return;
      try {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalOutBytes += buf.length;
        if (totalOutBytes > effectiveMaxBytes) {
          fail(new Error(`native stdout exceeded maxOutputBytes (${effectiveMaxBytes} bytes)`));
          return;
        }
        // StringDecoder 正确处理跨 chunk 拆开的 UTF-8 多字节字符
        feedText(decoder.write(buf));
        if (reusable && sawTrailer && !settled) {
          if (lineBuf) return fail(new Error("Unexpected native data after trailer"));
          succeed({items, ...trailerValue});
        }
      } catch (err) {
        fail(new Error(`native stdout handling failed: ${err?.message ?? String(err)}`));
      }
    };

    const onStderrData = (chunk) => {
      // 无论是否已攒够诊断内容都持续消费，保持管道 flowing 防止子进程因 stderr 管道满而阻塞
      if (settled || errBytes >= MAX_STDERR_BYTES) return;
      try {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const take = Math.min(buf.length, MAX_STDERR_BYTES - errBytes);
        if (take > 0) {
          // 拷贝精确片段，避免小引用长期持有整块 Buffer slab
          errChunks.push(Buffer.from(buf.subarray(0, take)));
          errBytes += take;
        }
      } catch {
        // ignore
      }
    };

    const onStdinError = (err) => {
      if (reusable) return fail(err);
      // 子进程提前退出/关闭 stdin 时会产生 EPIPE：记录而不立即抛错，
      // 交由 close（以退出码与协议为准）或超时统一收尾，避免误杀已正常产出结果的进程。
      stdinError = err;
    };

    const onChildError = (err) => {
      if (settled) return;
      const code = err?.code ? ` (${err.code})` : "";
      fail(new Error(`Failed to launch native executable at "${exePath}"${code}: ${err?.message ?? String(err)}`));
    };

    const onClose = (code, exitSignal) => {
      if (settled) return;
      try {
        if (code !== 0) {
          const stderrText = Buffer.concat(errChunks, errBytes)
            .toString("utf8")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 400);
          const sigText = exitSignal ? ` signal=${exitSignal}` : "";
          const fallbackDetail = !stderrText && stdinError
            ? ` (stdin: ${stdinError.code ?? stdinError.message ?? "write error"})`
            : "";
          fail(
            new Error(
              `native executable exited with code ${code}${sigText}${stderrText ? ": " + stderrText : fallbackDetail}`,
            ),
          );
          return;
        }

        feedText(decoder.end(), true);
        if (settled) return;

        if (!sawTrailer || !trailerValue) {
          fail(new Error("Invalid native protocol: missing final trailer line"));
          return;
        }

        succeed({
          items,
          truncated: trailerValue.truncated,
          skipped: trailerValue.skipped,
        });
      } catch (err) {
        fail(new Error(`native protocol close handling failed: ${err?.message ?? String(err)}`));
      }
    };

    // 先挂载全部监听器，保证后续任何异步 error / EPIPE 都不会成为未处理异常
    const onStdoutError = err => fail(new Error(`native stdout stream error: ${err.message}`));
    // 空闲或关闭管道时也必须有 error 监听器，且不能保留上次查询的对象。
    for (const stream of [child, child.stdin, child.stdout, child.stderr]) {
      if (stream && !stream.listenerCount("error")) stream.on("error", ignoreError);
    }
    child.on("error", onChildError);
    child.on("close", onClose);
    child.stdout?.on("data", onStdoutData);
    child.stdout?.on("error", onStdoutError);
    child.stderr?.on("data", onStderrData);
    if (child.stdin) {
      child.stdin.on("error", onStdinError);
    } else {
      fail(new Error("Failed to open stdin pipe for native executable"));
      return;
    }

    deadline.signal.addEventListener("abort", onDeadlineAbort, { once: true });
    if (deadline.signal.aborted) {
      onDeadlineAbort();
      return;
    }

    try {
      if (reusable) child.stdin.write(payload + "\n", "utf8");
      else child.stdin.end(payload, "utf8");
    } catch (err) {
      onStdinError(err);
    }
  });
}

function ignoreError() {}
