import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { searchNative, nativeAvailable } from "../src/backends/native.js";

// 测试目录统一放在系统临时目录下的独立沙箱，测试结束清理
let sandboxDir;
let mockScript;
let earlyExit1Script;
let earlyExit0ValidScript;

/**
 * 构造 mock 预加载脚本（CJS）：
 * 通过 NODE_OPTIONS="--require <path>" 注入到无额外参数的 process.execPath 中，
 * 因此完全走真实 spawn(executable, [], { shell:false })，无需任何平台 shell 命令。
 */
function buildMockPreloadSource() {
  return `
const fs = require("node:fs");
const { Readable } = require("node:stream");

// 无参数 node 会把 stdin 当 JS 脚本二次求值；用哑流替换 process.stdin，避免 JSON 请求被当作 JS 执行
const realStdin = process.stdin;
const dummy = new Readable({ read() {} });
Object.defineProperty(process, "stdin", { value: dummy, configurable: true, enumerable: true });

function finish(code) {
  process.exitCode = code;
  // 让 eval_stdin 读到空脚本自然结束并保留 process.exitCode，确保 stdout/stderr 全部刷新
  dummy.push(null);
}

function writePid(m) {
  if (m.pidFile) fs.writeFileSync(m.pidFile, String(process.pid), "utf8");
}

let raw = "";
realStdin.setEncoding("utf8");
realStdin.on("data", (c) => { raw += c; });
realStdin.on("end", () => {
  let req;
  try {
    req = JSON.parse(raw);
  } catch {
    process.stderr.write("mock received invalid JSON\\n");
    finish(2);
    return;
  }
  const m = req.mock || {};
  // 必须在写任何 stdout 之前落盘 pidFile，保证父进程收到 stdout 并 kill 子进程时 pidFile 一定已存在
  writePid(m);
  if (m.captureFile) {
    fs.writeFileSync(m.captureFile, JSON.stringify({ argv: process.argv, raw }), "utf8");
  }

  if (m.mode === "raw") {
    const payload = Buffer.from(m.raw || "", "utf8");
    const afterWrite = () => {
      if (m.stderr) process.stderr.write(m.stderr);
      if (m.hangAfter) {
        setInterval(() => {}, 1000);
      } else {
        finish(m.exitCode ?? 0);
      }
    };
    if (m.chunked && payload.length > 0) {
      // 每次只写 1 个字节，强制多字节 UTF-8 字符跨 chunk 边界
      let i = 0;
      const step = () => {
        if (i >= payload.length) { afterWrite(); return; }
        process.stdout.write(payload.subarray(i, i + 1));
        i += 1;
        setTimeout(step, 0);
      };
      step();
    } else {
      if (payload.length > 0) process.stdout.write(payload);
      afterWrite();
    }
    return;
  }

  if (m.mode === "sleep") {
    if (m.raw) process.stdout.write(m.raw);
    setInterval(() => {}, 1000);
    return;
  }

  if (m.mode === "floodStdout") {
    const line = JSON.stringify("dir/" + "x".repeat(256) + ".txt") + "\\n";
    const timer = setInterval(() => {
      for (let i = 0; i < 64; i++) process.stdout.write(line);
    }, 2);
    timer.ref();
    return;
  }

  if (m.mode === "floodStderrThenExit") {
    const block = "err-line ".repeat(1024) + "\\n";
    let sent = 0;
    const total = m.rounds ?? 300;
    const pump = () => {
      while (sent < total) {
        sent++;
        if (!process.stderr.write(block)) {
          process.stderr.once("drain", pump);
          return;
        }
      }
      process.stderr.write("END_OF_STDERR\\n", () => finish(m.exitCode ?? 7));
    };
    pump();
    return;
  }

  // 默认正常协议
  if (Array.isArray(m.items)) {
    for (const it of m.items) process.stdout.write(JSON.stringify(it) + "\\n");
  }
  if (m.trailer !== null) {
    const trailer = m.trailer === undefined ? { truncated: false, skipped: 0 } : m.trailer;
    process.stdout.write(JSON.stringify(trailer) + "\\n");
  }
  if (m.stderr) process.stderr.write(m.stderr);
  if (m.hangAfter) {
    setInterval(() => {}, 1000);
  } else {
    finish(m.exitCode ?? 0);
  }
});
`;
}

