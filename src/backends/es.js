import path from "node:path";
import { spawn } from "node:child_process";
import { createDeadline } from "../util.js";

/**
 * 构造 es.exe 参数数组（严格数组传参、不经过 shell）。
 * 参数依据 voidtools 官方 CLI 文档与 voidtools/ES src/es.c 源码核对：
 * - "-argv" 置为 argv_mode=2，使后续 "--" 之后的参数按 libuv/CommandLineToArgvW 规则解析（\" 与 \\ 正确还原）
 * - "-cp 65001" 强制 UTF-8 输出，"-no-utf8-bom" 防止首行带 BOM（防 es.ini 保存配置污染）
 * - "-txt" 清空所有列并强制只输出完整路径列 FULL_PATH（防 es.ini 自定义列污染）
 * - "-no-header" "-no-footer" "-no-pause" "-no-highlight" 防止表头、页脚、暂停或高亮码污染路径行
 * - "-n" 与 "-max-results" 同时设置，"-o 0" 防止 es.ini 保存的 count/max_results/offset 限制结果
 * - "-no-case" 让 Everything 大小写不敏感（超集），精确大小写由本地 glob 二次过滤决定
 * - "--" 关闭后续开关解析，整个 query 作为最后一个独立 argv 传入，杜绝以 '-' 开头的查询被当作开关执行
 */
export function buildEsArgs({ query, count, esInstance, esArgsPrefix }) {
  const prefix = Array.isArray(esArgsPrefix) ? esArgsPrefix.slice() : [];
  const args = [
    ...prefix,
    "-argv",
    "-cp",
    "65001",
    "-no-utf8-bom",
    "-txt",
    "-no-header",
    "-no-footer",
    "-no-pause",
    "-no-highlight",
    "-no-case",
    "-no-whole-word",
    "-no-match-path",
    "-no-folder-append-path-separator",
    "-s",
    "-o",
    "0",
    "-n",
    String(count),
    "-max-results",
    String(count),
  ];
  if (esInstance && String(esInstance).trim()) {
    args.push("-instance", String(esInstance).trim());
  }
  args.push("--", query);
  return args;
}

/** 规范化输出路径行：去尾部分隔符（保留根目录 'C:\\'），统一分隔符。 */
export function normalizeEsPathLine(line) {
  let s = line;
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1);
  if (!s || !path.isAbsolute(s)) return null;
  let p = path.normalize(s);
  const root = path.parse(p).root;
  while (p.length > root.length && (p.endsWith("\\") || p.endsWith("/"))) {
    p = p.slice(0, -1);
  }
  return p;
}

/**
 * 通过子进程运行 es.exe（spawn shell:false + 参数数组 + 超时/中断 kill + 输出字节上限）。
 */
export function searchEverythingEs({
  esPath = "es.exe",
  esArgsPrefix = [],
  esInstance = "",
  query,
  count,
  timeoutMs = 5000,
  signal,
  maxOutputBytes = 4 * 1024 * 1024,
  spawnImpl = spawn,
}) {
  const args = buildEsArgs({ query, count, esInstance, esArgsPrefix });
  const deadline = createDeadline(timeoutMs, signal, "es.exe search");

  let removeAbortListener = () => {};
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(esPath, args, {
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      deadline.clear();
      reject(new Error(`Failed to spawn es.exe at "${esPath}": ${err?.message ?? String(err)}`));
      return;
    }

    const outChunks = [];
    let outBytes = 0;
    let errText = "";
    let settled = false;
    let overflow = false;

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      deadline.clear();
      reject(err);
    };

    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      deadline.clear();
      resolve(val);
    };

    const killChild = () => {
      try {
        if (child && !child.killed && child.exitCode === null) child.kill();
      } catch {
        // ignore
      }
    };

    const onDeadlineAbort = () => {
      killChild();
      const msg = deadline.isTimedOut()
        ? `es.exe search timed out after ${timeoutMs} ms`
        : "es.exe search aborted by caller";
      finishReject(new Error(msg));
    };

    if (deadline.signal.aborted) {
      onDeadlineAbort();
      return;
    }
    deadline.signal.addEventListener("abort", onDeadlineAbort, { once: true });
    removeAbortListener = () => deadline.signal.removeEventListener("abort", onDeadlineAbort);

    child.stdout?.on("data", (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      outBytes += buf.length;
      if (outBytes > maxOutputBytes) {
        overflow = true;
        killChild();
        finishReject(new Error(`es.exe stdout exceeded maxOutputBytes (${maxOutputBytes} bytes)`));
        return;
      }
      outChunks.push(buf);
    });

    child.stderr?.on("data", (chunk) => {
      if (errText.length < 65536) {
        errText += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
        if (errText.length > 65536) errText = errText.slice(0, 65536);
      }
    });

    child.on("error", (err) => {
      const code = err?.code ? ` (${err.code})` : "";
      finishReject(
        new Error(
          `Failed to launch es.exe at "${esPath}"${code}: ${err?.message ?? String(err)}. ` +
            "Install ES from https://www.voidtools.com/downloads#cli and configure esPath (or set backend='http').",
        ),
      );
    });

    child.on("close", (code, exitSignal) => {
      if (settled) return;
      if (overflow) {
        finishReject(new Error(`es.exe stdout exceeded maxOutputBytes (${maxOutputBytes} bytes)`));
        return;
      }
      // ES 官方退出码：0 成功；9 = ES_ERROR_NO_RESULTS（仅 -no-result-error 或 ini 开启时出现，也按空结果处理）
      if (code !== 0 && code !== 9) {
        const stderrClean = errText.replace(/\s+/g, " ").trim().slice(0, 240);
        const hint =
          code === 7 || code === 8
            ? " (Everything IPC unavailable or invalid reply: make sure the Everything GUI client is running for the intended instance)"
            : "";
        finishReject(
          new Error(
            `es.exe exited with code ${code}${exitSignal ? ` signal=${exitSignal}` : ""}${hint}${stderrClean ? ": " + stderrClean : ""}`,
          ),
        );
        return;
      }

      let text = Buffer.concat(outChunks, outBytes).toString("utf8");
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
      const items = [];
      const seen = new Set();
      for (const rawLine of text.split(/\r?\n/)) {
        const fullPath = normalizeEsPathLine(rawLine);
        if (!fullPath) continue;
        const key = process.platform === "win32" ? fullPath.toLowerCase() : fullPath;
        if (seen.has(key)) continue;
        seen.add(key);
        items.push({ fullPath, typeHint: undefined });
      }
      // txt 格式没有 totalResults 字段，以实际输出行数作为已取回条数
      finishResolve({
        items,
        totalResults: null,
        fetchedCount: items.length,
      });
    });
  }).finally(() => {
    removeAbortListener();
    deadline.clear();
  });
}
