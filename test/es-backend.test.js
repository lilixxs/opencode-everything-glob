import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { searchEverythingEs, buildEsArgs } from "../src/backends/es.js";
import { makeSandbox } from "./helpers.js";

/**
 * 在 Windows 上不用 shell 执行 mock：esPath 直接设为 node.exe（真可执行文件），
 * esArgsPrefix 固定传 4 个元素 [mockScriptPath, mode, extra0, extra1]，
 * 其余参数与生产完全一致由 buildEsArgs 组装。
 * 子进程内 argv 布局：[nodeExe, scriptPath, mode, extra0, extra1, ...buildEsArgs输出]。
 */
function writeMockEsScript(dir) {
  const script = path.join(dir, "mock-es.cjs");
  const code = [
    'const fs = require("node:fs");',
    'const mode = process.argv[2];',
    'const a1 = process.argv[3];',
    'const a2 = process.argv[4];',
    'const realArgs = process.argv.slice(5);',
    'if (mode === "echo") {',
    '  fs.writeFileSync(a1, JSON.stringify(realArgs, null, 2), "utf8");',
    '  process.stdout.write(fs.readFileSync(a2, "utf8"));',
    '  process.exit(0);',
    '} else if (mode === "sleep") {',
    '  fs.writeFileSync(a1, String(process.pid), "utf8");',
    '  setInterval(() => {}, 1000);',
    '} else if (mode === "bigout") {',
    '  const chunk = "C:\\\\big\\\\" + "x".repeat(4096) + ".ts\\n";',
    '  for (let i = 0; i < 200; i++) process.stdout.write(chunk);',
    '  process.exit(0);',
    '} else if (mode === "exit8") {',
    '  process.stderr.write("Error 8: Everything IPC not found. Please make sure Everything is running.\\r\\n");',
    '  process.exit(8);',
    '} else if (mode === "exit9") {',
    '  process.exit(9);',
    '} else {',
    '  process.exit(6);',
    '}',
  ].join("\n");
  fs.writeFileSync(script, code, "utf8");
  return script;
}

test("es backend: 真实子进程数组传参防注入、UTF-8 中文与特殊字符路径解析", async (t) => {
  const dir = makeSandbox(t, "es-echo");
  const script = writeMockEsScript(dir);
  const outArgs = path.join(dir, "received-args.json");
  const linesFile = path.join(dir, "lines.txt");

  const p1 = path.join(dir, "正常 文件.ts");
  const p2 = path.join(dir, "特殊&符号|竖线 (括号).ts");
  fs.writeFileSync(linesFile, p1 + "\r\n" + p2 + "\n\n", "utf8");

  const evilQuery = '"C:\\ws\\" -exit; & echo PWNED | $(touch hacked) "引号"';
  const count = 123;

  const expectedArgs = buildEsArgs({ query: evilQuery, count, esInstance: "instA", esArgsPrefix: [] });
  const r = await searchEverythingEs({
    esPath: process.execPath,
    esArgsPrefix: [script, "echo", outArgs, linesFile],
    esInstance: "instA",
    query: evilQuery,
    count,
    timeoutMs: 5000,
  });

  // mock 脚本收到的真实 argv 数组与预期完全一致
  const received = JSON.parse(fs.readFileSync(outArgs, "utf8"));
  assert.deepEqual(received, expectedArgs);
  assert.equal(received[received.length - 1], evilQuery);
  assert.equal(received[received.length - 2], "--");

  // 查询中的恶意片段不会被执行
  assert.equal(fs.existsSync(path.join(process.cwd(), "hacked")), false);

  // 行解析：中文、空格、&、|、括号原样保留，空行忽略
  assert.equal(r.items.length, 2);
  assert.deepEqual(r.items.map((i) => i.fullPath).sort(), [p1, p2].sort());
  assert.equal(r.totalResults, null);
});