before(() => {
  const base = path.join(os.homedir(), "AppData", "Local", "Temp", "opencode");
  fs.mkdirSync(base, { recursive: true });
  sandboxDir = fs.mkdtempSync(path.join(base, "native-bridge-test-"));

  mockScript = path.join(sandboxDir, "mock native.cjs"); // 故意带空格验证 NODE_OPTIONS 引号路径
  fs.writeFileSync(mockScript, buildMockPreloadSource(), "utf8");

  // 不读 stdin 立即退出，用于稳定制造父进程写 stdin 的 EPIPE
  earlyExit1Script = path.join(sandboxDir, "early-exit-1.cjs");
  fs.writeFileSync(
    earlyExit1Script,
    'process.stderr.write("early exit without reading stdin\\n", () => process.exit(1));\n',
    "utf8",
  );

  earlyExit0ValidScript = path.join(sandboxDir, "early-exit-0-valid.cjs");
  fs.writeFileSync(
    earlyExit0ValidScript,
    'process.stdout.write(JSON.stringify({ truncated: false, skipped: 0 }) + "\\n", () => process.exit(0));\n',
    "utf8",
  );
});

after(() => {
  if (sandboxDir) {
    try {
      fs.rmSync(sandboxDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // Windows 下句柄释放略有延迟时忽略清理竞态
    }
  }
});

/** 临时将 NODE_OPTIONS 指向指定预加载脚本，执行完恢复 */
async function withPreload(scriptPath, fn) {
  const prev = process.env.NODE_OPTIONS;
  const opt = `--require "${scriptPath.replace(/\\/g, "/")}"`;
  process.env.NODE_OPTIONS = prev ? `${opt} ${prev}` : opt;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = prev;
  }
}

function runMock(options = {}, scriptPath = mockScript) {
  return withPreload(scriptPath, () =>
    searchNative({
      executable: process.execPath,
      timeoutMs: 5000,
      maxOutputBytes: 4 * 1024 * 1024,
      ...options,
    }),
  );
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 轮询确认子进程 PID 已消失（被杀死并回收） */
async function isPidGone(pid, timeoutMs = 3000) {
  const start = Date.now();
  for (;;) {
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = true;
    } catch (err) {
      alive = err.code !== "ESRCH";
    }
    if (!alive) return true;
    if (Date.now() - start > timeoutMs) return false;
    await delay(50);
  }
}

async function readPidWhenReady(pidFile, timeoutMs = 3000) {
  const start = Date.now();
  let lastErr = null;
  for (;;) {
    try {
      // 直接 readFileSync 并重试所有异常：避免 Windows 下 existsSync 因杀软/共享锁返回 false 的假阴性
      const text = fs.readFileSync(pidFile, "utf8").trim();
      const pid = Number(text);
      if (text && Number.isInteger(pid) && pid > 0) return pid;
      lastErr = new Error("empty or non-numeric content: " + JSON.stringify(text));
    } catch (err) {
      lastErr = err;
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(`pid file not readable in time: ${pidFile} (${lastErr?.code ?? lastErr?.message ?? "unknown"})`);
    }
    await delay(25);
  }
}

test("nativeAvailable: 无参检查默认路径、忽略任何外部传入路径且不抛异常", () => {
  assert.equal(typeof nativeAvailable, "function");
  // 注意：并行任务可能正在构建 native/target，检查期间文件可能出现或消失，因此只断言返回类型而非瞬时真假值
  assert.equal(typeof nativeAvailable(), "boolean");
  assert.equal(typeof nativeAvailable(process.execPath), "boolean");
});

