/**
 * 轻量、零依赖的 glob 匹配器：
 * - 支持 *, **, ?, {a,b}（含嵌套花括号）、[abc] / [!abc] 基础字符组
 * - 默认 dot=false：不以点开头的模式段不匹配以点开头的路径段，且 ** 不跨越点开头的目录
 * - 生成的正则由互斥段组成，避免灾难性回溯（ReDoS）
 */

const REGEX_ESCAPE_RE = /[.+^${}()|[\]\\]/g;

export class GlobPatternError extends Error {
  constructor(message) {
    super(message);
    this.name = "GlobPatternError";
  }
}

/**
 * 展开 {a,b}（支持嵌套），限制最大展开数防止组合爆炸。
 * @param {string} pattern
 * @param {{ maxExpansions?: number }} [opts]
 * @returns {string[]}
 */
export function expandBraces(pattern, opts = {}) {
  const maxExpansions = opts.maxExpansions ?? 256;
  if (typeof pattern !== "string") {
    throw new GlobPatternError("Glob pattern must be a string");
  }
  if (pattern.length > 4096) {
    throw new GlobPatternError("Glob pattern is too long (max 4096 chars)");
  }

  const out = [];
  const visit = (p) => {
    if (out.length >= maxExpansions) {
      throw new GlobPatternError(`Glob brace expansion exceeds ${maxExpansions} alternatives`);
    }
    let start = -1;
    let depth = 0;
    let hasComma = false;
    for (let i = 0; i < p.length; i++) {
      const ch = p[i];
      if (ch === "\\" && i + 1 < p.length) {
        i++;
        continue;
      }
      if (ch === "{") {
        if (start === -1) start = i;
        depth++;
      } else if (ch === "}" && start !== -1) {
        depth--;
        if (depth === 0) {
          if (!hasComma) {
            // 无顶层逗号的 {...} 视作普通字面量
            break;
          }
          const inner = p.slice(start + 1, i);
          for (const alt of splitBraceAlternatives(inner)) {
            visit(p.slice(0, start) + alt + p.slice(i + 1));
          }
          return;
        }
      } else if (ch === "," && start !== -1 && depth === 1) {
        hasComma = true;
      }
    }
    out.push(unescapeBraces(p));
  };
  visit(pattern);
  return out;
}

function splitBraceAlternatives(inner) {
  const parts = [];
  let depth = 0;
  let cur = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "\\" && i + 1 < inner.length) {
      cur += ch + inner[i + 1];
      i++;
      continue;
    }
    if (ch === "{") depth++;
    if (ch === "}") depth--;
    if (ch === "," && depth === 0) {
      parts.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  return parts;
}

function unescapeBraces(s) {
  return s.replace(/\\([{}[\]\\])/g, "$1");
}

function escapeRegexChar(ch) {
  return ch.replace(REGEX_ESCAPE_RE, "\\$&");
}

/**
 * 编译字符组 [abc] / [a-z] / [!abc]；非法或未闭合返回 null（按字面量 '[' 处理）。
 */
function readCharClass(seg, start) {
  let j = start + 1;
  let negated = false;
  if (j < seg.length && (seg[j] === "!" || seg[j] === "^")) {
    negated = true;
    j++;
  }
  const firstBody = j;
  if (j < seg.length && seg[j] === "]") j++; // 紧跟在 [ 或 [! 后的 ] 为字面量
  while (j < seg.length && seg[j] !== "]") {
    j++;
  }
  if (j >= seg.length || j === firstBody) return null;
  const raw = seg.slice(firstBody, j);
  // 转义反斜杠；禁止 '&&' 等 JS v 标志不需要（未开 u/v 标志时 & 为普通字符）
  const escaped = raw.replace(/\\/g, "\\\\");
  return {
    pattern: `[${negated ? "^" : ""}${escaped}]`,
    endIndex: j,
  };
}

/**
 * 编译单个非 ** 段为 RegExp 片段（不含 ^ $）。
 */
