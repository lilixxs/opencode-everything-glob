import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AsyncLocalStorage } from "node:async_hooks";
import { compileGlob, GlobPatternError } from "./glob.js";
import { searchEverythingHttp } from "./backends/http.js";
import { searchEverythingEs } from "./backends/es.js";
import { buildEverythingQuery, computeBackendFetchCount } from "./query.js";
import { loadGitignoreRules } from "./ignore.js";
import { filterAndFormatCandidates } from "./filter.js";
import { searchFastWalk } from "./walk.js";
import { briefError, createDeadline, isPathInsideOrEqual, safeRealpath } from "./util.js";

/** 标记本插件的 execute 函数，防止在异常注册器/测试中把自身误当作内置 glob 捕获。 */
export const SELF_EXECUTE = Symbol.for("opencode-everything-glob.self-execute");

export const DEFAULT_GLOB_DESCRIPTION =
  'Search file paths using a glob pattern (examples: "**/*.ts", "src/**/*.tsx").';

/**
 * 构造独立于工具注册表的 glob 执行核心。
 * 安全约束：
 * - 输入校验、路径范围边界、权限断言均在 fallback try/catch 之外执行，回退绝不绕过权限或边界
 * - fallback='builtin' 调用的是替换前捕获的原内置 execute（直接函数引用），并叠加 AsyncLocalStorage 防重入保护
 * - 任何回退路径都不会通过工具名调用 glob 工具本身
 */