test("native bridge: 正常协议解析、无额外参数、stdin 原样 JSON、shell 注入免疫", async () => {
  const captureFile = path.join(sandboxDir, "capture.json");
  const request = {
    root: path.join(sandboxDir, "workspace"),
    limit: 10,
    pattern: '**/*"; & echo PWNED | touch hacked #.ts',
    mock: {
      items: ["src/index.js", "中文 目录/文件 ✨ (括号).ts", "a/b/c.txt"],
      trailer: { truncated: true, skipped: 4 },
      captureFile,
    },
  };

  const r = await runMock({ request });
  assert.deepEqual(r, {
    items: [
      { fullPath: path.resolve(request.root, "src", "index.js") },
      { fullPath: path.resolve(request.root, "中文 目录", "文件 ✨ (括号).ts") },
      { fullPath: path.resolve(request.root, "a", "b", "c.txt") },
    ],
    truncated: true,
    skipped: 4,
  });

  const info = JSON.parse(fs.readFileSync(captureFile, "utf8"));
  // 除可执行文件本身外没有任何额外 argv 参数（未经过 shell、未用 node -e）
  assert.deepEqual(info.argv.slice(1), []);
  // stdin 收到且仅收到 JSON.stringify(request)
  assert.equal(info.raw, JSON.stringify(request));
  assert.equal(fs.existsSync(path.join(process.cwd(), "hacked")), false);

  // 空结果同样合法
  const empty = await runMock({
    request: { root: request.root, limit: 5, mock: { items: [], trailer: { truncated: false, skipped: 0 } } },
  });
  assert.deepEqual(empty, { items: [], truncated: false, skipped: 0 });
});

test("native bridge: 多字节 UTF-8 跨 chunk 拆分、CRLF 与末行无换行均可解析", async () => {
  const request = {
    root: path.join(sandboxDir, "ws-utf8"),
    limit: 5,
    mock: {
      mode: "raw",
      chunked: true,
      raw: '"目录/😀/中文.ts"\r\n{"truncated":false,"skipped":2}',
    },
  };
  const r = await runMock({ request });
  assert.deepEqual(r, {
    items: [{ fullPath: path.resolve(request.root, "目录", "😀", "中文.ts") }],
    truncated: false,
    skipped: 2,
  });
});

test("native bridge: 非零退出码即使输出合法 trailer 也拒绝，并附带 stderr 摘要", async () => {
  await assert.rejects(
    runMock({
      request: {
        root: sandboxDir,
        limit: 5,
        mock: { items: ["a.txt"], trailer: { truncated: false, skipped: 0 }, exitCode: 5 },
      },
    }),
    /code 5/,
  );

  await assert.rejects(
    runMock({
      request: {
        root: sandboxDir,
        limit: 5,
        mock: { mode: "raw", raw: "", stderr: "Everything IPC unavailable\n", exitCode: 8 },
      },
    }),
    (err) => {
      assert.match(err.message, /code 8/);
      assert.match(err.message, /Everything IPC unavailable/);
      return true;
    },
  );
});

test("native bridge: exit 0 但缺少 trailer 视为协议错误", async () => {
  await assert.rejects(
    runMock({
      request: {
        root: sandboxDir,
        limit: 5,
        mock: { items: ["a.txt"], trailer: null, exitCode: 0 },
      },
    }),
    /trailer/,
  );

  // 完全没有输出却退出 0
  await assert.rejects(
    runMock({ request: { root: sandboxDir, limit: 5, mock: { mode: "raw", raw: "" } } }),
    /trailer/,
  );
});