function compileSegmentFragment(seg, dot) {
  let out = "";
  if (!dot && !seg.startsWith(".") && !seg.startsWith("\\.")) {
    out += "(?!\\.)";
  }
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (ch === "\\" && i + 1 < seg.length) {
      i++;
      out += escapeRegexChar(seg[i]);
    } else if (ch === "*") {
      out += "[^/]*";
    } else if (ch === "?") {
      out += "[^/]";
    } else if (ch === "[") {
      const cls = readCharClass(seg, i);
      if (cls) {
        out += cls.pattern;
        i = cls.endIndex;
      } else {
        out += "\\[";
      }
    } else {
      out += escapeRegexChar(ch);
    }
  }
  return out;
}

function buildTrailingContent(dot) {
  // 匹配至少一个非空路径段（前面若已消费 'foo/' 则匹配其下内容）
  return dot ? "(?:[^/]+/)*[^/]+" : "(?:(?!\\.)[^/]+/)*(?!\\.)[^/]+";
}

function singleExpandedPatternToRegexSource(pattern, opts) {
  const norm = pattern.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  if (norm === "") return "^$";

  const segs = norm.split("/");
  while (segs.length > 1 && segs[segs.length - 1] === "") segs.pop();
  if (segs[0] === "") segs.shift();

  const dot = opts.dot === true;
  let body = "";
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    const isLast = i === segs.length - 1;
    if (seg === "**") {
      if (!isLast) {
        // '**/'：0 个或多个完整目录段，段尾 '/' 在组内消费
        body += dot ? "(?:[^/]+/)*" : "(?:(?!\\.)[^/]+/)*";
      } else if (i === 0) {
        body += buildTrailingContent(dot);
      } else {
        // 前一段已以 '/' 结尾：匹配剩余内容（至少一个段）
        body += buildTrailingContent(dot);
      }
    } else {
      const frag = compileSegmentFragment(seg, dot);
      const nextIsTrailingGlobstar = i + 2 === segs.length && segs[i + 1] === "**";
      if (isLast) {
        body += frag;
      } else if (nextIsTrailingGlobstar) {
        body += frag + "/" + buildTrailingContent(dot);
        i++; // 消费掉末尾 '**'
      } else {
        body += frag + "/";
      }
    }
  }
  return `^${body}$`;
}

/**
 * 将 glob 转为单个锚定 RegExp（默认匹配 '/' 分隔的相对路径）。
 * @param {string} pattern
 * @param {{ dot?: boolean, nocase?: boolean }} [opts]
 * @returns {RegExp}
 */
export function globToRegExp(pattern, opts = {}) {
  const expanded = expandBraces(pattern);
  const bodies = expanded.map((p) => {
    const src = singleExpandedPatternToRegexSource(p, opts);
    return src.slice(1, -1);
  });
  const body = bodies.length === 1 ? bodies[0] : `(?:${bodies.join("|")})`;
  return new RegExp(`^(?:${body})$`, opts.nocase ? "i" : "");
}

/**
 * 编译可复用的匹配器，输入应以 '/' 分隔的正斜杠相对路径。
 * @param {string} pattern
 * @param {{ dot?: boolean, nocase?: boolean }} [opts]
 */
export function compileGlob(pattern, opts = {}) {
  const regex = globToRegExp(pattern, opts);
  const literalSegments = new Set();
  for (const p of expandBraces(pattern)) {
    const norm = p.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
    for (const seg of norm.split("/")) {
      if (seg && seg !== "**" && !/[*?{[]/.test(seg)) literalSegments.add(seg);
    }
  }
  return {
    pattern,
    regex,
    literalSegments,
    test(relPathPosix) {
      if (typeof relPathPosix !== "string" || relPathPosix === "") return false;
      const norm = relPathPosix
        .replace(/\\/g, "/")
        .replace(/^(?:\.\/)+/, "")
        .replace(/\/+$/, "");
      if (!norm || norm.startsWith("/")) return false;
      return regex.test(norm);
    },
  };
}
