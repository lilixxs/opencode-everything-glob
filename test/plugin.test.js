import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import plugin, { createPlugin } from "../index.js";
import { SELF_EXECUTE } from "../src/executor.js";
import {
  makeSandbox,
  listenMockHttp,
  createMockPluginContext,
  writeFixtureFiles,
  toEverythingResults,
} from "./helpers.js";

function serveIndex(t, getItems, { extra = {}, delayMs = 0 } = {}) {
  const stats = { requests: 0, lastUrl: null };
  const p = listenMockHttp(t, (req, res) => {
    stats.requests++;
    stats.lastUrl = new URL(req.url, "http://127.0.0.1");
    const send = () => {
      try {
        const items = getItems(stats);
        const payload = { totalResults: items.totalResults ?? items.results.length, results: items.results, ...extra };
        res.writeHead(200, { "Content-Type": "application/json", Server: "Everything HTTP Server" });
        res.end(JSON.stringify(payload));
      } catch (e) {
        res.writeHead(500);
        res.end(String(e));
      }
    };
    if (delayMs > 0) setTimeout(send, delayMs);
    else send();
  });
  return { ready: p, stats };
}

test("plugin 入口契约：默认导出 { id, setup }，命名工厂 createPlugin 可用", () => {
  assert.equal(typeof plugin, "object");
  assert.equal(typeof plugin.id, "string");
  assert.equal(typeof plugin.setup, "function");
  assert.equal("effect" in plugin, false);
  const p2 = createPlugin({ backend: "http" });
  assert.equal(p2.id, plugin.id);
  assert.equal(typeof p2.setup, "function");
});

test("只替换 glob、不动 grep，并保留内置 input/output schema 与 codemode:false", async (t) => {
  const ws = makeSandbox(t, "ws");
  writeFixtureFiles(ws, ["a.ts"]);
  const { ctx, getGlob, getGrep, builtinCalls } = createMockPluginContext({
    workspaceDir: ws,
    options: { backend: "es", esPath: path.join(ws, "no-es.exe"), fallback: "fast-walk" },
  });
  const origGrep = getGrep();
  const cleanup = await plugin.setup(ctx);
  const globTool = getGlob();
  assert.equal(globTool.description, 'Search file paths using a glob pattern (examples: "**/*.ts", "src/**/*.tsx").');
  assert.deepEqual(globTool.input, { marker: "glob-input-effect-schema" });
  assert.deepEqual(globTool.output, { marker: "glob-output-effect-schema" });
  assert.equal(globTool.options.codemode, false);
  assert.equal(getGrep(), getGrep());
  assert.equal(getGrep().description, origGrep.description);
  assert.equal(typeof getGrep().execute, "function");
  assert.deepEqual(builtinCalls, []);

  // 插件卸载后内置 glob 恢复
  await cleanup();
  assert.equal(typeof getGlob().execute, "function");
  assert.equal(getGlob().input.marker, "glob-input-effect-schema");
});

