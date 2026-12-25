import path from "node:path";

/**
 * everything_search 工具的 OpenCode JSON Schema 输入定义。
 * 全部字段可选；严格拒绝未知字段，具体取值范围由 createSelection 按运行时 cfg 复核。
 */
export const searchSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    query: {
      type: "string",
      description: "Literal substring matched against file or directory basenames (not a glob or Everything query).",
    },
    extensions: {
      type: "array",
      items: { type: "string" },
      description: "Optional filename extensions to match, with or without a leading dot (e.g. [\"js\", \".ts\"]).",
    },
    type: {
      type: "string",
      enum: ["file", "directory", "all"],
      description: "Entry type to return (default: \"all\").",
    },
    minSize: {
      type: "integer",
      minimum: 0,
      description: "Minimum file size in bytes, inclusive.",
    },
    maxSize: {
      type: "integer",
      minimum: 0,
      description: "Maximum file size in bytes, inclusive.",
    },
    modifiedAfter: {
      type: "string",
      description: "Inclusive lower bound on modification time: ISO date (YYYY-MM-DD, UTC) or ISO datetime with timezone.",
    },
    modifiedBefore: {
      type: "string",
      description: "Inclusive upper bound on modification time: ISO date (YYYY-MM-DD, UTC) or ISO datetime with timezone.",
    },
    sortBy: {
      type: "string",
      enum: ["name", "path", "size", "modified"],
      description: "Sort field (default: \"path\").",
    },
    sortOrder: {
      type: "string",
      enum: ["asc", "desc"],
      description: "Sort direction (default: \"asc\").",
    },
    includeMetadata: {
      type: "boolean",
      description: "When true, each output line is a JSON object {path,type,size,modified} instead of a plain path (default: false).",
    },
    hidden: {
      type: "boolean",
      description: "Include hidden files and directories (default: false).",
    },
    path: {
      type: "string",
      description: "Directory to search. Defaults to the current working directory.",
    },
    limit: {
      type: "integer",
      minimum: 0,
      description: "Maximum number of results to return (0..maxResults; defaults to maxResults).",
    },
  },
};

const ALLOWED_KEYS = new Set(Object.keys(searchSchema.properties));
const VALID_TYPES = new Set(["file", "directory", "all"]);
const VALID_SORT_BY = new Set(["name", "path", "size", "modified"]);
const VALID_SORT_ORDER = new Set(["asc", "desc"]);
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_TZ_RE = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2}|[+-]\d{4})$/;
// 仅允许字母/数字/下划线/点开头、可含连字符的简单词进入 Everything 粗筛通配符
const SAFE_KEYWORD_RE = /^[\p{L}\p{N}_.][\p{L}\p{N}_.-]*$/u;

