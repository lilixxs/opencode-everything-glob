import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { searchNative } from "../src/backends/native.js";
import { searchEverythingEs } from "../src/backends/es.js";
import { buildEverythingQuery } from "../src/query.js";

// 使用已经存在的源码目录，避免新建文件时的索引延迟。每轮核对完整结果集。
const root = fileURLToPath(new URL("../native/src", import.meta.url));
const expected = fs.readdirSync(root).filter(name => name.endsWith(".rs")).sort();
assert.ok(expected.length > 0 && expected.length < 100);
const { query } = buildEverythingQuery("*.rs", root);
const ipc = { text: query, instance: "", maxBytes: 4194304, timeoutMs: 5000 };
const esPath = process.argv[2] || "es.exe";
const methods = {
  ipc: () => searchNative({ request: { root, limit: 100, ipc } }),
  es: () => searchEverythingEs({ query, count: 100, esPath, timeoutMs: 5000 }),
};
for (const [name, search] of Object.entries(methods)) {
  const times = [];
  for (let i = 0; i < 10; i++) {
    const start = performance.now();
    const result = await search();
    times.push(performance.now() - start);
    assert.deepEqual(result.items.map(item => path.relative(root, item.fullPath)).sort(), expected);
  }
  const firstMs = times.shift().toFixed(2);
  times.sort((a, b) => a - b);
  console.log(name, { hits: expected.length, firstMs, medianMs: times[4].toFixed(2), maxMs: times.at(-1).toFixed(2) });
}
