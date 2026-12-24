import path from "node:path";
import { expandBraces } from "./glob.js";

/**
 * Everything 字符实体（官方 search_syntax 文档核对）：
 * &sp: 空格、&vert: |、&excl: !、&lt: <、&gt: >、&quot: "、&#<n>; 十进制字符
 */
function escapeEverythingTermChars(s) {
  let out = "";
  for (const ch of s) {
    if (ch === "&") out += "&#38;";
    else if (ch === " ") out += "&sp:";
    else if (ch === "|") out += "&vert:";
    else if (ch === "!") out += "&excl:";
    else if (ch === "<") out += "&lt:";
    else if (ch === ">") out += "&gt;";
    else if (ch === '"') out += "&quot;";
    else if (ch === ":") out += "&#58;";
    else out += ch;
  }
  return out;
}

/**
 * 构造 Everything 搜索表达式（粗筛超集），精确匹配由本地 glob 正则二次过滤保证。
 * - 目录范围过滤沿用 es.exe 官方 -path 实现方式：带尾部分隔符的引号完整路径 "<root>\\"（1.4/1.5 通用，含路径分隔符自动按全路径匹配）
 * - 文件名粗筛取花括号展开后最后一段通配模式（转为 Everything 通配语法；含字符组 [] 等复杂语法时省略文件名粗筛，避免误杀）
 */
export function buildEverythingQuery(pattern, searchRoot, narrow = false) {
  // IPC 可按固定目录前缀缩小索引范围。花括号可能跨段，遇到它时保留原范围。
  const prefix = [];
  if (narrow && !/[{}\\]/.test(pattern)) {
    for (const part of pattern.split("/").slice(0, -1)) {
      if (!part || part === "." || part === ".." || /[*?\[\]:"]/.test(part)) break;
      prefix.push(part);
    }
  }
  const winRoot = path.resolve(searchRoot, ...prefix).replace(/\//g, "\\");
  const rootWithSep = winRoot.endsWith("\\") ? winRoot : winRoot + "\\";
  // Windows 文件名/目录名不允许包含双引号，路径内部不会出现裸引号
  const scope = `"${rootWithSep}"`;

  const expanded = expandBraces(pattern);
  let unbounded = false;
  const terms = new Set();

  for (const p of expanded) {
    const norm = p.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
    const segs = norm.split("/").filter(Boolean);
    const base = segs.length ? segs[segs.length - 1] : "";
    if (!base || base === "**") {
      unbounded = true;
      break;
    }
    // Everything 默认通配不支持字符组 []，遇到则不使用 basename 粗筛（安全超集）
    if (base.includes("[") || base.includes("]") || base.includes("{") || base.includes("}")) {
      unbounded = true;
      break;
    }
    // 把 glob 字面量字符中的 Everything 操作符转义，保留 '*' 和 '?' 通配语义
    let term = "";
    for (let i = 0; i < base.length; i++) {
      const ch = base[i];
      if (ch === "\\" && i + 1 < base.length) {
        i++;
        term += escapeEverythingTermChars(base[i]);
      } else if (ch === "*" || ch === "?") {
        term += ch;
      } else {
        term += escapeEverythingTermChars(ch);
      }
    }
    terms.add(term);
  }

  let query = scope;
  if (!unbounded && terms.size > 0) {
    const arr = [...terms];
    query += " " + (arr.length === 1 ? arr[0] : `<${arr.join(" | ")}>`);
  }
  return { query, scope, terms: unbounded ? [] : [...terms] };
}

/**
 * 计算 Everything/ES 粗筛请求数量（过采样：因为全盘结果还要按工作区与 glob 二次过滤）。
 */
export function computeBackendFetchCount(effectiveLimit) {
  if (effectiveLimit <= 0) return 0;
  return Math.min(Math.max(effectiveLimit * 4, 100), 20_000);
}
