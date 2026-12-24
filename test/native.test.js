import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import plugin from "../index.js";
import { nativeAvailable } from "../src/backends/native.js";
import { buildEverythingQuery } from "../src/query.js";
import { compileGlob } from "../src/glob.js";
import { filterAndFormatCandidates } from "../src/filter.js";
import { makeSandbox, createMockPluginContext, writeFixtureFiles } from "./helpers.js";

const native = nativeAvailable() ? test : test.skip;
async function fixture(t, options = {}, permissionImpl) {
  const root = makeSandbox(t, "rust");
  const ws = path.join(root, "workspace");
  writeFixtureFiles(ws, ["a.ts", "src/中文 文件.ts", "src/1.js", "src/deep/b.ts", "src/other.TS", ".x.ts",
    ".hidden/foo.ts", "node_modules/dependency.ts", "dist/index.ts", "build/file.ts", "..valid.txt"]);
  writeFixtureFiles(root, ["other/secret.ts"]);
  const mock = createMockPluginContext({workspaceDir: ws, options: { backend: "native", fallback: "error", caseSensitive: true, ...options }, permissionImpl });
  t.after(await plugin.setup(mock.ctx));
  const run = (pattern, extra = {}, ctx = {}) => mock.getGlob().execute({pattern, ...extra}, ctx);
  return {run, ws, mock};
}
const paths = r => r.output.map(x => x.path.split(path.sep).join("/")).sort();

test("ipc: 仅收窄固定目录，不跨通配符、花括号或父目录", () => {
  const root = process.cwd();
  const scope = pattern => buildEverythingQuery(pattern, root, true).scope;
  assert.equal(scope("src/lib/**/*.ts"), buildEverythingQuery("**/*.ts", path.join(root,"src/lib")).scope);
  for (const p of ["**/src/**", "../other/**", "{a/b,c/d}/**", "[ab]/file"]) {
    assert.equal(scope(p), buildEverythingQuery(p, root).scope);
  }
});

test("ipc: 首批全部被过滤后继续，跨页去重并保留截断标志", async t => {
  const {ws} = await fixture(t);
  const root = fs.realpathSync.native(ws);
  const state = { searchRoot:ws, searchReal:root, workspaceDir:ws, workspaceReal:root,
    matcher:compileGlob("**"), excludeDirs:["dist"], entries:[], seen:new Set(), limit:2, deferPartial:true };
  const page = names => filterAndFormatCandidates({...state,backendMayHaveMore:true,
    candidates:names.map(n => ({fullPath:path.join(ws,n)}))});
  assert.equal(page(["dist/index.ts"]), null);
  assert.equal(page(["a.ts"]), null);
  const result = page(["a.ts", "src/1.js"]);
  assert.deepEqual(paths(result), ["a.ts","src/1.js"]);
  assert.equal(result.metadata.truncated, true);
});

native("ipc: 指定不存在的实例时按配置回退，后续查询仍能运行", async t => {
  const {run} = await fixture(t, {backend:"ipc", esInstance:`missing-${process.pid}`, fallback:"fast-walk"});
  const r = await run("a.ts");
  assert.equal(r.metadata.backend, "fast-walk");
  assert.match(r.metadata.fallbackReason, /IPC instance unavailable/);
  assert.deepEqual(paths(r), ["a.ts"]);
  const local = await fixture(t);
  assert.deepEqual(paths(await local.run("a.ts")), ["a.ts"]);
});

native("native: 使用 Rust，保留权限与工作区相对路径", async t => {
  const calls = [];
  const {run, mock} = await fixture(t, {}, p => calls.push(p.action));
  const r = await run("**/*.{ts,js}", {path:"src"}, {sessionID:"test"});
  assert.equal(r.metadata.backend, "native");
  assert.deepEqual(paths(r), ["src/1.js", "src/deep/b.ts", "src/中文 文件.ts"]);
  assert.deepEqual(calls, ["glob"]);
  assert.equal(mock.builtinCalls.length, 0);
  assert.deepEqual(paths(await run("dist/**/*.ts")), ["dist/index.ts"]);
  assert.deepEqual(paths(await run(".hidden/*.ts")), [".hidden/foo.ts"]);
  assert.deepEqual(paths(await run("..valid.txt")), ["..valid.txt"]);
  assert.equal((await run("**/*.ts", {hidden:true})).output.length, 5);
  assert.equal((await run("src")).output[0].type, "directory");
});