test("HTTP 后端端到端：只返回 path 与工作区内的真实文件，过滤全盘噪音/过期项/点文件，格式与内置一致", async (t) => {
  const root = makeSandbox(t, "scope-root");
  const ws = path.join(root, "workspace");
  const otherDir = path.join(root, "other-outside-ws");
  writeFixtureFiles(ws, [
    "top.ts",
    "src/a.ts",
    "src/deep/b.ts",
    "src/style.js",
    ".hidden/secret.ts",
    ".root.ts",
    "node_modules/pkg/index.ts",
    "types.tsdir/placeholder.txt",
  ]);
  writeFixtureFiles(otherDir, ["leak.ts"]);
  fs.mkdirSync(path.join(ws, "src", "folder-with-ts-name.ts"), { recursive: true });

  const items = [
    path.join(ws, "top.ts"),
    path.join(ws, "src", "a.ts"),
    path.join(ws, "src", "deep", "b.ts"),
    path.join(ws, "src", "style.js"),
    path.join(ws, ".hidden", "secret.ts"),
    path.join(ws, ".root.ts"),
    path.join(ws, "node_modules", "pkg", "index.ts"),
    path.join(ws, "src", "folder-with-ts-name.ts"),
    path.join(ws, "not-on-disk-deleted.ts"), // 索引残留，磁盘上不存在
    path.join(otherDir, "leak.ts"), // 工作区外真实存在的文件
    path.join(root, "outside.ts"), // 工作区外另一个文件
    path.join(ws, "top.ts"), // 重复项
  ];
  fs.writeFileSync(path.join(root, "outside.ts"), "outside");

  const { url } = await listenMockHttp(t, (req, res) => {
    const payload = {
      totalResults: items.length,
      results: items.map((f) => ({
        type: fs.existsSync(f) && fs.statSync(f).isDirectory() ? "folder" : "file",
        name: path.basename(f),
        path: path.dirname(f),
      })),
    };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(payload));
  });

  const { ctx } = createMockPluginContext({
    workspaceDir: ws,
    options: { backend: "http", httpUrl: url, fallback: "error" },
  });
  await plugin.setup(ctx);
  const list = await ctx.tool.list();
  const glob = list.find((t) => t.name === "glob");

  // path 指定 src：只返回 src 内匹配项
  const r = await glob.execute({ pattern: "**/*.ts", path: "src" }, {});
  const expectedRel = ["src\\a.ts", path.join("src", "deep", "b.ts"), path.join("src", "folder-with-ts-name.ts")].map((p) => path.normalize(p));
  const gotRel = r.output.map((e) => path.normalize(e.path)).sort();
  assert.deepEqual(gotRel, expectedRel.sort());
  assert.ok(!r.output.some((e) => e.path.includes("outside") || e.path.includes("leak") || e.path.includes("top.ts")));
  assert.ok(!r.metadata.truncated);
  assert.equal(r.metadata.backend, "http");
  // content 为绝对路径逐行（与内置 toModelContent 一致）
  const contentLines = r.content.split("\n");
  assert.ok(contentLines.every((l) => path.isAbsolute(l)));
  for (const entry of r.output) {
    assert.ok(r.content.includes(path.resolve(ws, entry.path)));
  }
  const dirEntry = r.output.find((e) => e.type === "directory");
  assert.ok(dirEntry && dirEntry.path.includes("folder-with-ts-name.ts"));

  // 默认 hidden=false 不包含点开头的文件/目录；hidden=true 包含
  const noHidden = await glob.execute({ pattern: "**/*.ts" }, {});
  assert.ok(!noHidden.output.some((e) => e.path.includes(".hidden") || e.path.includes(".root.ts")));
  assert.ok(!noHidden.output.some((e) => e.path.includes("node_modules")));

  const withHidden = await glob.execute({ pattern: "**/*.ts", hidden: true }, {});
  assert.ok(withHidden.output.some((e) => e.path.includes(".hidden")));
  assert.ok(withHidden.output.some((e) => path.basename(e.path) === ".root.ts"));
});