test("native bridge: 畸形协议立即拒绝并杀死挂起的子进程（不等超时）", async () => {
  const badOutputs = [
    ["非 JSON 行", "not-json\n{\"truncated\":false,\"skipped\":0}\n"],
    ["POSIX 绝对路径", JSON.stringify("/etc/passwd") + "\n"],
    ["Windows 盘符绝对路径", JSON.stringify("C:/Windows/win.ini") + "\n"],
    ["盘符相对路径", JSON.stringify("C:evil.txt") + "\n"],
    ["UNC 绝对路径", JSON.stringify("//server/share/x.txt") + "\n"],
    ["前导 .. 段", JSON.stringify("../outside.txt") + "\n"],
    ["中间 .. 段", JSON.stringify("a/../b.txt") + "\n"],
    ["纯 .. 段", JSON.stringify("..") + "\n"],
    ["前导 . 段", JSON.stringify("./a.txt") + "\n"],
    ["中间 . 段", JSON.stringify("a/./b.txt") + "\n"],
    ["反斜杠穿越绕过", JSON.stringify("..\\evil.txt") + "\n"],
    ["反斜杠分隔", JSON.stringify("a\\b.txt") + "\n"],
    ["空字符串路径", JSON.stringify("") + "\n"],
    ["双斜杠空段", JSON.stringify("a//b.txt") + "\n"],
    ["末尾斜杠空段", JSON.stringify("a/") + "\n"],
    ["非字符串 JSON 数字", "123\n"],
    ["非字符串 JSON 数组", "[\"a.txt\"]\n"],
    ["trailer truncated 非布尔", '{"truncated":"false","skipped":0}\n'],
    ["trailer skipped 负数", '{"truncated":false,"skipped":-1}\n'],
    ["trailer skipped 浮点", '{"truncated":false,"skipped":1.5}\n'],
    ["trailer 缺 skipped", '{"truncated":false}\n'],
    ["trailer 后追加条目", '"a.txt"\n{"truncated":false,"skipped":0}\n"b.txt"\n'],
    ["trailer 后追加垃圾", '"a.txt"\n{"truncated":false,"skipped":0}\nGARBAGE\n'],
    ["中间空行", '"a.txt"\n\n{"truncated":false,"skipped":0}\n'],
  ];

  for (const [label, raw] of badOutputs) {
    const pidFile = path.join(sandboxDir, `pid-bad-${Date.now()}-${Math.random().toString(36).slice(2)}.pid`);
    const t0 = Date.now();
    await assert.rejects(
      runMock(
        {
          timeoutMs: 8000, // 超时预算故意拉大，验证是协议错误主动杀掉而非等超时
          request: {
            root: sandboxDir,
            limit: 100,
            mock: { mode: "raw", raw, hangAfter: true, pidFile },
          },
        },
      ),
      (err) => {
        assert.match(err.message, /Invalid native protocol/, `[${label}] 非预期错误: ${err.message}`);
        return true;
      },
      `用例 [${label}] 应因协议错误拒绝`,
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 3000, `[${label}] 未及时处理协议错误，耗时 ${elapsed}ms`);

    const pid = await readPidWhenReady(pidFile);
    assert.equal(await isPidGone(pid), true, `[${label}] 协议错误后子进程 ${pid} 未被回收`);
  }
});

test("native bridge: 限制最大条数 request.limit（超出立即拒绝并杀进程）", async () => {
  const pidFile = path.join(sandboxDir, "pid-limit.pid");
  await assert.rejects(
    runMock({
      timeoutMs: 8000,
      request: {
        root: sandboxDir,
        limit: 2,
        mock: {
          items: ["a.txt", "b.txt", "c.txt"],
          trailer: { truncated: true, skipped: 0 },
          hangAfter: true,
          pidFile,
        },
      },
    }),
    /request\.limit|limit/,
  );
  const pid = await readPidWhenReady(pidFile);
  assert.equal(await isPidGone(pid), true, "超限后子进程未回收");

  // limit=0 时任何条目都超限，0 条目正常返回空数组
  const zeroOk = await runMock({
    request: { root: sandboxDir, limit: 0, mock: { items: [], trailer: { truncated: false, skipped: 3 } } },
  });
  assert.deepEqual(zeroOk, { items: [], truncated: false, skipped: 3 });
});

test("native bridge: maxOutputBytes 字节上限生效并及时杀进程", async () => {
  const pidFile = path.join(sandboxDir, "pid-bytes.pid");
  const t0 = Date.now();
  await assert.rejects(
    runMock({
      timeoutMs: 8000,
      maxOutputBytes: 32 * 1024,
      request: { root: sandboxDir, limit: 100000, mock: { mode: "floodStdout", pidFile } },
    }),
    /maxOutputBytes/,
  );
  assert.ok(Date.now() - t0 < 3000, "字节超限未及时返回");
  const pid = await readPidWhenReady(pidFile);
  assert.equal(await isPidGone(pid), true, "字节超限后子进程未回收");
});

test("native bridge: 超时杀死并回收子进程（含输出 trailer 后不退出的情况）", async (t) => {
  await t.test("完全无响应超时", async () => {
    const pidFile = path.join(sandboxDir, "pid-sleep.pid");
    const t0 = Date.now();
    await assert.rejects(
      runMock({
        timeoutMs: 300,
        request: { root: sandboxDir, limit: 5, mock: { mode: "sleep", pidFile } },
      }),
      /timed out after 300 ms/,
    );
    assert.ok(Date.now() - t0 < 2000, "超时返回过慢");
    const pid = await readPidWhenReady(pidFile);
    assert.equal(await isPidGone(pid), true, `子进程 ${pid} 超时后仍在运行`);
  });

  await t.test("写完 trailer 但不退出，仍需等 exit 0 并受超时约束", async () => {
    const pidFile = path.join(sandboxDir, "pid-trailer-hang.pid");
    await assert.rejects(
      runMock({
        timeoutMs: 400,
        request: {
          root: sandboxDir,
          limit: 5,
          mock: { items: ["a.txt"], trailer: { truncated: false, skipped: 0 }, hangAfter: true, pidFile },
        },
      }),
      /timed out after 400 ms/,
    );
    const pid = await readPidWhenReady(pidFile);
    assert.equal(await isPidGone(pid), true, "trailer 后挂起进程未回收");
  });
});

