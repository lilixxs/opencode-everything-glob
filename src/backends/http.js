import path from "node:path";
import { createDeadline } from "../util.js";

/**
 * 构造 Everything HTTP Server 搜索 URL。
 * 依据 voidtools 官方文档与 voidtools/http_server 源码 (src/http_server.c)：
 * - 搜索由根路径 '/' 处理（'/api/search' 不是 Everything HTTP 的接口）
 * - 参数：search/s/q、count/c/n、offset/o、json/j、path_column（把父目录 path 放进 JSON）、sort、ascending
 * - 默认 JSON 不输出 path，必须显式传 path_column=1
 */
export function buildHttpSearchUrl(httpUrl, query, count) {
  const u = new URL(httpUrl);
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`Unsupported httpUrl protocol: ${u.protocol}`);
  }
  if (u.username || u.password) {
    throw new Error("httpUrl must not contain embedded credentials");
  }
  if (!u.pathname || u.pathname === "") u.pathname = "/";
  u.search = "";
  u.hash = "";
  u.searchParams.set("search", query);
  u.searchParams.set("count", String(count));
  u.searchParams.set("offset", "0");
  u.searchParams.set("json", "1");
  u.searchParams.set("path_column", "1");
  u.searchParams.set("sort", "name");
  u.searchParams.set("ascending", "1");
  return u;
}

async function readBodyLimited(res, maxBytes) {
  if (!res.body || typeof res.body.getReader !== "function") {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`Everything HTTP response exceeded ${maxBytes} bytes`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // ignore cancel error
        }
        throw new Error(`Everything HTTP response exceeded ${maxBytes} bytes`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

/**
 * 调用 Everything HTTP Server 并解析 JSON 为候选完整路径列表。
 */
export async function searchEverythingHttp({
  httpUrl,
  query,
  count,
  timeoutMs = 5000,
  signal,
  fetchImpl = globalThis.fetch,
  maxJsonBytes = 32 * 1024 * 1024,
}) {
  if (typeof fetchImpl !== "function") {
    throw new Error("Global fetch is not available in this runtime");
  }
  const url = buildHttpSearchUrl(httpUrl, query, count).toString();
  const deadline = createDeadline(timeoutMs, signal, "Everything HTTP search");
  try {
    let res;
    try {
      res = await fetchImpl(url, {
        method: "GET",
        signal: deadline.signal,
        headers: { Accept: "application/json" },
        redirect: "error",
      });
    } catch (err) {
      if (deadline.isTimedOut()) {
        throw new Error(`Everything HTTP search timed out after ${timeoutMs} ms (${httpUrl})`);
      }
      if (signal?.aborted) throw err;
      throw new Error(`Everything HTTP request failed (${url.split("?")[0]}): ${err?.cause?.code ?? err?.message ?? String(err)}`);
    }

    if (!res.ok) {
      const hint =
        res.status === 401 || res.status === 403
          ? " (HTTP authentication is enabled on the server; this plugin does not configure credentials)"
          : "";
      // 主动释放连接体
      try {
        await res.body?.cancel();
      } catch {
        // ignore
      }
      throw new Error(`Everything HTTP Server returned HTTP ${res.status}${hint} at ${url.split("?")[0]}`);
    }

    const text = await readBodyLimited(res, maxJsonBytes);
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      const ct = res.headers?.get?.("content-type") ?? "unknown";
      throw new Error(
        `Everything HTTP Server returned non-JSON body (content-type=${ct}); check httpUrl is Everything HTTP Server and not another web service`,
      );
    }
    if (!data || typeof data !== "object" || !Array.isArray(data.results)) {
      throw new Error("Everything HTTP Server JSON response is missing a 'results' array");
    }

    const items = [];
    const seen = new Set();
    for (const item of data.results) {
      if (!item || typeof item !== "object") continue;
      const name = typeof item.name === "string" ? item.name : "";
      const dir = typeof item.path === "string" ? item.path : "";
      // 拒绝含路径分隔符或遍历段的 name（防御恶意/异常后端响应），路径字段必须为绝对路径
      if (!name || name === "." || name === ".." || /[\\/]/.test(name)) continue;
      if (!dir || !path.isAbsolute(dir)) continue;

      const dirBase = path.basename(path.normalize(dir)).toLowerCase();
      let fullPath;
      if (dirBase === name.toLowerCase()) {
        fullPath = path.normalize(dir);
      } else {
        fullPath = path.normalize(path.join(path.normalize(dir), name));
      }
      // 二次确认 fullPath 的直接父级语义未被遍历污染
      if (path.basename(fullPath).toLowerCase() !== name.toLowerCase()) continue;
      if (!path.isAbsolute(fullPath)) continue;

      const key = process.platform === "win32" ? fullPath.toLowerCase() : fullPath;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({
        fullPath,
        typeHint: item.type === "folder" ? "directory" : item.type === "file" ? "file" : undefined,
      });
    }

    const totalResults =
      typeof data.totalResults === "number" && Number.isFinite(data.totalResults) && data.totalResults >= 0
        ? Math.floor(data.totalResults)
        : data.results.length;

    return {
      items,
      totalResults,
      fetchedCount: data.results.length,
    };
  } finally {
    deadline.clear();
  }
}