test("工作区外 path 默认拒绝（即使 fallback='builtin' 也不触发回退）；allowExternalPaths=true 时仍需权限且限定范围", async (t) => {
  const root = makeSandbox(t, "ext");
  const ws = path.join(root, "ws");
  const ext = path.join(root, "external");
  writeFixtureFiles(ws, ["inside/a.ts"]);
  writeFixtureFiles(ext, ["outside.ts", "sub/nested.ts"]);

  const { url } = await listenMockHttp(t, (req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        totalResults: 2,
        results: toEverythingResults([
          { fullPath: path.join(ext, "outside.ts") },
          { fullPath: path.join(ws, "inside", "a.ts") },
        ]),
      }),
    );
  });

  // 1) 默认拒绝，builtin 不被调用
  const m1 = createMockPluginContext({
    workspaceDir: ws,
    options: { backend: "http", httpUrl: url, fallback: "builtin" },
  });
  await plugin.setup(m1.ctx);
  let g1 = m1.getGlob();
  await assert.rejects(g1.execute({ pattern: "*.ts", path: ext }, {}), /outside workspace/);
  assert.equal(m1.builtinCalls.length, 0, "工作区外路径拒绝时绝不能回退到内置 glob 绕过边界");

  // 2) allowExternalPaths=true：返回外部 path 下结果，且调用 external_directory 权限断言
  const permActions = [];
  const m2 = createMockPluginContext({
    workspaceDir: ws,
    options: { backend: "http", httpUrl: url, fallback: "error", allowExternalPaths: true },
    permissionImpl: async (req) => {
      permActions.push(req.action);
      return { effect: "allow" };
    },
  });
  await plugin.setup(m2.ctx);
  const r = await m2.getGlob().execute({ pattern: "*.ts", path: ext }, { sessionID: "ses_allow_test", agent: "general" });
  assert.equal(r.output.length, 1);
  assert.equal(path.resolve(ws, r.output[0].path), path.join(ext, "outside.ts"));
  assert.ok(permActions.includes("glob"));
  assert.ok(permActions.includes("external_directory"));
});

test("权限断言：action=glob、resource 为 pattern；权限拒绝不回退到任何后端", async (t) => {
  const ws = makeSandbox(t, "perm-ws");
  writeFixtureFiles(ws, ["src/secret.ts"]);
  const reqs = [];
  const m = createMockPluginContext({
    workspaceDir: ws,
    options: { backend: "http", httpUrl: "http://127.0.0.1:1/", timeoutMs: 300, fallback: "builtin" },
    permissionImpl: async (req) => {
      reqs.push(req);
      if (req.resources[0] === "secret/**") throw new Error("Permission denied: glob secret/**");
    },
  });
  await plugin.setup(m.ctx);
  await assert.rejects(
    m.getGlob().execute({ pattern: "secret/**", path: "." }, { sessionID: "ses_perm123", agent: "general", messageID: "msg1", id: "call1" }),
    /Permission denied: glob secret/,
  );
  assert.equal(m.builtinCalls.length, 0, "权限拒绝时不得调用内置回退");

  // 放行正常请求（即使后端失败回退，权限也应通过）
  const r = await m.getGlob().execute({ pattern: "**/*.ts" }, { sessionID: "ses_perm123", agent: "general" });
  assert.ok(r);
  assert.equal(reqs[0].action, "glob");
  assert.deepEqual(reqs[1].resources, ["**/*.ts"]);
});

test("limit 与 maxResults 上限生效，截断文本与内置格式一致", async (t) => {
  const ws = makeSandbox(t, "limit-ws");
  writeFixtureFiles(ws, Array.from({ length: 20 }, (_, i) => `src/file${String(i).padStart(2, "0")}.ts`));
  const { url } = await listenMockHttp(t, (req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    const count = Number(u.searchParams.get("count"));
    const results = toEverythingResults(
      Array.from({ length: count }, (_, i) => path.join(ws, `src/file${String(i % 20).padStart(2, "0")}.ts`)).map((fullPath) => ({ fullPath })),
    );
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ totalResults: 20, results }));
  });
  const m = createMockPluginContext({
    workspaceDir: ws,
    options: { backend: "http", httpUrl: url, fallback: "error", maxResults: 5 },
  });
  await plugin.setup(m.ctx);
  const glob = m.getGlob();

  const r2 = await glob.execute({ pattern: "**/*.ts", limit: 2 }, {});
  assert.equal(r2.output.length, 2);
  assert.equal(r2.metadata.count, 2);
  assert.equal(r2.metadata.truncated, true);
  assert.ok(r2.content.endsWith("(Results are truncated: showing first 2 results. Consider using a more specific path or pattern.)"));

  const r50 = await glob.execute({ pattern: "**/*.ts", limit: 50 }, {});
  assert.equal(r50.output.length, 5, "limit 不能超过配置 maxResults=5");

  const r0 = await glob.execute({ pattern: "**/*.ts", limit: 0 }, {});
  assert.deepEqual(r0.output, []);

  // 空结果文本
  const rEmpty = await glob.execute({ pattern: "**/*.nonexistent-ext" }, {});
  assert.equal(rEmpty.content.startsWith("No files found"), true);
});