test("native bridge: 外部 AbortSignal 取消（运行中取消与预先取消）", async () => {
  const ac = new AbortController();
  const pidFile = path.join(sandboxDir, "pid-abort.pid");
  const p = runMock({
    timeoutMs: 10_000,
    signal: ac.signal,
    request: { root: sandboxDir, limit: 5, mock: { mode: "sleep", pidFile } },
  });

  const pid = await readPidWhenReady(pidFile);
  ac.abort(new Error("user cancelled"));
  await assert.rejects(p, /aborted/);
  assert.equal(await isPidGone(pid), true, "AbortSignal 取消后子进程仍在运行");

  // 预先 aborted：直接拒绝，不启动子进程
  const ac2 = new AbortController();
  ac2.abort();
  const neverCapture = path.join(sandboxDir, "never-spawned.json");
  await assert.rejects(
    runMock({
      signal: ac2.signal,
      request: {
        root: sandboxDir,
        limit: 5,
        mock: { items: ["a.txt"], trailer: { truncated: false, skipped: 0 }, captureFile: neverCapture },
      },
    }),
    /aborted/i,
  );
  await delay(150);
  assert.equal(fs.existsSync(neverCapture), false, "预先取消时不应再启动子进程");
});

test("native bridge: stderr 洪峰不死锁、不撑爆错误信息", async () => {
  const t0 = Date.now();
  await assert.rejects(
    runMock({
      timeoutMs: 6000,
      request: {
        root: sandboxDir,
        limit: 5,
        // 300 轮 * ~10KB ≈ 3MB stderr
        mock: { mode: "floodStderrThenExit", rounds: 300, exitCode: 7 },
      },
    }),
    (err) => {
      assert.match(err.message, /code 7/);
      assert.ok(err.message.length < 4096, `错误消息过长（未限制 stderr 缓存）: ${err.message.length}`);
      assert.match(err.message, /err-line/);
      return true;
    },
  );
  assert.ok(Date.now() - t0 < 4000, "stderr 洪峰导致管道阻塞耗时过久");
});

test("native bridge: 子进程不读 stdin 立即退出（EPIPE）不产生未处理异常或挂起", async () => {
  const bigRequest = {
    root: sandboxDir,
    limit: 10,
    // 2MB 负载远超管道缓冲，确保子进程关闭读端后父进程写入触发 EPIPE
    pad: "x".repeat(2 * 1024 * 1024),
  };

  // exit 1：干净地以非零退出码拒绝，不卡到超时
  await assert.rejects(
    runMock({ request: { ...bigRequest }, timeoutMs: 4000 }, earlyExit1Script),
    /code 1|early exit|EPIPE/i,
  );

  // exit 0 且已输出合法 trailer：EPIPE 被妥善处理，按协议正常返回
  const r = await runMock({ request: { ...bigRequest }, timeoutMs: 4000 }, earlyExit0ValidScript);
  assert.deepEqual(r, { items: [], truncated: false, skipped: 0 });
});

test("native bridge: executable 不存在或非法时快速失败不挂起", async () => {
  await assert.rejects(
    searchNative({
      executable: path.join(sandboxDir, "missing-native-binary-12345.exe"),
      timeoutMs: 4000,
      request: { root: sandboxDir, limit: 5 },
    }),
    (err) => {
      assert.match(err.message, /ENOENT|Failed to launch|Failed to spawn/);
      return true;
    },
  );

  await assert.rejects(
    searchNative({
      executable: 12345,
      request: { root: sandboxDir, limit: 5 },
    }),
    /executable/,
  );

  await assert.rejects(
    searchNative({
      executable: process.execPath,
      request: { root: "", limit: 5 },
    }),
    /request\.root/,
  );
});
