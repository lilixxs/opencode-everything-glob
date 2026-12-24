import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { searchEverythingHttp } from "../src/backends/http.js";
import { listenMockHttp } from "./helpers.js";

test("http backend: 请求根路径与正确参数并解析 name/path/type=folder", async (t) => {
  let capturedUrl = null;
  const ws = process.cwd();
  const f1 = path.join(ws, "package.json");
  const d1 = path.join(ws, "src");

  const { url } = await listenMockHttp(t, (req, res) => {
    capturedUrl = new URL(req.url, "http://127.0.0.1");
    res.writeHead(200, { "Content-Type": "application/json", Server: "Everything HTTP Server" });
    res.end(
      JSON.stringify({
        totalResults: 2,
        results: [
          { type: "file", name: "package.json", path: ws },
          { type: "folder", name: "src", path: ws },
        ],
      }),
    );
  });

  const r = await searchEverythingHttp({ httpUrl: url, query: "abc 123", count: 77, timeoutMs: 2000 });
  assert.equal(capturedUrl.pathname, "/");
  assert.equal(capturedUrl.searchParams.get("json"), "1");
  assert.equal(capturedUrl.searchParams.get("path_column"), "1");
  assert.equal(capturedUrl.searchParams.get("count"), "77");
  assert.equal(capturedUrl.searchParams.get("search"), "abc 123");
  assert.equal(r.totalResults, 2);
  assert.equal(r.fetchedCount, 2);
  assert.deepEqual(
    r.items.map((i) => i.fullPath).sort(),
    [f1, d1].sort(),
  );
  assert.equal(r.items.find((i) => i.fullPath === d1).typeHint, "directory");
});

test("http backend: 处理根目录盘符 path 尾部分隔符，并拒绝含分隔符的 name 与非绝对 path", async (t) => {
  const driveRoot = path.parse(process.cwd()).root; // 例如 'C:\\'
  const { url } = await listenMockHttp(t, (req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        totalResults: 5,
        results: [
          { type: "file", name: "Windows", path: driveRoot }, // C:\ + Windows
          { type: "file", name: "../evil.txt", path: process.cwd() }, // 恶意遍历 name 必须拒绝
          { type: "file", name: "sub/evil.txt", path: process.cwd() },
          { type: "file", name: "rel.txt", path: "relative/dir" },
          { type: "file", name: "ok.txt", path: process.cwd() },
        ],
      }),
    );
  });
  const r = await searchEverythingHttp({ httpUrl: url, query: "x", count: 10, timeoutMs: 2000 });
  assert.equal(r.fetchedCount, 5);
  assert.equal(r.items.length, 2);
  assert.ok(r.items.some((i) => i.fullPath === path.join(driveRoot, "Windows")));
  assert.ok(r.items.some((i) => i.fullPath === path.join(process.cwd(), "ok.txt")));
});

test("http backend: 非 JSON 响应（如 nginx/iNode 登录页）给出清晰错误", async (t) => {
  const { url } = await listenMockHttp(t, (req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", Server: "nginx/1.2.4" });
    res.end("<html><title>用户登录</title></html>");
  });
  await assert.rejects(
    searchEverythingHttp({ httpUrl: url, query: "x", count: 10, timeoutMs: 2000 }),
    (err) => {
      assert.match(err.message, /non-JSON/);
      assert.match(err.message, /content-type=text\/html/);
      return true;
    },
  );
});

test("http backend: JSON 缺少 results 数组时报错", async (t) => {
  const { url } = await listenMockHttp(t, (req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not everything" }));
  });
  await assert.rejects(searchEverythingHttp({ httpUrl: url, query: "x", count: 10, timeoutMs: 2000 }), /results/);
});

test("http backend: 401 认证响应给出明确说明（不尝试凭据）", async (t) => {
  const { url } = await listenMockHttp(t, (req, res) => {
    res.writeHead(401, { "WWW-Authenticate": 'Basic realm="Everything"', "Content-Type": "text/html" });
    res.end("Unauthorized");
  });
  await assert.rejects(searchEverythingHttp({ httpUrl: url, query: "x", count: 10, timeoutMs: 2000 }), (err) => {
    assert.match(err.message, /HTTP 401/);
    assert.match(err.message, /authentication/);
    return true;
  });
});

test("http backend: HTTP 500 报错", async (t) => {
  const { url } = await listenMockHttp(t, (req, res) => {
    res.writeHead(500);
    res.end("boom");
  });
  await assert.rejects(searchEverythingHttp({ httpUrl: url, query: "x", count: 10, timeoutMs: 2000 }), /HTTP 500/);
});

test("http backend: timeoutMs 生效并中断超时请求", async (t) => {
  const { url } = await listenMockHttp(t, (req, res) => {
    const timer = setTimeout(() => {
      try {
        res.writeHead(200);
        res.end("{}");
      } catch {
        // 客户端已断开
      }
    }, 5000);
    t.after(() => clearTimeout(timer));
    req.on("close", () => clearTimeout(timer));
  });

  const t0 = Date.now();
  await assert.rejects(
    searchEverythingHttp({ httpUrl: url, query: "x", count: 10, timeoutMs: 120 }),
    /timed out after 120 ms/,
  );
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 1500, `超时耗时异常: ${elapsed}ms`);
});

test("http backend: 超大响应体被 maxJsonBytes 拒绝", async (t) => {
  const { url } = await listenMockHttp(t, (req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end('{"results":[{"pad":"' + "x".repeat(200_000) + '"}]}');
  });
  await assert.rejects(
    searchEverythingHttp({ httpUrl: url, query: "x", count: 10, timeoutMs: 2000, maxJsonBytes: 10_000 }),
    /exceeded 10000 bytes/,
  );
});
