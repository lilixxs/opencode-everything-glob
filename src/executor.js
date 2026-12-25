import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AsyncLocalStorage } from "node:async_hooks";
import { compileGlob, expandBraces, GlobPatternError } from "./glob.js";
import { nativeAvailable } from "./backends/native.js";
import { runNative } from "./native-queue.js";
import { createSelection, sizeBands } from "./search-options.js";
import { searchEverythingHttp } from "./backends/http.js";
import { searchEverythingEs } from "./backends/es.js";
import { buildEverythingQuery, computeBackendFetchCount } from "./query.js";
import { loadGitignoreRules } from "./ignore.js";
import { filterAndFormatCandidates } from "./filter.js";
import { isExcludedDirName, searchFastWalk } from "./walk.js";
import { briefError, createDeadline, isPathInsideOrEqual, safeRealpath } from "./util.js";

/** 标记本插件的 execute 函数，防止在异常注册器/测试中把自身误当作内置 glob 捕获。 */
export const SELF_EXECUTE = Symbol.for("opencode-everything-glob.self-execute");

export const DEFAULT_GLOB_DESCRIPTION =
  'Find paths by glob (e.g. "**/*.ts", "src/**/*.{js,tsx}") with Windows Everything index acceleration when available. Prefer glob over recursive shell listings for path patterns. Use everything_search for filename keywords, sizes, dates or sorted results, grep for contents, and read for known paths.';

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

  async function runOneBackend(name, { query, root, fetchCount, signal, timeoutMs, filter }) {
    if (name === "ipc") {
      // 只保留精筛命中项和当前页。排除目录可能占满若干整页。
      const entries = [], seen = new Set();
      let offset = 0, size = Math.min(fetchCount, 1024), retainedBytes = 0;
      for (;;) {
        signal.throwIfAborted();
        const ipc = { text: query, instance: cfg.esInstance, maxBytes: cfg.maxOutputBytes, timeoutMs, offset };
        const page = await runNative({request: {root, limit: size, ipc}, signal, timeoutMs, maxOutputBytes: cfg.maxOutputBytes});
        signal.throwIfAborted();
        if (filter.searchRoot !== root) {
          for (const item of page.items) item.fullPath = path.join(filter.searchRoot, path.relative(root, item.fullPath));
        }
        if (filter.selection) {
          // 小目录一次完成。探测页未覆盖全部候选时改查互斥分段，避免重复计算。
          if (filter.probe && page.truncated) return { needsBands: true };
          filterAndFormatCandidates({ ...filter, candidates: page.items });
          if (Date.now() >= filter.deadlineAt) throw new Error("Everything search timed out");
          if (!page.truncated) return { backendName: "ipc" };
        } else {
          const previous = entries.length;
          const formatted = filterAndFormatCandidates({ ...filter, entries, seen, deferPartial: true, candidates: page.items,
            backendMayHaveMore: page.truncated, extraMetadata: { backend: "ipc" } });
          for (let i = previous; i < entries.length; i++) {
            retainedBytes += Buffer.byteLength(entries[i].path) + 1;
            if (retainedBytes > cfg.maxOutputBytes) throw new Error("IPC results exceeded maxOutputBytes");
          }
          if (formatted) return { backendName: "ipc", formatted };
        }
        const consumed = page.items.length + page.skipped;
        if (!consumed || consumed > size) throw new Error("Invalid Everything IPC page size");
        offset += consumed;
        size = Math.min(size * 2, 1024);
      }
    }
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

  async function runEverythingStage({ pattern, searchRoot, root, fetchCount, callerSignal, cache, filter }) {
    // 所有索引后端共享一次查询的超时预算。
    const deadline = createDeadline(cfg.timeoutMs, callerSignal, "Everything backend stage");
    try {
      let order;
      if (cfg.backend !== "auto") order = [cfg.backend];
      else {
        const configured = cfg.esPath !== "es.exe" || cfg.esArgsPrefix.length > 0 || cfg.esInstance ||
          cfg.httpUrl !== "http://127.0.0.1:8080";
        order = !configured && nativeAvailable() ? ["ipc", "http", "es"] : ["http", "es"];
        const preferred = cache.name && Date.now() < cache.until ? cache.name : null;
        if (order.includes(preferred)) order = [preferred, ...order.filter(name => name !== preferred)];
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
          const { query } = buildEverythingQuery(pattern, name === "ipc" ? root : searchRoot, name === "ipc");
          const result = await runOneBackend(name, { query, root, fetchCount, signal: deadline.signal, timeoutMs: remainingMs, filter });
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

    const { searchRoot, searchReal } = await authorize(input, toolCtx, pattern);
    return runGlob(input, toolCtx, runtimeOpts, pattern, limit, searchRoot, searchReal);
  }

  async function authorize(input, toolCtx, pattern, advanced = false) {
    toolCtx.signal?.throwIfAborted();
    let rawPath = input.path === undefined || input.path === null ? "." : input.path;
    if (typeof rawPath !== "string") {
      throw new Error('Invalid "path": expected a string');
    }
    if (rawPath.startsWith("file://")) {
      rawPath = fileURLToPath(rawPath);
    } else {
      const schemeMatch = /^([a-zA-Z][a-zA-Z0-9_-]+):/.exec(rawPath);
      if (schemeMatch && schemeMatch[1].length > 1) {
        throw new Error(`Non-local path scheme "${schemeMatch[1]}:" is not supported (local paths only)`);
      }
      if (/^[a-zA-Z]:(?![\\/])/.test(rawPath)) {
        throw new Error(`Drive-relative path is ambiguous and not supported: "${rawPath}" (use an absolute or workspace-relative path)`);
      }
    }

    const searchRoot = path.resolve(workspaceDir, rawPath || ".");
    // 在 realpath/stat 之前拒绝 UNC 和设备路径，避免未授权的网络访问。
    if (process.platform === "win32" && searchRoot.startsWith("\\\\")) {
      throw new Error("Only local drive paths are supported for file search");
    }
    const canAssert = typeof ctx?.permission?.assert === "function" && typeof toolCtx.sessionID === "string" && !!toolCtx.sessionID.trim();
    const localRoot = isPathInsideOrEqual(workspaceDir, searchRoot);
    if (!localRoot) {
      if (!cfg.allowExternalPaths) throw new Error("Search path is outside workspace. Set allowExternalPaths=true to request permission.");
      if (!canAssert) {
        throw new Error("Search requires a sessionID and host permission checks");
      }
    }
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

    const insideWorkspace = localRoot && isPathInsideOrEqual(workspaceReal, searchReal);
    if (!insideWorkspace && !cfg.allowExternalPaths) {
      throw new Error(
        `Search path is outside workspace: "${rawPath}" resolves to "${searchRoot}" (workspace "${workspaceDir}"). ` +
          "Set plugin option allowExternalPaths=true to allow external paths (still subject to permissions and containment filtering).",
      );
    }

    // 2. 权限断言（内置语义：action="glob", resources=[pattern]；外部目录附加 external_directory）。拒绝绝不触发回退。
    if (canAssert) {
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
      if (advanced) await ctx.permission.assert({ ...permReq, action: "everything_search", resources: [searchReal], save: [searchReal] });
      await ctx.permission.assert(permReq);
      if (!insideWorkspace) {
        const extReq = { ...permReq, action: "external_directory", resources: [searchReal], save: [searchReal], metadata: { path: searchReal, reason: "external file search" } };
        await ctx.permission.assert(extReq);
      }
    } else if (!insideWorkspace || advanced) {
      throw new Error("Search requires a sessionID and host permission checks");
    }
    toolCtx.signal?.throwIfAborted();
    if (safeRealpath(searchRoot) !== searchReal) throw new Error("Search path changed during authorization");
    return { searchRoot, searchReal };
  }

  async function search(input, toolCtx = {}) {
    const selection = createSelection(input, cfg);
    const { searchReal } = await authorize(input, toolCtx, "**", true);
    if (!selection.limit) return { content: "No files found", metadata: {count: 0, truncated: false, backend: "none"} };
    const deadline = createDeadline(cfg.timeoutMs, toolCtx.signal, "Everything search");
    try {
      const { query } = buildEverythingQuery(selection.pattern, searchReal);
      const filter = {
        selection, deadlineAt: deadline.deadlineAt, searchRoot: searchReal, searchReal,
        workspaceDir: workspaceReal, workspaceReal, allowExternalPaths: cfg.allowExternalPaths,
        matcher: compileGlob("**", { dot: input.hidden === true }), excludeDirs: cfg.excludeDirs,
        gitignoreRules: cfg.respectGitignore ? loadGitignoreRules(searchReal) : [],
      };
      const files = input.type === "file";
      const scoped = query + (files ? " file:" : input.type === "directory" ? " folder:" : "");
      async function scan(min, max, probe = false) {
        const remaining = deadline.deadlineAt - Date.now();
        if (remaining <= 0) throw new Error("Everything search timed out");
        let text = scoped;
        if (files && min > 0) text += ` size:>=${min}`;
        if (files && max < Number.MAX_SAFE_INTEGER) text += ` size:<=${max}`;
        return runOneBackend("ipc", {query: text, root: searchReal, fetchCount: probe ? 256 : 1024,
          signal: deadline.signal, timeoutMs: remaining, filter: {...filter, probe}});
      }
      const largest = files && input.sortBy === "size" && input.sortOrder === "desc";
      const result = await scan(input.minSize, input.maxSize, largest);
      if (result.needsBands) {
        for (const { min, max } of sizeBands(input)) {
          await scan(min, max);
          if (selection.canStopAt(min)) break;
        }
      }
      return selection.finish();
    } catch (error) {
      if (deadline.isTimedOut()) throw deadline.signal.reason;
      throw error;
    } finally {
      deadline.clear();
    }
  }

  async function runGlob(input, toolCtx, runtimeOpts, pattern, limit, searchRoot, searchReal) {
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
    toolCtx?.signal?.throwIfAborted();
    const gitignoreRules = cfg.respectGitignore ? loadGitignoreRules(searchReal) : [];

    // 4. Everything 后端尝试 + 失败回退（仅包住后端阶段，权限与边界错误已在上面直接抛出）
    try {
      if (cfg.backend === "native") {
        const request = {
          root: searchReal, patterns: expandBraces(pattern), hidden: input.hidden === true,
          caseSensitive: cfg.caseSensitive, maxDepth: cfg.maxDepth, limit,
          excludeDirs: cfg.excludeDirs.filter(name => isExcludedDirName(name, cfg.excludeDirs, matcher.literalSegments)),
          rules: gitignoreRules.map(({ pattern, negated, dirOnly }) => ({ patterns: expandBraces(pattern), negated, dirOnly })),
        };
        const result = await runNative({ request, signal: toolCtx?.signal, timeoutMs: cfg.timeoutMs, maxOutputBytes: cfg.maxOutputBytes });
        toolCtx?.signal?.throwIfAborted();
        // Rust 已完成匹配和忽略规则处理。宿主仍独立复核每个结果的真实路径和类型。
        if (searchRoot !== searchReal) {
          for (const item of result.items) item.fullPath = path.join(searchRoot, path.relative(searchReal, item.fullPath));
        }
        return filterAndFormatCandidates({
          candidates: result.items, searchRoot, searchReal, workspaceDir, workspaceReal,
          allowExternalPaths: cfg.allowExternalPaths, limit, backendMayHaveMore: result.truncated,
          extraMetadata: { backend: "native", skipped: result.skipped },
        });
      }
      const fetchCount = computeBackendFetchCount(limit);
      const cache = runtimeOpts.cache ?? { name: null, until: 0 };
      const filter = {searchRoot, searchReal, workspaceDir, workspaceReal, allowExternalPaths: cfg.allowExternalPaths,
        matcher, excludeDirs: cfg.excludeDirs, gitignoreRules, limit};
      const r = await runEverythingStage({ pattern, searchRoot, root: searchReal, fetchCount, callerSignal: toolCtx?.signal, cache, filter });
      if (r.formatted) return r.formatted;
      const backendMayHaveMore = r.truncated ?? (
        r.totalResults !== null && r.totalResults !== undefined
          ? r.totalResults > r.fetchedCount
          : r.fetchedCount >= fetchCount);
      return filterAndFormatCandidates({
        candidates: r.items,
        ...filter,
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

  return { executeCore, search, wrappedExecute, state, workspaceDir, workspaceReal, cfg };
}

function formatBuiltinContent(output, workspaceDir) {
  const lines = output.length === 0 ? ["No files found"] : output.map((e) => path.resolve(workspaceDir, e.path ?? ""));
  return lines.join("\n");
}
