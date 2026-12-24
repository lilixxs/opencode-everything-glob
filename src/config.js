const VALID_BACKENDS = new Set(["auto", "http", "es", "native", "ipc"]);
const VALID_FALLBACKS = new Set(["builtin", "fast-walk", "error"]);

export const DEFAULTS = Object.freeze({
  backend: "auto",
  httpUrl: "http://127.0.0.1:8080",
  esPath: "es.exe",
  esInstance: "",
  fallback: "builtin",
  maxResults: 100,
  timeoutMs: 5000,
  maxOutputBytes: 4 * 1024 * 1024,
  probeCacheMs: 30_000,
  allowExternalPaths: false,
  excludeDirs: ["node_modules", ".git", "dist", "build"],
  respectGitignore: false,
  caseSensitive: process.platform !== "win32",
  maxDepth: 64,
  debug: false,
});

const ENV_MAP = {
  backend: "OPENCODE_EVERYTHING_GLOB_BACKEND",
  httpUrl: "OPENCODE_EVERYTHING_GLOB_HTTP_URL",
  esPath: "OPENCODE_EVERYTHING_GLOB_ES_PATH",
  esInstance: "OPENCODE_EVERYTHING_GLOB_ES_INSTANCE",
  fallback: "OPENCODE_EVERYTHING_GLOB_FALLBACK",
  maxResults: "OPENCODE_EVERYTHING_GLOB_MAX_RESULTS",
  timeoutMs: "OPENCODE_EVERYTHING_GLOB_TIMEOUT_MS",
};

function toInt(value, def, min, max, name, warnings) {
  if (value === undefined) return def;
  const n = typeof value === "number" ? value : Number(value);
  const i = Number.isFinite(n) ? Math.floor(n) : NaN;
  if (!Number.isFinite(i) || i < min || i > max) {
    if (warnings) warnings.push(`Invalid option ${name}=${JSON.stringify(value)} (expected integer ${min}..${max}); using default ${def}`);
    return def;
  }
  return i;
}

function toBool(value, def) {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const s = value.trim().toLowerCase();
    if (s === "true" || s === "1" || s === "yes" || s === "on") return true;
    if (s === "false" || s === "0" || s === "no" || s === "off") return false;
  }
  return def;
}

/**
 * 归一化插件配置（优先级：options > 环境变量 > 默认值）。非法值回退默认并记录 warnings，不抛错。
 * @param {Record<string, unknown>} options
 * @param {NodeJS.ProcessEnv} env
 */
export function normalizeOptions(options = {}, env = process.env) {
  const warnings = [];
  const opts = options && typeof options === "object" && !Array.isArray(options) ? options : {};
  const raw = {};
  for (const key of Object.keys(DEFAULTS)) {
    if (opts[key] !== undefined) raw[key] = opts[key];
    else if (ENV_MAP[key] && env?.[ENV_MAP[key]] !== undefined) raw[key] = env[ENV_MAP[key]];
  }

  const pickEnum = (val, set, def, name) => {
    if (val === undefined) return def;
    if (typeof val === "string" && set.has(val)) return val;
    warnings.push(`Invalid option ${name}=${JSON.stringify(val)}; using default "${def}"`);
    return def;
  };

  const backend = pickEnum(raw.backend, VALID_BACKENDS, DEFAULTS.backend, "backend");
  const fallback = pickEnum(raw.fallback, VALID_FALLBACKS, DEFAULTS.fallback, "fallback");

  let httpUrl = DEFAULTS.httpUrl;
  if (raw.httpUrl !== undefined) {
    try {
      const u = new URL(String(raw.httpUrl));
      if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password) {
        throw new Error("must be http(s) URL without embedded credentials");
      }
      httpUrl = u.toString();
    } catch (err) {
      warnings.push(`Invalid option httpUrl; using default "${DEFAULTS.httpUrl}" (${err?.message ?? err})`);
    }
  }

  const esPath =
    typeof raw.esPath === "string" && raw.esPath.trim()
      ? raw.esPath.trim()
      : DEFAULTS.esPath;

  const esInstance =
    typeof raw.esInstance === "string" ? raw.esInstance.trim() : DEFAULTS.esInstance;

  let excludeDirs = DEFAULTS.excludeDirs.slice();
  if (raw.excludeDirs !== undefined) {
    if (Array.isArray(raw.excludeDirs) && raw.excludeDirs.every((d) => typeof d === "string")) {
      excludeDirs = raw.excludeDirs.map((d) => d.trim()).filter(Boolean);
    } else {
      warnings.push("Invalid option excludeDirs (expected array of strings); using default");
    }
  }

  // 测试/包装器注入：esArgsPrefix 仅允许字符串数组（默认空数组）
  let esArgsPrefix = [];
  if (Array.isArray(opts.esArgsPrefix) && opts.esArgsPrefix.every((a) => typeof a === "string")) {
    esArgsPrefix = opts.esArgsPrefix.slice();
  }

  const selfTest =
    opts.selfTest && typeof opts.selfTest === "object" && typeof opts.selfTest.outFile === "string"
      ? {
          outFile: opts.selfTest.outFile,
          pattern: typeof opts.selfTest.pattern === "string" ? opts.selfTest.pattern : "**/*.ts",
          fixtureRel: typeof opts.selfTest.fixtureRel === "string" ? opts.selfTest.fixtureRel : "",
        }
      : undefined;

  return {
    backend,
    httpUrl,
    esPath,
    esInstance,
    fallback,
    maxResults: toInt(raw.maxResults, DEFAULTS.maxResults, 1, 100_000, "maxResults", warnings),
    timeoutMs: toInt(raw.timeoutMs, DEFAULTS.timeoutMs, 50, 120_000, "timeoutMs", warnings),
    maxOutputBytes: toInt(raw.maxOutputBytes, DEFAULTS.maxOutputBytes, 1024, 64 * 1024 * 1024, "maxOutputBytes", warnings),
    probeCacheMs: toInt(raw.probeCacheMs, DEFAULTS.probeCacheMs, 0, 600_000, "probeCacheMs", warnings),
    allowExternalPaths: toBool(raw.allowExternalPaths, DEFAULTS.allowExternalPaths),
    excludeDirs,
    respectGitignore: toBool(raw.respectGitignore, DEFAULTS.respectGitignore),
    caseSensitive: toBool(raw.caseSensitive, DEFAULTS.caseSensitive),
    maxDepth: toInt(raw.maxDepth, DEFAULTS.maxDepth, 1, 1024, "maxDepth", warnings),
    debug: toBool(raw.debug, env?.OPENCODE_EVERYTHING_GLOB_DEBUG === "1" || DEFAULTS.debug),
    esArgsPrefix,
    selfTest,
    warnings,
  };
}