test("fallback='builtin' 非递归委托原实现；fallback='fast-walk' 与 'error' 行为明确", async (t) => {
  const ws = makeSandbox(t, "fb-ws");
  writeFixtureFiles(ws, ["src/a.ts", "src/b.js", "node_modules/x.ts"]);

  // 1) HTTP 服务关闭（连接拒绝） -> fallback builtin
  const netPort = await getClosedPort();
  const deadUrl = `http://127.0.0.1:${netPort}/`;

  const m1 = createMockPluginContext({
    workspaceDir: ws,
    options: { backend: "http", httpUrl: deadUrl, timeoutMs: 1000, fallback: "builtin" },
    builtinGlobImpl: async (input) => ({
      output: [{ path: "delegated/" + input.pattern, type: "file" }],
      content: "builtin-ok",
      metadata: { count: 1, truncated: false },
    }),
  });
  await plugin.setup(m1.ctx);
  const r1 = await m1.getGlob().execute({ pattern: "**/*.ts" }, {});
  assert.equal(m1.builtinCalls.length, 1);
  assert.equal(r1.content, "builtin-ok");
  assert.equal(r1.metadata.backend, "builtin");
  assert.ok(r1.output[0].path.startsWith("delegated/"));

  // 2) fast-walk 回退不调用内置
  const m2 = createMockPluginContext({
    workspaceDir: ws,
    options: { backend: "http", httpUrl: deadUrl, timeoutMs: 1000, fallback: "fast-walk" },
  });
  await plugin.setup(m2.ctx);
  const r2 = await m2.getGlob().execute({ pattern: "**/*.ts" }, {});
  assert.equal(m2.builtinCalls.length, 0);
  assert.equal(r2.metadata.backend, "fast-walk");
  assert.deepEqual(r2.output.map((e) => path.basename(e.path)).sort(), ["a.ts"]);

  // 3) error 回退直接报错
  const m3 = createMockPluginContext({
    workspaceDir: ws,
    options: { backend: "http", httpUrl: deadUrl, timeoutMs: 1000, fallback: "error" },
  });
  await plugin.setup(m3.ctx);
  await assert.rejects(m3.getGlob().execute({ pattern: "**/*.ts" }, {}), /fallback='error'/);
  assert.equal(m3.builtinCalls.length, 0);
});

