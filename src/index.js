import path from "node:path";
import { normalizeOptions } from "./config.js";
import { createMeter } from "./metrics.js";
import { searchSchema } from "./search-options.js";
import { createGlobExecutor, SELF_EXECUTE, DEFAULT_GLOB_DESCRIPTION } from "./executor.js";
import { runInServerSelfTest, registerSelfTestRpc } from "./selftest.js";

export const PLUGIN_ID = "opencode-everything-glob";

/**
 * 注册 glob 覆盖：
 * - 优先使用 ctx.tool.transform 的 editor.update("glob", draft => ...)：保留内置 input/output Effect Schema
 *   （模型侧 JSON Schema 与返回 output 校验与原生完全一致），draft.execute 在替换前为 vt(原内置 execute) 的 Promise 函数，
 *   捕获后直接作为 fallback='builtin' 的无递归委托函数。
 * - 每次 transform 重放都从 initial 状态重建（OpenCode State 注册表语义），因此 draft.execute 始终是原内置实现，不会捕获自身。
 * - 若环境不支持 update 或 glob 不存在，退回 editor.add（自带 JSON Schema input）。
 * - 完全不触碰 "grep"。
 */
export async function setup(ctx, factoryOptions = {}) {
  if (!ctx || typeof ctx !== "object") {
    throw new Error(`${PLUGIN_ID}: invalid plugin context`);
  }
  const mergedOptions = { ...(ctx.options && typeof ctx.options === "object" ? ctx.options : {}), ...factoryOptions };
  const cfg = normalizeOptions(mergedOptions, process.env);

  const workspaceDir =
    ctx.location && typeof ctx.location.directory === "string" && ctx.location.directory
      ? ctx.location.directory
      : process.cwd();
  const normWorkspace = path.resolve(workspaceDir);

  const exec = createGlobExecutor({ ctx, cfg, workspaceDir: normWorkspace });
  const cache = { name: null, until: 0 };
  const globMeter = createMeter();
  const searchMeter = createMeter();

  for (const w of cfg.warnings) {
    process.stderr.write(`[opencode-everything-glob] option warning: ${w}\n`);
  }

  const registration = await ctx.tool.transform((editor) => {
    let didUpdate = false;
    let capturedBuiltin = null;

    const makeToolExecute = (keepOutputSchema) => {
      const fn = (input, toolCtx) => globMeter(() => exec.executeCore(input, toolCtx, { keepOutputSchema, cache }));
      fn[SELF_EXECUTE] = true;
      return fn;
    };

    if (typeof editor.update === "function") {
      editor.update("glob", (draft) => {
        didUpdate = true;
        // 在覆盖前捕获：OpenCode Promise 桥中 draft.execute 是 vt(原内置 execute)
        const prevExec = draft.execute;
        if (typeof prevExec === "function" && !prevExec[SELF_EXECUTE]) {
          capturedBuiltin = prevExec;
        }
        const keepOutputSchema = draft.output !== undefined && draft.output !== null;
        draft.description = DEFAULT_GLOB_DESCRIPTION;
        draft.options = { ...(draft.options && typeof draft.options === "object" ? draft.options : {}), codemode: false };
        // 绝不修改 draft.input / draft.output：保持内置 pattern/path/hidden/limit schema 与输出 schema 原样
        draft.execute = makeToolExecute(keepOutputSchema);
      });
    }

    if (capturedBuiltin) {
      exec.state.builtinExecute = capturedBuiltin;
    }

    if (!didUpdate) {
      // fallback 注册路径（如旧版 editor 不支持 update 或 glob 尚未注册）：先取已存在工具作候选 fallback，再 add 同名覆盖
      const existing = typeof editor.get === "function" ? editor.get("glob") : undefined;
      if (existing && typeof existing.execute === "function" && !existing.execute[SELF_EXECUTE]) {
        exec.state.builtinExecute = existing.execute;
      }
      editor.add({
        name: "glob",
        description: DEFAULT_GLOB_DESCRIPTION,
        options: { codemode: false },
        input: {
          type: "object",
          properties: {
            pattern: { type: "string", description: "Glob pattern to match files against" },
            path: { type: "string", description: "Directory to search. Defaults to the current working directory." },
            hidden: { type: "boolean", description: "Include hidden files and directories (default: false)." },
            limit: { type: "integer", minimum: 0, description: `Maximum number of matching files to return (default: ${cfg.maxResults})` },
          },
          required: ["pattern"],
        },
        execute: makeToolExecute(false),
      });
    }
    editor.add({
      name: "everything_search",
      description: "Search the Windows Everything index by literal filename keyword, extension, file/directory type, size in bytes or modification time. Prefer this over shell listings for filtered or sorted results. Specify a narrow directory; external paths require permission. Requires the Rust helper and running Everything. Use grep for file contents.",
      options: { codemode: false },
      input: searchSchema,
      execute: (input, toolCtx) => searchMeter(() => exec.search(input, toolCtx)),
    });
  });

  process.stderr.write(
    `[opencode-everything-glob] active: glob + everything_search (grep untouched); backend=${cfg.backend}, fallback=${cfg.fallback}, ` +
      `maxResults=${cfg.maxResults}, timeoutMs=${cfg.timeoutMs}, dir=${normWorkspace}\n`,
  );

  let selfTestRpcReg = null;
  if (cfg.selfTest) {
    // 先注册 RPC，再写入启动报告，避免测试端看到报告时接口尚不可用。
    selfTestRpcReg = await registerSelfTestRpc({ ctx, workspaceDir: normWorkspace, executeCore: exec.executeCore });
    // 超时兜底，绝不让自检挂住服务端启动；结束后清理定时器
    let timer;
    try {
      await Promise.race([
        runInServerSelfTest({ ctx, workspaceDir: normWorkspace, cfg, executeCore: exec.executeCore }),
        new Promise((resolve) => {
          timer = setTimeout(resolve, 15_000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // 返回清理函数：插件卸载/重载时 OpenCode 会调用；同时注册本身的 scope 也会自动 dispose（幂等）
  return async () => {
    if (selfTestRpcReg && typeof selfTestRpcReg.dispose === "function") {
      await selfTestRpcReg.dispose();
    }
    if (registration && typeof registration.dispose === "function") {
      await registration.dispose();
    }
  };
}

/**
 * 工厂函数：允许编程式调用时固定 options（优先级高于配置文件 ctx.options）。
 */
export function createPlugin(options = {}) {
  return {
    id: PLUGIN_ID,
    setup: (ctx) => setup(ctx, options),
  };
}
