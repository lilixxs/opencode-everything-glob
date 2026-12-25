import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import plugin from "../index.js";
import { createSelection } from "../src/search-options.js";
import { createMockPluginContext, makeSandbox } from "./helpers.js";

test("search: 亚毫秒时间与 Node 的 mtime 一致，结果可作为相等的时间上下界", () => {
  const modified = "2026-01-01T00:00:00.002Z";
  const selection = createSelection({modifiedAfter: modified, modifiedBefore: modified, includeMetadata: true});
  selection.accept(path.resolve("file"), {mtimeMs: Date.parse(modified) - 0.25, size: 1, isDirectory: () => false});
  assert.equal(JSON.parse(selection.finish().content).modified, modified);
});

async function setup(t, options, permissionImpl) {
  const root = makeSandbox(t, "search");
  const ws = path.join(root, "workspace");
  const outside = path.join(root, "outside");
  fs.mkdirSync(ws);
  fs.mkdirSync(outside);
  const mock = createMockPluginContext({ workspaceDir: ws, options, permissionImpl });
  const dispose = await plugin.setup(mock.ctx);
  t.after(dispose);
  const search = (await mock.ctx.tool.list()).find(x => x.name === "everything_search");
  return { ...mock, search, ws, outside, dispose };
}

test("search: 默认限制、缺少授权时拒绝，卸载后恢复注册表", async t => {
  const {search, outside, ctx, dispose} = await setup(t, {}, () => {});
  assert.equal(search.input.additionalProperties, false);
  await assert.rejects(search.execute({path: outside}, {sessionID: "s"}), /outside workspace/);
  if (process.platform === "win32") {
    await assert.rejects(search.execute({path: "\\\\invalid.local\\share"}, {sessionID: "s"}), /local drive/);
  }
  await dispose();
  assert.equal((await ctx.tool.list()).some(x => x.name === search.name), false);
  const bare = await setup(t, {allowExternalPaths: true});
  await assert.rejects(bare.search.execute({path: bare.outside}, {sessionID: "s"}), /permission/);
  await assert.rejects(bare.getGlob().execute({path: bare.outside, pattern: "**"}, {}), /permission/);
});

test("search: 按真实目录授权，任何拒绝均不得回退", async t => {
  const calls = [];
  let denied = "external_directory";
  const {search, ws, outside, builtinCalls} = await setup(t, {allowExternalPaths: true}, req => {
    calls.push(req);
    if (req.action === denied) throw new Error("denied");
  });
  const link = path.join(ws, "alias");
  fs.symlinkSync(outside, link, "junction");
  const args = {path: link, query: "private-word", limit: 0};
  const context = {sessionID: "s"};
  await assert.rejects(search.execute(args, context), /denied/);
  assert.deepEqual(calls.map(x => x.action), ["everything_search", "glob", "external_directory"]);
  assert.deepEqual(calls.at(-1).resources, [fs.realpathSync.native(outside)]);
  assert.deepEqual(calls.at(-1).save, calls.at(-1).resources);
  for (denied of ["glob", "everything_search"]) await assert.rejects(search.execute(args, context), /denied/);
  denied = "";
  const r = await search.execute(args, context);
  assert.equal(r.metadata.stats.failures, 3);
  assert.equal(r.metadata.backend, "none");
  assert.doesNotMatch(JSON.stringify(r.metadata.stats), /private-word|outside|alias/);
  assert.equal(builtinCalls.length, 0);
});

test("统计按工具隔离，累计回退和命中，不修改先前快照", async t => {
  const {getGlob, search} = await setup(t, {backend: "es", esPath: "missing-tool-987654.exe"}, () => {});
  const run = getGlob().execute;
  const first = await run({pattern: "**/*.ts"}, {});
  const second = await run({pattern: "**", limit: 0}, {});
  assert.equal(first.metadata.fallback, true);
  assert.ok(first.metadata.elapsedMs >= 0);
  assert.equal(first.metadata.stats.calls, 1);
  assert.deepEqual(first.metadata.stats.backends, {builtin: 1});
  assert.deepEqual(second.metadata.stats.backends, {builtin: 1, none: 1});
  assert.equal(second.metadata.stats.hits, 1);
  assert.equal(second.metadata.stats.fallbacks, 1);
  const independent = await search.execute({limit: 0}, {sessionID: "s"});
  assert.equal(independent.metadata.stats.calls, 1);
  assert.equal(independent.metadata.stats.fallbacks, 0);
  assert.equal("output" in independent, false);
});