native("native: 忽略规则、深度、大小写与精确截断", async t => {
  const {run, ws} = await fixture(t, {respectGitignore:true, caseSensitive:false, maxDepth:1});
  fs.writeFileSync(path.join(ws, ".gitignore"), "*.ts\n!a.ts\n!other.TS\n!b.ts\n");
  const r = await run("**/*.ts", {limit:2});
  assert.deepEqual(paths(r), ["a.ts", "src/other.TS"]);
  assert.equal(r.metadata.truncated, false);
  const short = await run("**/*.ts", {limit:1});
  assert.equal(short.output.length, 1);
  assert.equal(short.metadata.truncated, true);
  assert.equal((await run("**", {limit:0})).metadata.backend, "none");
});

native("native: 禁止越界、跳过目录链接和循环", async t => {
  const {run, ws} = await fixture(t, {fallback:"builtin"});
  const link = (name, dst) => fs.symlinkSync(path.resolve(ws, dst), path.join(ws, name), process.platform === "win32" ? "junction" : "dir");
  link("escape", "../other");
  link("loop", ".");
  await assert.rejects(run("**", {path:"escape"}), /outside workspace/);
  assert.deepEqual(paths(await run("**/*.ts")), ["a.ts", "src/deep/b.ts", "src/中文 文件.ts"]);
});

test("native: 权限拒绝及取消不会调用回退", async t => {
  const {run, mock} = await fixture(t, {fallback:"builtin"}, () => { throw new Error("Denied"); });
  await assert.rejects(run("**", {}, {sessionID:"test"}), /Denied/);
  await assert.rejects(run("**", {}, {signal:AbortSignal.abort()}), {name:"AbortError"});
  assert.equal(mock.builtinCalls.length, 0);
});

native("native: 并发查询隔离且输出超限时按配置回退", async t => {
  const {run, ws} = await fixture(t, {fallback:"builtin", maxOutputBytes:1024});
  const runs = await Promise.all(Array.from({length:8}, (_, i) => run(i % 2 ? "src/[0-9].js" : "a.ts")));
  runs.forEach((r,i) => assert.deepEqual(paths(r), [i % 2 ? "src/1.js" : "a.ts"]));
  writeFixtureFiles(ws, Array.from({length:80}, (_, i) => `overflow/long-file-${i}.txt`));
  assert.equal((await run("overflow/**")).metadata.backend, "builtin");
  assert.deepEqual(paths(await run("a.ts")), ["a.ts"]);
});

native("native: 连续查询不缓存结果且不跨工作区串数据", async t => {
  const a = await fixture(t);
  const b = await fixture(t);
  for (let i = 0; i < 40; i++) {
    const file = `fresh-${i}.ts`;
    writeFixtureFiles(a.ws, [file]);
    assert.deepEqual(paths(await a.run("fresh-*.ts")), [file]);
    assert.deepEqual(paths(await b.run("fresh-*.ts")), []);
    fs.unlinkSync(path.join(a.ws, file));
  }
});

native("native: 大目录跨缓冲区、Unicode 和完整结果集", async t => {
  const {run, ws} = await fixture(t, {maxResults:600});
  const names = Array.from({length:512}, (_, i) => `wide/中文-${i}-🚀.ts`);
  writeFixtureFiles(ws, names);
  const r = await run("wide/**/*.ts");
  assert.equal(r.metadata.truncated, false);
  assert.deepEqual(paths(r), names.sort());
});

native("native: 排队取消后继续运行，外部目录需独立授权", async t => {
  const actions = [];
  const {run} = await fixture(t, {allowExternalPaths:true}, req => actions.push(req.action));
  assert.deepEqual(paths(await run("**/*.ts", {path:"../other"}, {sessionID:"test"})), ["../other/secret.ts"]);
  assert.deepEqual(actions, ["glob", "external_directory"]);
  const running = Array.from({length:4}, () => run("a.ts"));
  const ctrl = new AbortController();
  const queued = run("**", {}, {signal:ctrl.signal});
  ctrl.abort();
  await assert.rejects(queued, {name:"AbortError"});
  await Promise.all(running);
  assert.deepEqual(paths(await run("a.ts")), ["a.ts"]);
});
