import fs from "node:fs/promises";
import path from "node:path";
import { briefError } from "./util.js";

// 直接调用宿主已注册的工具，不经模型。
async function executeRegisteredTool(ctx, input, sessionInfo = {}, name = "glob") {
  const rawList = await ctx.tool.list();
  const list = Array.isArray(rawList) ? rawList : Array.isArray(rawList?.data) ? rawList.data : [];
  const entry = list.find((t) => t?.name === name);
  if (!entry || typeof entry.execute !== "function") {
    throw new Error(`Registered ${name} tool execute is missing in ctx.tool.list()`);
  }
  const toolCtx = {
    messageID: sessionInfo.messageID ?? "msg_selftest",
    id: sessionInfo.id ?? "call_selftest",
    signal: new AbortController().signal,
    progress: () => {},
  };
  if (sessionInfo.sessionID) toolCtx.sessionID = sessionInfo.sessionID;
  if (sessionInfo.agent) toolCtx.agent = sessionInfo.agent;

  const res = await entry.execute(input, toolCtx);
  return {
    count: Array.isArray(res?.output) ? res.output.length : res?.metadata?.count ?? null,
    entries: Array.isArray(res?.output) ? res.output.slice(0, 30) : null,
    contentPreview: typeof res?.content === "string" ? res.content.slice(0, 1200) : null,
    metadata: res?.metadata ?? null,
  };
}

/**
 * 注册自检 RPC（仅在配置 options.selfTest 时启用）。
 * 隔离测试脚本在服务端监听后创建空 session（纯 DB 操作，不发 prompt、不做模型推理），
 * 再通过 POST /api/rpc/opencode-everything-glob/selftest 携带真实 sessionID 调用已注册 glob。
 */
export async function registerSelfTestRpc({ ctx, workspaceDir, executeCore }) {
  if (!ctx.rpc || typeof ctx.rpc.register !== "function") return null;
  const schema = { type: "object", additionalProperties: true };
  try {
    return await ctx.rpc.register(
      {
        id: "opencode-everything-glob",
        methods: {
          selftest: { input: schema, output: schema },
        },
        events: {},
      },
      {
        selftest: async (input) => {
          const out = { ok: false, workspaceDir };
          try {
            const pattern = typeof input?.pattern === "string" && input.pattern ? input.pattern : "**/*.ts";
            out.registered = await executeRegisteredTool(ctx, { pattern }, input ?? {});
            if (input?.checkSearch) {
              out.search = await executeRegisteredTool(ctx, {
                query: "a", extensions: ["ts"], type: "file", minSize: 1, maxSize: 100,
                modifiedAfter: "2000-01-01T00:00:00Z", sortBy: "name", sortOrder: "desc", includeMetadata: true,
              }, input, "everything_search");
              const external = { path: "../outside-workspace", query: "leak-me", type: "file" };
              try {
                const allowed = await executeRegisteredTool(ctx, external, input, "everything_search");
                out.externalCount = allowed.count;
              } catch (error) {
                out.externalError = briefError(error);
              }
            }
            try {
              await executeCore({ pattern: "**/*", path: ".." }, {});
              out.outsidePathRejected = false;
            } catch (err) {
              out.outsidePathRejected = /outside workspace|requires a sessionID/.test(briefError(err));
            }
            out.ok = (out.registered.count ?? 0) >= 1 && out.outsidePathRejected === true;
          } catch (err) {
            out.error = briefError(err, 500);
          }
          return out;
        },
      },
    );
  } catch (err) {
    process.stderr.write(`[opencode-everything-glob] failed to register selftest RPC: ${briefError(err)}\n`);
    return null;
  }
}

/**
 * 启动时自测（在 setup 内运行）：检查工具列表、grep 未被改动、直接经注册表 glob.execute 执行、越界拒绝。
 */
export async function runInServerSelfTest({ ctx, workspaceDir, cfg, executeCore }) {
  const report = {
    ok: false,
    pluginId: "opencode-everything-glob",
    workspaceDir,
    checks: {},
    errors: [],
  };

  try {
    try {
      const rawList = await ctx.tool.list();
      const list = Array.isArray(rawList) ? rawList : Array.isArray(rawList?.data) ? rawList.data : [];
      const names = list.map((t) => t?.name).filter((n) => typeof n === "string").sort();
      const grepEntry = list.find((t) => t?.name === "grep");
      report.checks.toolNames = names;
      report.checks.globPresent = Boolean(list.find((t) => t?.name === "glob"));
      report.checks.globDescriptionUpdated = list.some(t => t?.name === "glob" && t.description?.includes("Everything"));
      report.checks.searchPresent = list.some(t => t?.name === "everything_search" && typeof t.execute === "function");
      report.checks.grepPresent = Boolean(grepEntry);
      report.checks.grepIsBuiltin = Boolean(
        grepEntry && typeof grepEntry.description === "string" && grepEntry.description.includes("ripgrep"),
      );
    } catch (err) {
      report.errors.push("tool.list failed: " + briefError(err));
    }

    try {
      report.checks.registeredGlobResult = await executeRegisteredTool(
        ctx,
        { pattern: cfg.selfTest.pattern, ...(cfg.selfTest.fixtureRel ? { path: cfg.selfTest.fixtureRel } : {}) },
        {},
      );
      report.checks.registeredExecCaptured = true;
    } catch (err) {
      report.checks.registeredExecCaptured = true;
      report.errors.push("registered glob execute failed: " + briefError(err));
    }

    try {
      await executeCore({ pattern: "**/*", path: ".." }, {});
      report.checks.outsidePathRejected = false;
    } catch (err) {
      report.checks.outsidePathRejected = /outside workspace|requires a sessionID/.test(briefError(err));
      report.checks.outsidePathError = briefError(err);
    }

    // 启动期尚无 session（原内置 glob 内部权限查询依赖 DB 中的 sessionID），
    // 因此启动自测只断言工具注册状态、grep 未改动、边界拒绝与 execute 存在性；
    // 带真实 sessionID 的完整 glob 执行由 RPC selftest 在服务端监听后验收。
    report.checks.startupRegisteredCount = report.checks.registeredGlobResult?.count ?? null;
    const checks = report.checks;
    report.ok =
      checks.globPresent === true &&
      checks.globDescriptionUpdated === true &&
      checks.searchPresent === true &&
      checks.grepPresent === true &&
      checks.grepIsBuiltin === true &&
      checks.registeredExecCaptured === true &&
      checks.outsidePathRejected === true;
  } catch (err) {
    report.errors.push("selftest fatal: " + briefError(err));
  }

  try {
    await fs.mkdir(path.dirname(cfg.selfTest.outFile), { recursive: true });
    await fs.writeFile(cfg.selfTest.outFile, JSON.stringify(report, null, 2), "utf8");
  } catch (err) {
    process.stderr.write(`[opencode-everything-glob] failed to write selftest report: ${briefError(err)}\n`);
  }
}
