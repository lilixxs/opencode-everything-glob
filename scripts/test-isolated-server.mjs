import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { nativeAvailable } from "../src/backends/native.js";

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OPENCODE_RES_DIR = "C:/Users/lilixxs/AppData/Local/Programs/@openchamberelectron/resources/opencode-server";
const SERVE_MJS = path.join(OPENCODE_RES_DIR, "serve.mjs");
const RUNTIME_EXE = "C:/Users/lilixxs/AppData/Local/Programs/@openchamberelectron/OpenCode.exe";

const stamp = (() => {
  const d = new Date();
  const p = (n, l = 2) => String(n).padStart(l, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
})();
const TEMP_BASE = path.join(os.homedir(), "AppData", "Local", "Temp", "opencode");
const ISO_ROOT = fs.mkdtempSync(path.join(TEMP_BASE, `everything-glob-test-${stamp}-isolated-`));

const password = crypto.randomBytes(24).toString("hex");
const redact = (s) => String(s ?? "").split(password).join("[REDACTED]");

function makeCleanEnv(extra = {}) {
  const home = path.join(ISO_ROOT, "home");
  const tmp = path.join(ISO_ROOT, "tmp");
  for (const d of [home, tmp, path.join(ISO_ROOT, "roaming"), path.join(ISO_ROOT, "local-appdata"), path.join(ISO_ROOT, "xdg-config"), path.join(ISO_ROOT, "xdg-data"), path.join(ISO_ROOT, "xdg-cache"), path.join(ISO_ROOT, "xdg-state")]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const hr = path.parse(home).root;
  return {
    SystemRoot: process.env.SystemRoot || "C:\\Windows",
    SystemDrive: process.env.SystemDrive || "C:",
    windir: process.env.windir || "C:\\Windows",
    ComSpec: process.env.ComSpec || "C:\\Windows\\System32\\cmd.exe",
    PATHEXT: ".COM;.EXE;.BAT;.CMD;.VBS;.JS;.MSC",
    PATH: [
      process.env.PATH ? path.dirname(process.execPath) : "",
      "C:\\Windows\\System32",
      "C:\\Windows",
      "C:\\Program Files\\Git\\cmd",
    ].filter(Boolean).join(";"),
    USERNAME: "isolated-test",
    USERDOMAIN: "LOCAL",
    COMPUTERNAME: "ISOLATED-TEST",
    OS: "Windows_NT",
    NUMBER_OF_PROCESSORS: process.env.NUMBER_OF_PROCESSORS || "4",
    PROCESSOR_ARCHITECTURE: process.env.PROCESSOR_ARCHITECTURE || "AMD64",
    TEMP: tmp,
    TMP: tmp,
    HOME: home,
    USERPROFILE: home,
    HOMEDRIVE: hr.slice(0, 2),
    HOMEPATH: "\\" + path.relative(hr, home).replace(/^[\\/]+/, "").replace(/\//g, "\\"),
    APPDATA: path.join(ISO_ROOT, "roaming"),
    LOCALAPPDATA: path.join(ISO_ROOT, "local-appdata"),
    XDG_CONFIG_HOME: path.join(ISO_ROOT, "xdg-config"),
    XDG_DATA_HOME: path.join(ISO_ROOT, "xdg-data"),
    XDG_CACHE_HOME: path.join(ISO_ROOT, "xdg-cache"),
    XDG_STATE_HOME: path.join(ISO_ROOT, "xdg-state"),
    ELECTRON_RUN_AS_NODE: "1",
    OPENCODE_CONFIG_DIR: path.join(ISO_ROOT, "config-opencode-dir"),
    OPENCODE_CONFIG: path.join(ISO_ROOT, "config-opencode-dir", "opencode.json"),
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_MODELS_URL: "http://127.0.0.1:1/models.json",
    OPENCODE_PASSWORD: password,
    OPENCODE_SERVER_PASSWORD: password,
    OPENCODE_CLIENT: "everything-glob-isolated-test",
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
    HTTP_PROXY: "",
    HTTPS_PROXY: "",
    http_proxy: "",
    https_proxy: "",
    ...extra,
  };
}

async function runShort(args, env, timeoutMs = 20000) {
  return new Promise((resolve) => {
    const child = spawn(RUNTIME_EXE, [SERVE_MJS, ...args], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d.toString("utf8")));
    child.stderr.on("data", (d) => (err += d.toString("utf8")));
    const t = setTimeout(() => {
      try { child.kill(); } catch {}
      resolve({ code: null, timedOut: true, stdout: redact(out), stderr: redact(err) });
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(t);
      resolve({ code, timedOut: false, stdout: redact(out), stderr: redact(err) });
    });
  });
}

async function httpGetJson(baseUrl, pathname, queryObj = {}) {
  const u = new URL(pathname, baseUrl);
  for (const [k, v] of Object.entries(queryObj)) u.searchParams.set(k, v);
  const auth = "Basic " + Buffer.from("opencode:" + password, "utf8").toString("base64");
  const res = await fetch(u.toString(), {
    headers: { Authorization: auth, Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text.slice(0, 500); }
  return { status: res.status, body };
}

async function httpPostJson(baseUrl, pathname, payload, queryObj = {}) {
  const u = new URL(pathname, baseUrl);
  for (const [k, v] of Object.entries(queryObj)) u.searchParams.set(k, v);
  const auth = "Basic " + Buffer.from("opencode:" + password, "utf8").toString("base64");
  const res = await fetch(u.toString(), {
    method: "POST",
    headers: { Authorization: auth, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(payload),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text.slice(0, 500); }
  return { status: res.status, body };
}

async function startIsolatedServer({ workspaceDir, dbPath, configContent, tag }) {
  const configDir = path.dirname(configContent.filePath);
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(configContent.filePath, JSON.stringify(configContent.json, null, 2), "utf8");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  const env = makeCleanEnv({
    OPENCODE_DB: dbPath,
    OPENCODE_CONFIG_CONTENT: JSON.stringify(configContent.json),
  });

  const child = spawn(RUNTIME_EXE, [SERVE_MJS, "serve", "--hostname", "127.0.0.1", "--port", "0"], {
    env,
    cwd: workspaceDir,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  const logs = { stdout: "", stderr: "", port: null, pid: child.pid };
  const onData = (which) => (d) => {
    const s = redact(d.toString("utf8"));
    logs[which] += s;
    if (logs[which].length > 400_000) logs[which] = logs[which].slice(-200_000);
    const m = /server listening on (http:\/\/[^\s]+)/.exec(logs[which]);
    if (m) logs.serverUrl = m[1];
  };
  child.stdout.on("data", onData("stdout"));
  child.stderr.on("data", onData("stderr"));

  const startedAt = Date.now();
  try {
    while (!logs.serverUrl) {
      if (child.exitCode !== null) {
        throw new Error(`Isolated server exited early code=${child.exitCode}\nSTDOUT:\n${logs.stdout.slice(-3000)}\nSTDERR:\n${logs.stderr.slice(-3000)}`);
      }
      if (Date.now() - startedAt > 75_000) {
        throw new Error(`Timed out waiting for isolated server listening\nSTDOUT:\n${logs.stdout.slice(-2000)}\nSTDERR:\n${logs.stderr.slice(-2000)}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    const baseUrl = logs.serverUrl;
    // 验证健康与鉴权生效（无鉴权应 401）
    const unauth = await fetch(baseUrl + "/api/info", { signal: AbortSignal.timeout(5000) });
    const unauthStatus = unauth.status;
    await unauth.body?.cancel();

    const info = await httpGetJson(baseUrl, "/api/info");
    // 触发插件激活并查询状态（指定工作区 location[directory]）
    let plugins = await httpGetJson(baseUrl, "/api/plugin", { "location[directory]": workspaceDir });

    // 轮询直到目标插件状态非 pending / 进入 active 或 failed（最多 45 秒）
    const pluginDeadline = Date.now() + 45_000;
    let ours = null;
    while (Date.now() < pluginDeadline) {
      const list = Array.isArray(plugins?.body?.data) ? plugins.body.data : [];
      ours = list.find((p) => p.id === "opencode-everything-glob");
      if (ours && (ours.state?.status === "active" || ours.state?.status === "failed")) break;
      await new Promise((r) => setTimeout(r, 300));
      plugins = await httpGetJson(baseUrl, "/api/plugin", { "location[directory]": workspaceDir });
    }

    return {
      tag,
      child,
      baseUrl,
      pid: child.pid,
      logs,
      unauthStatus,
      info,
      pluginsHttpStatus: plugins.status,
      ourPluginInfo: ours ?? null,
      allPluginIds: (Array.isArray(plugins?.body?.data) ? plugins.body.data : []).map((p) => `${p.id}:${p.state?.status}`),
      async stop() {
        await stopChildTree(child);
        logs.serverUrl = null;
      },
    };
  } catch (err) {
    await stopChildTree(child);
    throw err;
  }
}

async function stopChildTree(child) {
  if (!child || child.exitCode !== null) return;
  try { child.kill(); } catch {}
  const done = await Promise.race([
    new Promise((r) => child.once("close", () => r(true))),
    new Promise((r) => setTimeout(() => r(false), 5000)),
  ]);
  if (!done) {
    try {
      // 仅针对本测试自己启动的子进程 PID 树，绝不触碰其他进程
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function main() {
  const report = {
    ok: false,
    isoRoot: ISO_ROOT,
    pluginDir: PLUGIN_DIR,
    serveMjs: SERVE_MJS,
    runtimeExe: RUNTIME_EXE,
    startedAt: new Date().toISOString(),
    checks: {},
    scenarios: {},
    notes: [],
  };

  const mockState = { requests: 0, lastUrls: [], port: 0, close: null };
  let workspaceDir;

  try {
    // 0. 基础运行时核对
    const env0 = makeCleanEnv({ OPENCODE_DB: path.join(ISO_ROOT, "version-check.db") });
    const verRes = await runShort(["--version"], env0);
    report.checks.serveVersionStdout = verRes.stdout.trim();
    report.checks.serveVersionExitCode = verRes.code;

    fs.mkdirSync(path.join(ISO_ROOT, "config-opencode-dir"), { recursive: true });
    fs.writeFileSync(path.join(ISO_ROOT, "config-opencode-dir", "opencode.json"), JSON.stringify({ $schema: "https://opencode.ai/config.json" }), "utf8");

    workspaceDir = path.join(ISO_ROOT, "workspace");
    const outsideDir = path.join(ISO_ROOT, "outside-workspace");
    const mk = (p, content = "x") => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content, "utf8"); };
    mk(path.join(workspaceDir, "src", "alpha.ts"), "export const alpha = 1;\n");
    mk(path.join(workspaceDir, "src", "nested", "beta.ts"), "export const beta = 2;\n");
    mk(path.join(workspaceDir, "src", "notes.md"), "# notes\n");
    mk(path.join(workspaceDir, "package.json"), "{}\n");
    mk(path.join(workspaceDir, ".hidden", "secret.ts"), "export const s = 0;\n");
    mk(path.join(workspaceDir, "node_modules", "pkg", "index.ts"), "export const pkg = 1;\n");
    mk(path.join(outsideDir, "leak-me.ts"), "export const leak = true;\n");
  } catch (err) {
    throw new Error("Failed to prepare fixture workspace: " + (err?.message ?? String(err)));
  }

  // 启动 mock Everything HTTP Server（仅 127.0.0.1 随机端口）
  const outsideFile = path.join(ISO_ROOT, "outside-workspace", "leak-me.ts");
  const mockServer = http.createServer((req, res) => {
    mockState.requests++;
    const u = new URL(req.url, "http://127.0.0.1");
    mockState.lastUrls.push(u.pathname + "?" + u.searchParams.toString().slice(0, 300));
    // 模拟全盘返回：既包含工作区内文件，也包含工作区外真实文件、隐藏文件与已删除文件
    const candidates = [
      path.join(workspaceDir, "src", "alpha.ts"),
      path.join(workspaceDir, "src", "nested", "beta.ts"),
      path.join(workspaceDir, "package.json"),
      path.join(workspaceDir, "src", "notes.md"),
      path.join(workspaceDir, ".hidden", "secret.ts"),
      path.join(outsideFile),
      path.join(workspaceDir, "stale-deleted.ts"),
    ];
    const q = u.searchParams.get("search") || "";
    // 模拟简单 ext/名称粗筛：尽量返回超集（插件自己做精确过滤）
    const results = candidates
      .filter((p) => {
        if (q.includes("*.json") && !p.endsWith(".json")) return false;
        return true;
      })
      .map((p) => ({
        type: fs.existsSync(p) && fs.statSync(p).isDirectory() ? "folder" : "file",
        name: path.basename(p),
        path: path.dirname(p),
      }));
    res.writeHead(200, { "Content-Type": "application/json", Server: "Everything HTTP Server" });
    res.end(JSON.stringify({ totalResults: results.length, results }));
  });
  await new Promise((resolve, reject) => {
    mockServer.listen(0, "127.0.0.1", resolve);
    mockServer.on("error", reject);
  });
  mockState.port = mockServer.address().port;
  const mockHttpUrl = `http://127.0.0.1:${mockState.port}/`;
  const closeMock = () =>
    new Promise((resolve) => {
      try { mockServer.closeAllConnections?.(); } catch {}
      mockServer.close(() => resolve());
    });

  report.checks.mockHttpUrl = mockHttpUrl;

  // 准备隔离服务端内 es 后端使用的 mock es 脚本（node.exe + 参数前缀运行，真实 spawn、shell:false）
  const esFixtureLines = [
    path.join(workspaceDir, "src", "alpha.ts"),
    path.join(workspaceDir, "src", "nested", "beta.ts"),
    path.join(outsideFile), // 工作区外噪音，必须被插件过滤
  ].join("\r\n");
  fs.writeFileSync(path.join(ISO_ROOT, "es-lines.txt"), esFixtureLines, "utf8");
  const mockEsScript = path.join(ISO_ROOT, "mock-es-server.cjs");
  fs.writeFileSync(
    mockEsScript,
    'const fs = require("node:fs"); const idx = process.argv.indexOf("--"); fs.writeFileSync(process.env.OEG_ES_ARGV_OUT || "' + path.join(ISO_ROOT, "es-argv.json").replace(/\\/g, "\\\\") + '", JSON.stringify({ argsAfterDashDash: idx >= 0 ? process.argv.slice(idx + 1) : null }), "utf8"); process.stdout.write(fs.readFileSync("' + path.join(ISO_ROOT, "es-lines.txt").replace(/\\/g, "\\\\") + '", "utf8"));',
    "utf8",
  );

  const scenarios = [
    ...(process.argv.includes("--live-ipc") ? [{
      key: "rust-ipc",
      options: {backend: "auto", fallback: "error", maxResults: 50, allowExternalPaths: true},
      expectBackend: "ipc",
    }] : []),
    ...(nativeAvailable() ? [{
      key: "rust-native",
      options: {backend: "native", fallback: "error", maxResults: 50},
      expectBackend: "native",
    }] : []),
    {
      key: "es-mock-server",
      options: {
        backend: "es",
        esPath: process.execPath,
        esArgsPrefix: [mockEsScript, "mock"],
        fallback: "error", // 禁用回退，确保结果完全来自 es 子进程 stdout
        maxResults: 50,
        timeoutMs: 5000,
      },
      expectBackend: "es",
    },
    {
      key: "http-only",
      options: {
        backend: "http",
        httpUrl: mockHttpUrl,
        fallback: "error", // 禁用回退，确保自测通过完全来自真实 HTTP 后端结果
        maxResults: 50,
        timeoutMs: 5000,
        excludeDirs: ["node_modules"],
      },
      expectBackend: "http",
    },
    {
      key: "builtin-fallback",
      options: {
        backend: "http",
        httpUrl: "http://127.0.0.1:1/", // 必定连接拒绝
        fallback: "builtin", // 必须委托给捕获的原内置 glob（无递归）
        maxResults: 50,
        timeoutMs: 3000,
      },
      expectBackend: "builtin",
    },
    {
      key: "fast-walk-fallback",
      options: {
        backend: "http",
        httpUrl: "http://127.0.0.1:1/",
        fallback: "fast-walk",
        maxResults: 50,
        timeoutMs: 3000,
        excludeDirs: ["node_modules"],
      },
      expectBackend: "fast-walk",
    },
  ];

  const runningServers = [];
  try {
    for (const sc of scenarios) {
      const selfTestOut = path.join(ISO_ROOT, `selftest-${sc.key}.json`);
      const configFile = path.join(ISO_ROOT, "config-opencode-dir", `opencode-${sc.key}.json`);
      const pluginOptions = {
        ...sc.options,
        selfTest: { outFile: selfTestOut, pattern: "**/*.ts" },
      };
      const configJson = {
        $schema: "https://opencode.ai/config.json",
        plugins: [{ package: PLUGIN_DIR, options: pluginOptions }],
      };

      const srv = await startIsolatedServer({
        workspaceDir,
        dbPath: path.join(ISO_ROOT, "data", `opencode-${sc.key}.db`),
        configContent: { filePath: configFile, json: configJson },
        tag: sc.key,
      });
      runningServers.push(srv);

      // 等待插件写出自测结果
      const stDeadline = Date.now() + 25_000;
      let stData = null;
      while (Date.now() < stDeadline) {
        if (fs.existsSync(selfTestOut)) {
          try {
            stData = JSON.parse(fs.readFileSync(selfTestOut, "utf8"));
            break;
          } catch {
            // 写入中，稍后重试
          }
        }
        await new Promise((r) => setTimeout(r, 200));
      }

      // 额外查询 /api/agent 和 /openapi.json 作为服务健康与 API 证据
      const openapiRes = await httpGetJson(srv.baseUrl, "/openapi.json");

      // 创建纯数据库 session（不发 prompt、不发 generate、零模型推理），再用 RPC 携带真实 sessionID 调用已注册 glob
      const createSession = (externalEffect) => httpPostJson(
        srv.baseUrl,
        "/api/session",
        {
          title: "oeg-selftest-no-model",
          permissions: [
              { action: "glob", resource: "*", effect: "allow" },
              { action: "everything_search", resource: "*", effect: "allow" },
              { action: "external_directory", resource: "*", effect: externalEffect },
          ],
        },
        { "location[directory]": workspaceDir },
      );
      const sessRes = await createSession("deny");
      const sessionObj = sessRes.body?.data ?? sessRes.body;
      const sessionID = sessionObj?.id;
      const sessionAgent = sessionObj?.agent;

      const msgsBefore = sessionID
        ? await httpGetJson(srv.baseUrl, `/api/session/${encodeURIComponent(sessionID)}/message`, { "location[directory]": workspaceDir })
        : { status: 0, body: null };

      async function callSelfTest(id, agent) {
        if (!id) return { status: 0, body: null };
        // 创建会话可能触发宿主重载，仅重试尚未注册的接口，不重试实际执行错误。
        for (let attempt = 0; ; attempt++) {
          const response = await httpPostJson(srv.baseUrl, "/api/rpc/opencode-everything-glob/selftest",
            { input: { pattern: "**/*.ts", checkSearch: sc.key === "rust-ipc", sessionID: id, agent } },
            { "location[directory]": workspaceDir });
          if (response.body?.type !== "rpc.unavailable" || attempt >= 5) return response;
          await new Promise(resolve => setTimeout(resolve, 200));
        }
      }
      const rpcRes = await callSelfTest(sessionID, sessionAgent);

      const rpcOut = rpcRes.body?.output ?? rpcRes.body;
      if (sc.key === "rust-ipc" && rpcOut) {
        const allowed = await createSession("allow");
        const session = allowed.body?.data ?? allowed.body;
        const check = await callSelfTest(session?.id, session?.agent);
        rpcOut.authorizedCount = (check.body?.output ?? check.body)?.externalCount;
      }
      const msgsAfter = sessionID
        ? await httpGetJson(srv.baseUrl, `/api/session/${encodeURIComponent(sessionID)}/message`, { "location[directory]": workspaceDir })
        : { status: 0, body: null };
      const msgCountOf = (r) => {
        const arr = Array.isArray(r?.body?.data) ? r.body.data : Array.isArray(r?.body) ? r.body : null;
        return arr ? arr.length : -1;
      };
      const messagesBeforeCount = msgCountOf(msgsBefore);
      const messagesAfterCount = msgCountOf(msgsAfter);
      const zeroModelTurns = messagesBeforeCount === 0 && messagesAfterCount === 0;

      const rpcBackend = rpcOut?.registered?.metadata?.backend ?? null;
      // 确认返回的路径都在工作区内，且不包含外部泄漏文件 leak-me.ts
      const wsPrefix = path.resolve(workspaceDir).toLowerCase();
      const returnedEntries = Array.isArray(rpcOut?.registered?.entries) ? rpcOut.registered.entries : [];
      const allReturnedInsideWorkspace = returnedEntries.every((e) =>
        path.resolve(workspaceDir, e.path).toLowerCase().startsWith(wsPrefix + path.sep) ||
        path.resolve(workspaceDir, e.path).toLowerCase() === wsPrefix,
      );
      const noLeakInRpc = !JSON.stringify(rpcOut?.registered ?? {}).includes("leak-me.ts");

      const ok =
        srv.ourPluginInfo?.state?.status === "active" &&
        stData?.ok === true &&
        stData.checks.grepPresent === true &&
        stData.checks.grepIsBuiltin === true &&
        stData.checks.outsidePathRejected === true &&
        rpcOut?.ok === true &&
          rpcBackend === sc.expectBackend &&
          (sc.key !== "rust-ipc" || (rpcOut.registered.count === 2 && rpcOut.search?.count === 2 &&
            /external_directory/.test(rpcOut.externalError) && rpcOut.externalCount === undefined && rpcOut.authorizedCount === 1 &&
            rpcOut.search.metadata.backend === "ipc" && rpcOut.search.metadata.stats.hits === 2 &&
            /beta\.ts[\s\S]*alpha\.ts/.test(rpcOut.search.contentPreview))) &&
        zeroModelTurns === true &&
        allReturnedInsideWorkspace === true &&
        noLeakInRpc === true &&
        srv.unauthStatus === 401;

      report.scenarios[sc.key] = {
        ok,
        serverUrl: srv.baseUrl.replace(/\/+$/, ""),
        serverPid: srv.pid,
        serverInfo: { status: srv.info.status, version: srv.info.body?.version, pid: srv.info.body?.pid },
        unauthStatus: srv.unauthStatus,
        pluginState: srv.ourPluginInfo,
        allPluginIds: srv.allPluginIds,
        selfTest: stData,
        rpcSession: {
          sessionID,
          sessionHttpStatus: sessRes.status,
          messagesBeforeCount,
          messagesAfterCount,
          zeroModelTurns,
        },
        rpcCall: { httpStatus: rpcRes.status, output: rpcOut, checks: { rpcBackend, allReturnedInsideWorkspace, noLeakInRpc } },
        openapiHasPluginRoute: Boolean(openapiRes.body?.paths?.["/api/plugin"]),
        pluginLogLines: (srv.logs.stderr + "\n" + srv.logs.stdout)
          .split(/\r?\n/)
          .filter((l) => l.includes("opencode-everything-glob") || l.includes("Plugin") || l.includes("plugin") && l.includes("error"))
          .slice(0, 25),
      };

      // 停止该场景隔离服务，释放端口与 DB
      await srv.stop();
      const idx = runningServers.indexOf(srv);
      if (idx >= 0) runningServers.splice(idx, 1);
      report.scenarios[sc.key].serverStopped = srv.child.exitCode !== null || srv.child.killed;
    }

    report.checks.mockHttpRequests = mockState.requests;
    report.checks.mockHttpSampleUrls = mockState.lastUrls.slice(0, 5);

    const results = Object.values(report.scenarios);
    report.ok = results.length === scenarios.length && results.every((r) => r.ok);
  } finally {
    for (const srv of runningServers) {
      try { await srv.stop(); } catch {}
    }
    await closeMock();

    // 检查遗留子进程与端口
    const leftoverPids = Object.values(report.scenarios)
      .map((s) => s.serverPid)
      .filter((pid) => {
        try { process.kill(pid, 0); return true; } catch { return false; }
      });
    report.checks.leftoverServerPids = leftoverPids;
    report.checks.mockPortAfterClose = mockState.port;
    let mockPortListening = false;
    try {
      await fetch(`http://127.0.0.1:${mockState.port}/?search=ping`, { signal: AbortSignal.timeout(1000) });
      mockPortListening = true;
    } catch {
      mockPortListening = false;
    }
    report.checks.mockPortStillListeningAfterClose = mockPortListening;
    report.finishedAt = new Date().toISOString();

    const reportPath = path.join(ISO_ROOT, "integration-summary.json");
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");
    console.log("ISOLATED_SUMMARY_PATH=" + reportPath);
    console.log(JSON.stringify({ ok: report.ok, checks: report.checks, scenarioSummary: Object.fromEntries(Object.entries(report.scenarios).map(([k, v]) => [k, { ok: v.ok, pluginStatus: v.pluginState?.state?.status, serverVersion: v.serverInfo?.version, rpcBackend: v.rpcCall?.checks?.rpcBackend, rpcCount: v.rpcCall?.output?.registered?.count, startupBackend: v.selfTest?.checks?.registeredGlobResult?.metadata?.backend, grepIsBuiltin: v.selfTest?.checks?.grepIsBuiltin, outsideRejected: v.selfTest?.checks?.outsidePathRejected, zeroModelTurns: v.rpcSession?.zeroModelTurns }])) }, null, 2));
    const exitCode = report.ok ? 0 : 1;
    process.exitCode = exitCode;
    // 若有未关闭的非引用句柄，兜底在 5 秒后退出（正常句柄全部关闭时会提前自然退出 0）
    setTimeout(() => process.exit(exitCode), 5000).unref();
  }
}

main().catch((err) => {
  console.error("ISOLATED SCRIPT FATAL:", redact(err?.stack ?? err));
  process.exit(2);
});