// 从大到小划分互斥的字节区间。小文件合为最后一段，避免空查询过多。
export function* sizeBands({ minSize = 0, maxSize = Number.MAX_SAFE_INTEGER }) {
  let max = maxSize;
  for (let floor = 2 ** 30; floor > minSize && floor >= 2 ** 20; floor /= 2) {
    if (floor > max) continue;
    yield { min: floor, max };
    max = floor - 1;
  }
  yield { min: minSize, max };
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** 解析 ISO 日期或带时区 ISO 时间，返回 epoch 毫秒；非法日期（如 2 月 30 日）或无时区时间直接抛错。 */
function parseModifiedBound(value, name) {
  if (typeof value !== "string" || (!DATE_ONLY_RE.test(value) && !DATETIME_TZ_RE.test(value))) {
    throw new Error(`Invalid "${name}": expected ISO date (YYYY-MM-DD) or ISO datetime with timezone, got ${JSON.stringify(value)}`);
  }
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    throw new Error(`Invalid "${name}": invalid calendar date in ${JSON.stringify(value)}`);
  }
  if (!DATE_ONLY_RE.test(value)) {
    const hour = Number(value.slice(11, 13));
    const minute = Number(value.slice(14, 16));
    const second = Number(value.slice(17, 19));
    if (hour > 23 || minute > 59 || second > 59) {
      throw new Error(`Invalid "${name}": invalid time of day in ${JSON.stringify(value)}`);
    }
    const offset = /[+-](\d{2}):?(\d{2})$/.exec(value);
    if (offset && (Number(offset[1]) > 23 || Number(offset[2]) > 59)) {
      throw new Error(`Invalid "${name}": invalid timezone offset in ${JSON.stringify(value)}`);
    }
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid "${name}": cannot parse ${JSON.stringify(value)}`);
  }
  return ms;
}

/**
 * 创建 everything_search 的本地精筛、跨页 top-K 排序去重与格式化状态机。
 * 调用方负责路径权限、范围、隐藏文件、忽略规则与真实路径检查后再调用 accept(fullPath, stat)。
 */
export function createSelection(input = {}, cfg = {}) {
  const opts = input;
  if (!isPlainObject(opts)) {
    throw new Error("Invalid arguments for everything_search: expected an object");
  }
  for (const key of Object.keys(opts)) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new Error(`Invalid argument for everything_search: unknown option "${key}"`);
    }
  }

  const maxResults = Number.isInteger(cfg.maxResults) && cfg.maxResults >= 1 ? cfg.maxResults : 100;
  const maxOutputBytes =
    Number.isFinite(cfg.maxOutputBytes) && cfg.maxOutputBytes > 0
      ? Math.floor(cfg.maxOutputBytes)
      : 4 * 1024 * 1024;
  const caseSensitive = cfg.caseSensitive === true;

  if (opts.limit !== undefined) {
    if (!Number.isInteger(opts.limit) || opts.limit < 0 || opts.limit > maxResults) {
      throw new Error(`Invalid "limit" for everything_search: expected an integer in 0..${maxResults}`);
    }
  }
  const limit = opts.limit === undefined ? maxResults : opts.limit;

  if (opts.query !== undefined && typeof opts.query !== "string") {
    throw new Error('Invalid "query" for everything_search: expected a string');
  }
  const query = opts.query === undefined ? "" : opts.query;
  if (query.includes("\0")) {
    throw new Error('Invalid "query" for everything_search: NUL character is not allowed');
  }

  let extensions = [];
  if (opts.extensions !== undefined) {
    if (!Array.isArray(opts.extensions)) {
      throw new Error('Invalid "extensions" for everything_search: expected an array of strings');
    }
    extensions = opts.extensions.map((raw) => {
      if (typeof raw !== "string") {
        throw new Error('Invalid "extensions" for everything_search: expected an array of strings');
      }
      const stripped = raw.replace(/^\.+/, "");
      if (!stripped || /[\\/\0\s]/.test(stripped)) {
        throw new Error(`Invalid extension ${JSON.stringify(raw)} for everything_search`);
      }
      return caseSensitive ? stripped : stripped.toLowerCase();
    });
  }

  const type = opts.type === undefined ? "all" : opts.type;
  if (typeof type !== "string" || !VALID_TYPES.has(type)) {
    throw new Error(`Invalid "type" for everything_search: expected "file", "directory" or "all"`);
  }

  const validateSize = (value, name) => {
    if (value === undefined) return undefined;
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`Invalid "${name}" for everything_search: expected a non-negative integer (bytes)`);
    }
    return value;
  };
  const minSize = validateSize(opts.minSize, "minSize");
  const maxSize = validateSize(opts.maxSize, "maxSize");
  if (minSize !== undefined && maxSize !== undefined && minSize > maxSize) {
    throw new Error('Invalid size range for everything_search: "minSize" cannot exceed "maxSize"');
  }

  const afterMs =
    opts.modifiedAfter === undefined ? undefined : parseModifiedBound(opts.modifiedAfter, "modifiedAfter");
  const beforeMs =
    opts.modifiedBefore === undefined ? undefined : parseModifiedBound(opts.modifiedBefore, "modifiedBefore");
  if (afterMs !== undefined && beforeMs !== undefined && afterMs > beforeMs) {
    throw new Error('Invalid modification time range for everything_search: "modifiedAfter" is after "modifiedBefore"');
  }

  const sortBy = opts.sortBy === undefined ? "path" : opts.sortBy;
  if (typeof sortBy !== "string" || !VALID_SORT_BY.has(sortBy)) {
    throw new Error('Invalid "sortBy" for everything_search: expected "name", "path", "size" or "modified"');
  }
  const sortOrder = opts.sortOrder === undefined ? "asc" : opts.sortOrder;
  if (typeof sortOrder !== "string" || !VALID_SORT_ORDER.has(sortOrder)) {
    throw new Error('Invalid "sortOrder" for everything_search: expected "asc" or "desc"');
  }

  if (opts.includeMetadata !== undefined && typeof opts.includeMetadata !== "boolean") {
    throw new Error('Invalid "includeMetadata" for everything_search: expected a boolean');
  }
  const includeMetadata = opts.includeMetadata === true;

  if (opts.hidden !== undefined && typeof opts.hidden !== "boolean") {
    throw new Error('Invalid "hidden" for everything_search: expected a boolean');
  }

  if (opts.path !== undefined) {
    if (typeof opts.path !== "string" || opts.path.length === 0 || opts.path.includes("\0")) {
      throw new Error('Invalid "path" for everything_search: expected a non-empty path string');
    }
  }

  // 仅供 buildEverythingQuery 粗筛：安全简单关键词转 **/*kw*，其余退回 **，避免 Everything/glob 语法注入
  // 扩展名查询直接在索引侧收窄；不要把关键词与后缀拼接，二者可能重叠。
  let pattern = "**";
  if (extensions.length && extensions.length <= 32 && extensions.every(ext => ext.length <= 64 && SAFE_KEYWORD_RE.test(ext))) {
    pattern = extensions.length === 1 ? `**/*.${extensions[0]}` : `**/*.{${extensions.join(",")}}`;
  } else if (query.length > 0 && query.length <= 128 && SAFE_KEYWORD_RE.test(query)) {
    pattern = `**/*${query}*`;
  }

  // 字符串比较：按 caseSensitive 配置；大小写不敏感时用原始码元次序兜底保证完全确定的稳定顺序
  const compareStr = (a, b) => {
    if (caseSensitive) return a < b ? -1 : a > b ? 1 : 0;
    const al = a.toLowerCase();
    const bl = b.toLowerCase();
    if (al < bl) return -1;
    if (al > bl) return 1;
    return a < b ? -1 : a > b ? 1 : 0;
  };

  const dirMul = sortOrder === "desc" ? -1 : 1;
  // 返回 <0 表示 a 应排在 b 前面（期望输出顺序）
  const compareForOrder = (a, b) => {
    let primary = 0;
    if (sortBy === "name") primary = compareStr(a.name, b.name);
    else if (sortBy === "size") primary = a.size < b.size ? -1 : a.size > b.size ? 1 : 0;
    else if (sortBy === "modified") primary = a.mtimeMs < b.mtimeMs ? -1 : a.mtimeMs > b.mtimeMs ? 1 : 0;
    else primary = compareStr(a.path, b.path);
    if (primary !== 0) return primary * dirMul;
    // 稳定的绝对路径升序决胜，保证跨页与并发到达顺序不影响最终结果
    return compareStr(a.path, b.path);
  };

  // 有界最大堆（堆顶为当前保留的 K 项中“最差”的一项），容量严格 <= limit
  const heap = [];
  const retainedKeys = new Set();
  const dedupKeyOf = (fullPath) => (caseSensitive ? fullPath : fullPath.toLowerCase());
  let retainedBytes = 0;
  let overflowed = false;

  const siftUp = (start) => {
    let i = start;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (compareForOrder(heap[i], heap[parent]) <= 0) break;
      const tmp = heap[i];
      heap[i] = heap[parent];
      heap[parent] = tmp;
      i = parent;
    }
  };

  const siftDown = (start) => {
    const n = heap.length;
    let i = start;
    for (;;) {
      let largest = i;
      const left = 2 * i + 1;
      const right = 2 * i + 2;
      if (left < n && compareForOrder(heap[left], heap[largest]) > 0) largest = left;
      if (right < n && compareForOrder(heap[right], heap[largest]) > 0) largest = right;
      if (largest === i) break;
      const tmp = heap[i];
      heap[i] = heap[largest];
      heap[largest] = tmp;
      i = largest;
    }
  };

  const needle = caseSensitive ? query : query.toLowerCase();
  const matchesQueryAndExtensions = (nameForMatch) => {
    if (needle && !nameForMatch.includes(needle)) {
      return false;
    }
    if (extensions.length > 0) {
      let ok = false;
      for (const ext of extensions) {
        const suffix = "." + ext;
        if (nameForMatch.endsWith(suffix) && nameForMatch.length > suffix.length) {
          ok = true;
          break;
        }
      }
      if (!ok) return false;
    }
    return true;
  };

  function accept(fullPath, stat) {
    if (typeof fullPath !== "string" || fullPath.length === 0 || !isPlainObject(stat)) return;

    const isDir = typeof stat.isDirectory === "function" ? stat.isDirectory() : stat.type === "directory";
    if (type === "file" && isDir) return;
    if (type === "directory" && !isDir) return;

    const name = path.basename(fullPath);
    const nameForMatch = caseSensitive ? name : name.toLowerCase();
    if (!matchesQueryAndExtensions(nameForMatch)) return;

    const size = typeof stat.size === "number" && Number.isFinite(stat.size) ? stat.size : 0;
    if (minSize !== undefined && size < minSize) return;
    if (maxSize !== undefined && size > maxSize) return;

    // Node 的 stat.mtime 会四舍五入至毫秒。筛选与序列化使用同一精度，返回时间可直接作闭区间边界。
    const mtimeMs = Number.isFinite(stat.mtimeMs) ? Math.round(stat.mtimeMs) : stat.mtime.getTime();
    if (afterMs !== undefined && mtimeMs < afterMs) return;
    if (beforeMs !== undefined && mtimeMs > beforeMs) return;

    if (limit === 0) return;

    const key = dedupKeyOf(fullPath);
    if (retainedKeys.has(key)) return;

    const itemType = isDir ? "directory" : "file";
    const line = includeMetadata
      ? JSON.stringify({ path: fullPath, type: itemType, size, modified: new Date(mtimeMs).toISOString() })
      : fullPath;
    const itemBytes = Buffer.byteLength(line, "utf8") + 1;
    const item = { key, path: fullPath, name, type: itemType, size, mtimeMs, line, bytes: itemBytes };

    if (heap.length < limit) {
      if (retainedBytes + itemBytes > maxOutputBytes) {
        throw new Error(`everything_search retained results exceeded maxOutputBytes (${maxOutputBytes} bytes)`);
      }
      retainedBytes += itemBytes;
      retainedKeys.add(key);
      heap.push(item);
      siftUp(heap.length - 1);
      return;
    }

    // 已收集到足够多的更优候选：标记截断；若新项更优则替换堆顶
    overflowed = true;
    if (compareForOrder(item, heap[0]) < 0) {
      const evicted = heap[0];
      const nextBytes = retainedBytes - evicted.bytes + itemBytes;
      if (nextBytes > maxOutputBytes) {
        throw new Error(`everything_search retained results exceeded maxOutputBytes (${maxOutputBytes} bytes)`);
      }
      retainedKeys.delete(evicted.key);
      retainedKeys.add(key);
      heap[0] = item;
      retainedBytes = nextBytes;
      siftDown(0);
    }
  }

  function finish() {
    const finalItems = [...heap].sort(compareForOrder);
    const lines = finalItems.map((item) => item.line);
    if (lines.length === 0) {
      lines.push("No files found");
    }
    const truncated = limit > 0 && overflowed;
    if (truncated && !includeMetadata) {
      lines.push(
        "",
        `(Results are truncated: showing first ${finalItems.length} results. Consider using a more specific path or pattern.)`,
      );
    }
    const content = lines.join("\n");
    if (Buffer.byteLength(content, "utf8") > maxOutputBytes) {
      throw new Error(`everything_search output exceeded maxOutputBytes (${maxOutputBytes} bytes)`);
    }
    return {
      content,
      metadata: {
        count: finalItems.length,
        truncated,
        backend: "ipc",
      },
    };
  }

  // 必须已见到第 K+1 个有效匹配，且第 K 项的实测大小仍覆盖当前分段下界。
  const canStopAt = min => type === 'file' && sortBy === 'size' && sortOrder === 'desc' &&
    overflowed && heap[0].size >= min;
  return { limit, pattern, accept, finish, canStopAt };
}