export function createGlobExecutor({ ctx, cfg, workspaceDir }) {
  const workspaceReal = safeRealpath(workspaceDir) ?? path.resolve(workspaceDir);
  const fallbackDepth = new AsyncLocalStorage();
  const state = {
    builtinExecute: null,
    lastLoggedFailureKey: "",
  };

  const logInfo = (msg) => {
    // 插件运行状态日志输出到 stderr（OpenCode serve 的 stdout 仅保留服务启动信息，避免干扰 stdio/解析器）
    process.stderr.write(`[opencode-everything-glob] ${msg}\n`);
  };

  function logFallbackOnce(reason) {
    const key = `${cfg.backend}|${cfg.fallback}|${reason.slice(0, 80)}`;
    if (cfg.debug || state.lastLoggedFailureKey !== key) {
      state.lastLoggedFailureKey = key;
      logInfo(`backend failed; using fallback="${cfg.fallback}": ${reason}`);
    }
  };

  function formatPlain(entries, limit, truncatedExtra, extraMeta) {
    const output = entries.slice(0, limit).map((e) => ({ path: e.path, type: e.type }));
    const truncated = entries.length > limit || truncatedExtra;
    const lines = output.length === 0 ? ["No files found"] : output.map((e) => path.resolve(workspaceDir, e.path));
    if (truncated) {
      lines.push("", `(Results are truncated: showing first ${output.length} results. Consider using a more specific path or pattern.)`);
    }
    return {
      output,
      content: lines.join("\n"),
      metadata: { count: output.length, truncated, ...extraMeta },
    };
  }

  async function runOneBackend(name, { query, fetchCount, signal, timeoutMs }) {
    if (name === "http") {
      return {
        ...(await searchEverythingHttp({
          httpUrl: cfg.httpUrl,
          query,
          count: fetchCount,
          timeoutMs,
          signal,
        })),
        backendName: "http",
      };
    }
    return {
      ...(await searchEverythingEs({
        esPath: cfg.esPath,
        esArgsPrefix: cfg.esArgsPrefix,
        esInstance: cfg.esInstance,
        query,
        count: fetchCount,
        timeoutMs,
        signal,
        maxOutputBytes: cfg.maxOutputBytes,
      })),
      backendName: "es",
    };
  }

  async function runEverythingStage({ query, fetchCount, callerSignal, cache }) {
    // 整体预算：auto 模式下 http+es 两次尝试合计不超过 cfg.timeoutMs
    const deadline = createDeadline(cfg.timeoutMs, callerSignal, "Everything backend stage");
    try {
      let order;
      if (cfg.backend === "http") order = ["http"];
      else if (cfg.backend === "es") order = ["es"];
      else {
        const preferred = cache.name && Date.now() < cache.until ? cache.name : null;
        order = preferred ? [preferred, preferred === "http" ? "es" : "http"] : ["http", "es"];
      }

      const errors = [];
      for (const name of order) {
        if (callerSignal?.aborted) throw callerSignal.reason ?? new Error("Aborted");
        if (deadline.signal.aborted || Date.now() >= deadline.deadlineAt) {
          errors.push(`${name}: skipped (overall timeout budget exhausted)`);
          continue;
        }
        const remainingMs = Math.max(50, Math.min(cfg.timeoutMs, deadline.deadlineAt - Date.now()));
        try {
          const result = await runOneBackend(name, { query, fetchCount, signal: deadline.signal, timeoutMs: remainingMs });
          // 成功则更新 auto 后端缓存
          if (cfg.backend === "auto" && cfg.probeCacheMs > 0) {
            cache.name = name;
            cache.until = Date.now() + cfg.probeCacheMs;
          }
          return result;
        } catch (err) {
          if (callerSignal?.aborted) throw err;
          errors.push(`${name}: ${briefError(err, 180)}`);
          if (cache.name === name) cache.until = 0; // 失败使缓存失效
        }
      }
      throw new Error(errors.join("; ") || "No Everything backend attempted");
    } finally {
      deadline.clear();
    }
  }

  async function runFastWalkFallback({ matcher, gitignoreRules, searchRoot, searchReal, limit, signal, extraMeta }) {
    // 多收集一部分候选，给 realpath/边界/忽略规则过滤留出余量
    const collectLimit = Math.min(Math.max(limit * 8, limit + 50), 5000);
    const walked = await searchFastWalk({
      searchRoot,
      matchRel: (rel) => matcher.test(rel),
      excludeDirs: cfg.excludeDirs,
      literalSegments: matcher.literalSegments,
      gitignoreRules,
      maxDepth: cfg.maxDepth,
      timeoutMs: Math.max(cfg.timeoutMs, 1000),
      signal,
      collectLimit,
    });
    return filterAndFormatCandidates({
      candidates: walked.candidates,
      searchRoot,
      searchReal,
      workspaceDir,
      workspaceReal,
      allowExternalPaths: cfg.allowExternalPaths,
      matcher,
      excludeDirs: cfg.excludeDirs,
      gitignoreRules,
      limit,
      backendMayHaveMore: walked.truncated || walked.timedOut,
      extraMetadata: { backend: "fast-walk", ...extraMeta, ...(walked.timedOut ? { walkTimedOut: true } : {}) },
    });
  }

  async function executeCore(input, toolCtx = {}, runtimeOpts = {}) {
    const keepOutputSchema = runtimeOpts.keepOutputSchema !== false;
    const r = await runInternal(input, toolCtx, runtimeOpts);
    if (keepOutputSchema) {
      if (!("output" in r)) {
        return { output: [], ...r, metadata: { ...(r.metadata || {}), count: 0 } };
      }
      return r;
    }
    // 无 output schema 时严格不返回 output 字段（宿主 F8 校验规则）
    const rest = { ...r };
    delete rest.output;
    return rest;
  }

  async function runInternal(input, toolCtx = {}, runtimeOpts = {}) {
    const pattern = input?.pattern;
    if (typeof pattern !== "string" || pattern.length === 0) {
      throw new Error('Invalid arguments for tool "glob": "pattern" must be a non-empty string');
    }

    const rawLimit = input.limit === undefined || input.limit === null ? cfg.maxResults : Number(input.limit);
    if (!Number.isFinite(rawLimit) || rawLimit < 0) {
      throw new Error('Invalid "limit" for tool "glob": expected a non-negative integer');
    }
    const limit = Math.min(Math.floor(rawLimit), cfg.maxResults);

    // 1. 路径解析与工作区边界（绝不走 fallback）
    let rawPath = input.path === undefined || input.path === null ? "." : input.path;
    if (typeof rawPath !== "string") {
      throw new Error('Invalid "path" for tool "glob": expected a string');
    }
    if (rawPath.startsWith("file://")) {
      rawPath = fileURLToPath(rawPath);
    } else {
      const schemeMatch = /^([a-zA-Z][a-zA-Z0-9_-]+):/.exec(rawPath);
      if (schemeMatch && schemeMatch[1].length > 1) {
        throw new Error(`Non-local path scheme "${schemeMatch[1]}:" is not supported by ${"opencode-everything-glob"} (local NTFS paths only)`);
      }
      if (/^[a-zA-Z]:(?![\\/])/.test(rawPath)) {
        throw new Error(`Drive-relative path is ambiguous and not supported: "${rawPath}" (use an absolute or workspace-relative path)`);
      }
    }

    const searchRoot = path.resolve(workspaceDir, rawPath || ".");
    const searchReal = safeRealpath(searchRoot);
    if (!searchReal) {
      throw new Error(`Search path does not exist: ${rawPath}`);
    }
    let rootStat;
    try {
      rootStat = fs.statSync(searchReal);
    } catch {
      throw new Error(`Search path is not accessible: ${rawPath}`);
    }
    if (!rootStat.isDirectory()) {
      throw new Error(`Search path is not a directory: ${rawPath}`);
    }

    const insideWorkspace = isPathInsideOrEqual(workspaceReal, searchReal);
    if (!insideWorkspace && !cfg.allowExternalPaths) {
      throw new Error(
        `Search path is outside workspace: "${rawPath}" resolves to "${searchRoot}" (workspace "${workspaceDir}"). ` +
          "Set plugin option allowExternalPaths=true to allow external paths (still subject to permissions and containment filtering).",
      );
    }

    // 2. 权限断言（内置语义：action="glob", resources=[pattern]；外部目录附加 external_directory）。拒绝绝不触发回退。
    if (typeof ctx?.permission?.assert === "function" && typeof toolCtx?.sessionID === "string" && toolCtx.sessionID.length > 0) {
      const permReq = {
        sessionID: toolCtx.sessionID,
        action: "glob",
        resources: [pattern],
        save: ["*"],
        metadata: {
          root: input.path ?? ".",
          path: input.path ?? null,
          hidden: input.hidden ?? false,
          limit: input.limit ?? null,
        },
      };
      if (typeof toolCtx.agent === "string" && toolCtx.agent) permReq.agent = toolCtx.agent;
      if (typeof toolCtx.messageID === "string" && toolCtx.messageID && typeof toolCtx.id === "string" && toolCtx.id) {
        permReq.source = { type: "tool", messageID: toolCtx.messageID, id: toolCtx.id };
      }
      await ctx.permission.assert(permReq);
      if (!insideWorkspace) {
        const extReq = { ...permReq, action: "external_directory", resources: [searchRoot], metadata: { path: searchRoot, reason: "glob external path" } };
        await ctx.permission.assert(extReq);
      }
    }

    if (limit === 0) {
      return {
        output: [],
        content: "No files found",
        metadata: { count: 0, truncated: false, backend: "none" },
      };
    }

    // 3. glob 编译（非法 glob 属于输入错误，与内置一致报错）
    let matcher;
    try {
      matcher = compileGlob(pattern, { dot: input.hidden === true, nocase: !cfg.caseSensitive });
    } catch (err) {
      if (err instanceof GlobPatternError) throw new Error(`Invalid glob in pattern "${pattern}": ${err.message}`);
      throw err;
    }
    const gitignoreRules = cfg.respectGitignore ? loadGitignoreRules(searchRoot) : [];
    const { query } = buildEverythingQuery(pattern, searchRoot);
    const fetchCount = computeBackendFetchCount(limit);
    const cache = runtimeOpts.cache ?? { name: null, until: 0 };

    // 4. Everything 后端尝试 + 失败回退（仅包住后端阶段，权限与边界错误已在上面直接抛出）
    try {
      const r = await runEverythingStage({ query, fetchCount, callerSignal: toolCtx?.signal, cache });
      const backendMayHaveMore =
        r.totalResults !== null && r.totalResults !== undefined
          ? r.totalResults > r.fetchedCount
          : r.fetchedCount >= fetchCount;
      return filterAndFormatCandidates({
        candidates: r.items,
        searchRoot,
        searchReal,
        workspaceDir,
        workspaceReal,
        allowExternalPaths: cfg.allowExternalPaths,
        matcher,
        excludeDirs: cfg.excludeDirs,
        gitignoreRules,
        limit,
        backendMayHaveMore,
        extraMetadata: { backend: r.backendName },
      });
    } catch (backendErr) {
      if (toolCtx?.signal?.aborted) throw backendErr;
      const reason = briefError(backendErr);

      if (cfg.fallback === "error") {
        throw new Error(`Everything glob backend failed (fallback='error'): ${reason}`, { cause: backendErr });
      }

      logFallbackOnce(reason);

      if (cfg.fallback === "builtin") {
        const depth = fallbackDepth.getStore() ?? 0;
        const fn = state.builtinExecute;
        if (fn && typeof fn === "function" && !fn[SELF_EXECUTE] && depth === 0) {
          const result = await fallbackDepth.run(depth + 1, () =>
            fn(input, {
              ...toolCtx,
              signal: toolCtx?.signal ?? new AbortController().signal,
              progress: typeof toolCtx?.progress === "function" ? toolCtx.progress : () => {},
            }),
          );
          // 原内置 execute（Effect 经 vt 包装后）resolve 为 { output, content, metadata }
          if (result && typeof result === "object" && Array.isArray(result.output)) {
            const meta = { ...(result.metadata && typeof result.metadata === "object" ? result.metadata : {}), backend: "builtin", fallbackReason: reason };
            return {
              output: result.output,
              content: typeof result.content === "string" ? result.content : formatBuiltinContent(result.output, workspaceDir),
              metadata: meta,
            };
          }
          // 若返回非标准结构（仅异常 mock/第三方内置），降级为空 output + 可读文本
          const text = typeof result === "string" ? result : JSON.stringify(result);
          return {
            output: [],
            content: text,
            metadata: { count: 0, truncated: false, backend: "builtin", fallbackReason: reason },
          };
        }
        // 无内置实现可委托（或检测到重入）：自动改用自实现 fast-walk，绝不递归
        return runFastWalkFallback({
          matcher,
          gitignoreRules,
          searchRoot,
          searchReal,
          limit,
          signal: toolCtx?.signal,
          extraMeta: { fallbackReason: reason, fallbackNote: fn ? "builtin fallback reentrant; used fast-walk" : "builtin execute unavailable; used fast-walk" },
        });
      }

      // fallback === 'fast-walk'
      return runFastWalkFallback({
        matcher,
        gitignoreRules,
        searchRoot,
        searchReal,
        limit,
        signal: toolCtx?.signal,
        extraMeta: { fallbackReason: reason },
      });
    }
  }

  const wrappedExecute = async (input, toolCtx, runtimeOpts) => executeCore(input, toolCtx, runtimeOpts);
  wrappedExecute[SELF_EXECUTE] = true;

  return { executeCore, wrappedExecute, state, workspaceDir, workspaceReal, cfg };
}

function formatBuiltinContent(output, workspaceDir) {
  const lines = output.length === 0 ? ["No files found"] : output.map((e) => path.resolve(workspaceDir, e.path ?? ""));
  return lines.join("\n");
}