async function getClosedPort() {
  const net = await import("node:net");
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

test("fallback='builtin' 防递归：病态重入调用自身 glob 时由 AsyncLocalStorage 拦截并转 fast-walk", async (t) => {
  const ws = makeSandbox(t, "reentrant-ws");
  writeFixtureFiles(ws, ["real.ts"]);
  const port = await getClosedPort();
  let globRef = null;
  const m = createMockPluginContext({
    workspaceDir: ws,
    options: { backend: "http", httpUrl: `http://127.0.0.1:${port}/`, timeoutMs: 300, fallback: "builtin" },
    builtinGlobImpl: async () => {
      // 模拟病态实现：原内置实现内部竟然又去调当前注册的 glob（重入！）
      return globRef.execute({ pattern: "**/*.ts" }, {});
    },
  });
  await plugin.setup(m.ctx);
  globRef = m.getGlob();
  const r = await globRef.execute({ pattern: "**/*.ts" }, {});
  // 外层进入 builtin（调用 1 次），内层检测到 depth>0 转 fast-walk 找到 real.ts，不会无限递归
  assert.equal(m.builtinCalls.length, 1);
  assert.ok(r.content.includes("real.ts"));
});

test("editor 不支持 update 时退回 editor.add（JSON Schema input、无 output 键），且不递归委托自身", async (t) => {
  const ws = makeSandbox(t, "add-ws");
  writeFixtureFiles(ws, ["add-test.ts"]);
  const port = await getClosedPort();
  const tools = new Map([
    ["grep", { name: "grep", description: "grep" }],
    ["glob", { name: "glob", description: "old glob", execute: async () => ({ content: "orig" }) }],
  ]);
  const ctx = {
    options: { backend: "http", httpUrl: `http://127.0.0.1:${port}/`, timeoutMs: 300, fallback: "builtin" },
    location: { directory: ws },
    tool: {
      transform: async (cb) => {
        cb({
          get: (n) => tools.get(n),
          add: (tool) => tools.set(tool.name, tool),
          remove: (n) => tools.delete(n),
          list: () => Array.from(tools.values()),
          // 故意不提供 update
        });
        return { dispose: async () => {} };
      },
      list: async () => Array.from(tools.values()),
    },
  };
  await plugin.setup(ctx);
  const glob = tools.get("glob");
  assert.equal(glob.input.type, "object");
  assert.deepEqual(glob.input.required, ["pattern"]);
  assert.ok(tools.get("grep"));
  // 把 add 注册的工具再注册一次模拟重复装载：第二次 get("glob") 拿到的是带 SELF_EXECUTE 标记的我们自己的 execute
  await plugin.setup(ctx);
  const r = await tools.get("glob").execute({ pattern: "**/*.ts" }, {});
  assert.deepEqual(r.output, undefined, "无 output schema 时 execute 结果不能包含 output 键（符合 F8 契约）");
  assert.ok(r.content.includes("add-test.ts") || r.content === "orig");
});

test("auto 模式：HTTP 不可用时自动尝试 es，且缓存健康后端", async (t) => {
  const ws = makeSandbox(t, "auto-ws");
  writeFixtureFiles(ws, ["auto1.ts", "auto2.ts"]);
  const port = await getClosedPort();
  const lines = [path.join(ws, "auto1.ts"), path.join(ws, "auto2.ts")].join("\r\n");
  const linesFile = path.join(ws, "es-lines.txt");
  const mockScript = path.join(ws, "mock-es.cjs");
  fs.writeFileSync(linesFile, lines, "utf8");
  fs.writeFileSync(
    mockScript,
    'const fs = require("node:fs"); process.stdout.write(fs.readFileSync(process.argv[4], "utf8")); process.exit(0);',
    "utf8",
  );

  const m = createMockPluginContext({
    workspaceDir: ws,
    options: {
      backend: "auto",
      httpUrl: `http://127.0.0.1:${port}/`,
      esPath: process.execPath,
      esArgsPrefix: [mockScript, "run", linesFile, linesFile],
      fallback: "error",
      timeoutMs: 5000,
    },
  });
  // esArgsPrefix 长度非 4 不影响真实 es 参数（mock 脚本自己读 argv[4]）：
  // argv = [node, script, "run", linesFile, linesFile, ...esFlags]，argv[4] = linesFile ✓
  await plugin.setup(m.ctx);
  const r = await m.getGlob().execute({ pattern: "auto*.ts" }, {});
  assert.equal(r.metadata.backend, "es");
  assert.equal(r.output.length, 2);
});

test("gitignore 简单规则与 junction/symlink 逃逸防护", async (t) => {
  const root = makeSandbox(t, "junc-root");
  const ws = path.join(root, "ws");
  const outside = path.join(root, "outside-real");
  writeFixtureFiles(ws, ["src/normal.ts", "ignored.ts", "keep.ts"]);
  writeFixtureFiles(outside, ["secret-outside.ts"]);
  fs.writeFileSync(path.join(ws, ".gitignore"), "ignored.ts\n*.secret\n", "utf8");

  // 创建 Windows junction（无需管理员权限）
  const junctionPath = path.join(ws, "src", "linkdir");
  let junctionCreated = true;
  try {
    fs.symlinkSync(outside, junctionPath, "junction");
  } catch {
    junctionCreated = false;
  }

  const results = toEverythingResults([
    { fullPath: path.join(ws, "src", "normal.ts") },
    { fullPath: path.join(ws, "ignored.ts") },
    { fullPath: path.join(ws, "src", "linkdir", "secret-outside.ts") }, // 经 junction 指向工作区外
  ]);
  const { url } = await listenMockHttp(t, (req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ totalResults: results.length, results }));
  });

  const m = createMockPluginContext({
    workspaceDir: ws,
    options: { backend: "http", httpUrl: url, fallback: "error", respectGitignore: true },
  });
  await plugin.setup(m.ctx);
  const r = await m.getGlob().execute({ pattern: "**/*.ts" }, {});
  const names = r.output.map((e) => path.basename(e.path));
  assert.ok(names.includes("normal.ts"), "正常文件应返回: " + JSON.stringify(r.output));
  assert.ok(!names.includes("ignored.ts"), ".gitignore 中的 ignored.ts 应被过滤");
  if (junctionCreated) {
    assert.ok(!names.includes("secret-outside.ts"), "通过 junction 指向工作区外的路径必须被 realpath 检查拦截");
  }
});