test("es backend: 超时后自动 kill 子进程（验证子进程 PID 消失，无后台残留）", async (t) => {
  const dir = makeSandbox(t, "es-timeout");
  const script = writeMockEsScript(dir);
  const pidFile = path.join(dir, "child.pid");

  const t0 = Date.now();
  await assert.rejects(
    searchEverythingEs({
      esPath: process.execPath,
      esArgsPrefix: [script, "sleep", pidFile, "-"],
      query: "*.ts",
      count: 10,
      timeoutMs: 1500,
    }),
    /timed out after 1500 ms/,
  );
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 2000, `超时返回过慢: ${elapsed}ms`);

  const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
  assert.ok(Number.isInteger(pid) && pid > 0);
  let alive = true;
  for (let i = 0; i < 40; i++) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err.code === "ESRCH") {
        alive = false;
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(alive, false, `超时后子进程 ${pid} 仍在运行`);
});

test("es backend: 外部 AbortSignal 取消时立即终止子进程", async (t) => {
  const dir = makeSandbox(t, "es-abort");
  const script = writeMockEsScript(dir);
  const pidFile = path.join(dir, "abort.pid");
  const ac = new AbortController();

  const p = searchEverythingEs({
    esPath: process.execPath,
    esArgsPrefix: [script, "sleep", pidFile, "-"],
    query: "*.ts",
    count: 10,
    timeoutMs: 10_000,
    signal: ac.signal,
  });
  // 给子进程足够时间写出 pid 文件
  await new Promise((r) => setTimeout(r, 250));
  ac.abort(new Error("user cancelled"));
  await assert.rejects(p, /aborted by caller/);
});

test("es backend: 输出字节上限 maxOutputBytes 生效", async (t) => {
  const dir = makeSandbox(t, "es-bigout");
  const script = writeMockEsScript(dir);
  await assert.rejects(
    searchEverythingEs({
      esPath: process.execPath,
      esArgsPrefix: [script, "bigout", "-", "-"],
      query: "*.ts",
      count: 100,
      timeoutMs: 5000,
      maxOutputBytes: 16_384,
    }),
    /maxOutputBytes/,
  );
});

test("es backend: 退出码 8（IPC 不可用）给出明确诊断，退出码 9 视为无结果", async (t) => {
  const dir = makeSandbox(t, "es-exit");
  const script = writeMockEsScript(dir);
  await assert.rejects(
    searchEverythingEs({
      esPath: process.execPath,
      esArgsPrefix: [script, "exit8", "-", "-"],
      query: "*.ts",
      count: 10,
      timeoutMs: 5000,
    }),
    (err) => {
      assert.match(err.message, /code 8/);
      assert.match(err.message, /Everything IPC/);
      return true;
    },
  );

  const r = await searchEverythingEs({
    esPath: process.execPath,
    esArgsPrefix: [script, "exit9", "-", "-"],
    query: "*.ts",
    count: 10,
    timeoutMs: 5000,
  });
  assert.deepEqual(r.items, []);
});

test("es backend: es.exe 不存在（ENOENT）返回含安装提示的错误而非挂起", async () => {
  await assert.rejects(
    searchEverythingEs({
      esPath: "C:\\definitely\\not\\exists\\es-missing-12345.exe",
      query: "*.ts",
      count: 10,
      timeoutMs: 5000,
    }),
    /ENOENT|Failed to (launch|spawn) es\.exe/,
  );
});

test("es backend: spawn 配置确认 shell:false、windowsHide:true、数组参数", async () => {
  let seenOpts = null;
  await assert.rejects(
    searchEverythingEs({
      esPath: "es.exe",
      query: "x",
      count: 1,
      spawnImpl: (cmd, args, opts) => {
        seenOpts = { cmd, args, opts };
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.killed = false;
        child.exitCode = null;
        child.kill = () => {};
        queueMicrotask(() => child.emit("error", new Error("mock fail")));
        return child;
      },
    }),
    /mock fail/,
  );
  assert.ok(seenOpts, "spawnImpl 应被调用");
  assert.equal(seenOpts.opts.shell, false);
  assert.equal(seenOpts.opts.windowsHide, true);
  assert.ok(Array.isArray(seenOpts.args));
});
