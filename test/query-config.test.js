import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { buildEverythingQuery, computeBackendFetchCount } from "../src/query.js";
import { buildHttpSearchUrl } from "../src/backends/http.js";
import { buildEsArgs, normalizeEsPathLine } from "../src/backends/es.js";
import { normalizeOptions } from "../src/config.js";

test("query: Everything 查询包含引号包裹的根目录范围和文件名通配项", () => {
  const root = path.resolve("C:/work/my dir");
  const { query, scope, terms } = buildEverythingQuery("**/*.{ts,js}", root);
  assert.ok(scope.endsWith('\\"') || scope.endsWith('\"'));
  assert.equal(scope, `"${root.replace(/\//g, "\\")}\\"`);
  assert.ok(query.startsWith(scope + " "), `query 应以范围过滤开头: ${query}`);
  assert.deepEqual(terms.sort(), ["*.js", "*.ts"]);
  assert.ok(query.includes("|"), "花括号多个扩展名应生成 OR 分组");

  // 复杂字符组 [] 不做不安全的 basename 粗筛（保守超集）
  const complex = buildEverythingQuery("**/[ab]*.ts", root);
  assert.equal(complex.query, scope);
});

test("query: Everything 文件名特殊操作符被转义为字符实体", () => {
  const { terms } = buildEverythingQuery("**/*a&b!c|d.ts", "C:/ws");
  assert.equal(terms.length, 1);
  assert.ok(!terms[0].includes("|") || terms[0].includes("&vert:"));
  assert.ok(terms[0].includes("&"));
  assert.ok(!terms[0].includes("!")); // ! 已转为 &excl:
});

test("query: 过采样数量计算", () => {
  assert.equal(computeBackendFetchCount(0), 0);
  assert.equal(computeBackendFetchCount(10), 100);
  assert.equal(computeBackendFetchCount(100), 400);
});

test("http url: 构造在根路径 / 并带齐官方 JSON/path_column 参数", () => {
  const u = buildHttpSearchUrl("http://127.0.0.1:18080", '"C:\\ws\\" *.ts', 400);
  assert.equal(u.pathname, "/");
  assert.equal(u.searchParams.get("json"), "1");
  assert.equal(u.searchParams.get("path_column"), "1");
  assert.equal(u.searchParams.get("count"), "400");
  assert.equal(u.searchParams.get("offset"), "0");
  assert.equal(u.searchParams.get("search"), '"C:\\ws\\" *.ts');
  assert.equal(u.searchParams.get("sort"), "name");
  assert.equal(u.searchParams.get("ascending"), "1");

  assert.throws(() => buildHttpSearchUrl("ftp://127.0.0.1/", "x", 1), /protocol/);
  assert.throws(() => buildHttpSearchUrl("http://user:pass@127.0.0.1:8080/", "x", 1), /credentials/);
});

test("es args: 参数数组顺序安全，-- 后是单个完整查询，所有开关均为官方核对参数", () => {
  const query = '"C:\\ws\\" *.ts & -exit | "quoted"';
  const args = buildEsArgs({ query, count: 250, esInstance: "1.5a", esArgsPrefix: ["prefix.mjs"] });
  assert.equal(args[0], "prefix.mjs");
  const argvIdx = args.indexOf("-argv");
  assert.ok(argvIdx > 0, "-argv 应在最前（esArgsPrefix 之后），先于其他开关与查询参数");
  const dd = args.lastIndexOf("--");
  assert.equal(dd, args.length - 2, "-- 之后必须且只能紧跟一个 query 参数");
  assert.equal(args[dd + 1], query, "query 必须作为完整单一参数原样保留（含空格/引号/&/-exit）");
  assert.ok(dd > argvIdx);

  const cpIdx = args.indexOf("-cp");
  assert.equal(args[cpIdx + 1], "65001");
  assert.ok(args.includes("-txt"));
  assert.ok(args.includes("-no-header"));
  assert.ok(args.includes("-no-footer"));
  assert.ok(args.includes("-no-pause"));
  assert.ok(args.includes("-no-utf8-bom"));
  assert.ok(args.includes("-n"));
  assert.equal(args[args.indexOf("-n") + 1], "250");
  assert.equal(args[args.indexOf("-max-results") + 1], "250");
  assert.equal(args[args.indexOf("-instance") + 1], "1.5a");
});

test("es path line: 去尾部分隔符并保留根目录，过滤相对路径", () => {
  assert.equal(normalizeEsPathLine("C:\\foo\\bar.ts\r".trim()), "C:\\foo\\bar.ts");
  assert.equal(normalizeEsPathLine("C:\\foo\\bar\\"), path.normalize("C:\\foo\\bar"));
  assert.equal(normalizeEsPathLine("C:\\"), path.normalize("C:\\"));
  assert.equal(normalizeEsPathLine('"C:\\has space\\a.txt"'), path.normalize("C:\\has space\\a.txt"));
  assert.equal(normalizeEsPathLine("relative/a.ts"), null);
  assert.equal(normalizeEsPathLine(""), null);
});

test("config: 默认值、env 覆盖、非法值回退与告警", () => {
  const def = normalizeOptions({}, {});
  assert.equal(def.backend, "auto");
  assert.equal(def.fallback, "builtin");
  assert.equal(def.maxResults, 100);
  assert.equal(def.allowExternalPaths, false);
  assert.deepEqual(def.excludeDirs, ["node_modules", ".git", "dist", "build"]);
  assert.deepEqual(def.warnings, []);

  const envCfg = normalizeOptions(
    { backend: "http" },
    {
      OPENCODE_EVERYTHING_GLOB_BACKEND: "es",
      OPENCODE_EVERYTHING_GLOB_HTTP_URL: "http://127.0.0.1:23333",
      OPENCODE_EVERYTHING_GLOB_FALLBACK: "fast-walk",
      OPENCODE_EVERYTHING_GLOB_MAX_RESULTS: "250",
      OPENCODE_EVERYTHING_GLOB_TIMEOUT_MS: "1234",
    },
  );
  assert.equal(envCfg.backend, "http"); // options 优先于 env
  assert.equal(envCfg.httpUrl, "http://127.0.0.1:23333/");
  assert.equal(envCfg.fallback, "fast-walk");
  assert.equal(envCfg.maxResults, 250);
  assert.equal(envCfg.timeoutMs, 1234);

  const bad = normalizeOptions(
    { backend: "rm-rf", fallback: "explode", maxResults: -5, timeoutMs: 1, httpUrl: "http://u:p@127.0.0.1", excludeDirs: "bad" },
    {},
  );
  assert.equal(bad.backend, "auto");
  assert.equal(bad.fallback, "builtin");
  assert.equal(bad.maxResults, 100);
  assert.equal(bad.timeoutMs, 5000);
  assert.ok(bad.warnings.length >= 5, "非法配置应记录 warning 而非抛错");
});