test("自检 RPC 仅在显式 selfTest 配置时注册，默认配置不开放额外 RPC", async (t) => {
  const ws = makeSandbox(t, "rpc-gate-ws");
  writeFixtureFiles(ws, ["a.ts"]);
  const rpcRegistrations = [];
  const m1 = createMockPluginContext({
    workspaceDir: ws,
    options: { backend: "es", esPath: path.join(ws, "missing-es.exe"), fallback: "fast-walk" },
  });
  m1.ctx.rpc = {
    register: async (def, handlers) => {
      rpcRegistrations.push({ def, handlers });
      return { dispose: async () => {} };
    },
  };
  await plugin.setup(m1.ctx);
  assert.equal(rpcRegistrations.length, 0, "默认配置不得注册自检 RPC");

  const outFile = path.join(ws, "selftest-report.json");
  const m2 = createMockPluginContext({
    workspaceDir: ws,
    options: {
      backend: "es",
      esPath: path.join(ws, "missing-es.exe"),
      fallback: "fast-walk",
      selfTest: { outFile, pattern: "*.ts" },
    },
  });
  m2.ctx.rpc = {
    register: async (def, handlers) => {
      rpcRegistrations.push({ def, handlers });
      return { dispose: async () => {} };
    },
  };
  await plugin.setup(m2.ctx);
  assert.equal(rpcRegistrations.length, 1);
  assert.ok(fs.existsSync(outFile), "selftest 应写出 JSON 报告");
  const st = JSON.parse(fs.readFileSync(outFile, "utf8"));
  assert.equal(st.ok, true);
  // RPC handler 直接调用测试
  const r = await rpcRegistrations[0].handlers.selftest({ pattern: "*.ts" }, {});
  assert.equal(r.ok, true);
});

test("符号链接可用时 fast-walk 不跟随目录链接造成死循环", async (t) => {
  const ws = makeSandbox(t, "loop-ws");
  writeFixtureFiles(ws, ["a/deep/b/file.ts"]);
  let created = false;
  try {
    fs.symlinkSync(path.join(ws, "a"), path.join(ws, "a", "deep", "loop-to-a"), "junction");
    created = true;
  } catch {
    created = false;
  }
  const m = createMockPluginContext({
    workspaceDir: ws,
    options: { backend: "es", esPath: path.join(ws, "missing-es.exe"), fallback: "fast-walk" },
  });
  await plugin.setup(m.ctx);
  const t0 = Date.now();
  const r = await m.getGlob().execute({ pattern: "**/*.ts" }, {});
  assert.ok(Date.now() - t0 < 5000);
  if (created) {
    assert.equal(r.output.length, 1, "不应沿 junction 循环重复返回同一文件");
  }
});
