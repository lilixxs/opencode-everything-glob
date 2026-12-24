import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { compileGlob } from "../src/glob.js";
import { searchFastWalk } from "../src/walk.js";
import { searchNative } from "../src/backends/native.js";

// 同一棵临时目录树，比较两种遍历器。单独报告启动时间，不计建树和删除。
const root = fs.mkdtempSync(path.join(os.tmpdir(), "glob-bench-"));
const dirs = Number(process.argv[2] ?? 100);
const files = 100;
const rounds = 9;
const pattern = "**/*.ts";
const matcher = compileGlob(pattern);
const request = { root, patterns: [pattern], hidden: false, caseSensitive: true,
  excludeDirs: [], maxDepth: 64, limit: 100, rules: [] };
const native = async () => (await searchNative({request, timeoutMs: 30000, maxOutputBytes: 4194304})).items;
const js = async () => (await searchFastWalk({searchRoot:root, matchRel: p => matcher.test(p),
  collectLimit:101, timeoutMs:30000})).candidates;
try {
  assert.ok(Number.isInteger(dirs) && dirs > 0 && dirs <= 1000);
  const expected = [];
  for (let i = 0; i < dirs; i++) {
    const dir = path.join(root, `d-${i}`);
    fs.mkdirSync(dir);
    for (let j = 0; j < files; j++) {
      const hit = i % 10 === 0 && j === 0;
      const name = path.join(dir, `${j}.${hit ? "ts" : "txt"}`);
      if (hit) expected.push(name);
      fs.writeFileSync(name, "");
    }
  }
  expected.sort();
  const samples = {js:[], native:[]};
  const first = {};
  for (let i = 0; i <= rounds; i++) {
    for (const fn of i % 2 ? [js, native] : [native, js]) {
      const start = performance.now();
      const hits = await fn();
      const elapsed = performance.now() - start;
      assert.deepEqual(hits.map(item => item.fullPath).sort(), expected);
      if (i) samples[fn.name].push(elapsed);
      else first[fn.name] = elapsed;
    }
  }
  console.log({platform:process.platform, files:dirs * files, hits:expected.length, rounds});
  for (const [name, times] of Object.entries(samples)) {
    times.sort((a,b) => a-b);
    console.log(name, {firstMs:first[name].toFixed(2), medianMs:times[4].toFixed(2), maxMs:times.at(-1).toFixed(2)});
  }
} finally {
  fs.rmSync(root, {recursive:true, force:true, maxRetries:3});
}
