import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { searchFastWalk } from "../src/walk.js";
import { compileGlob } from "../src/glob.js";
import { parseGitignoreRules, isIgnoredByRules } from "../src/ignore.js";
import { makeSandbox, writeFixtureFiles } from "./helpers.js";

test("fast-walk: 迭代遍历、排除目录、dot 规则与 collectLimit 截断", async (t) => {
  const ws = makeSandbox(t, "walk");
  writeFixtureFiles(ws, [
    "a.ts",
    "b.js",
    ".dotfile.ts",
    ".hdir/c.ts",
    "src/d.ts",
    "src/deep/e.ts",
    "node_modules/pkg/m.ts",
    "dist/bundle.ts",
  ]);
  const matcher = compileGlob("**/*.ts");

  const r = await searchFastWalk({
    searchRoot: ws,
    matchRel: (rel) => matcher.test(rel),
    excludeDirs: ["node_modules", "dist"],
    literalSegments: matcher.literalSegments,
    collectLimit: 50,
  });
  const names = r.candidates.map((c) => path.relative(ws, c.fullPath)).sort();
  assert.deepEqual(names, ["a.ts", "src\\d.ts", "src\\deep\\e.ts"].sort());
  assert.equal(r.timedOut, false);

  // 显式点名 node_modules 时豁免排除
  const mNamed = compileGlob("node_modules/**/*.ts");
  const rNamed = await searchFastWalk({
    searchRoot: ws,
    matchRel: (rel) => mNamed.test(rel),
    excludeDirs: ["node_modules", "dist"],
    literalSegments: mNamed.literalSegments,
  });
  assert.equal(rNamed.candidates.length, 1);

  // collectLimit 提前停止
  const rCap = await searchFastWalk({
    searchRoot: ws,
    matchRel: () => true,
    collectLimit: 2,
  });
  assert.equal(rCap.candidates.length, 2);
  assert.equal(rCap.truncated, true);
});

test("fast-walk: timeoutMs 在慢 readdir 时生效并返回 timedOut", async (t) => {
  const ws = makeSandbox(t, "walk-to");
  writeFixtureFiles(ws, ["src/a.ts", "src/b/c.ts"]);
  const slowReaddir = (dir, opts) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        import("node:fs/promises").then((fs) => fs.readdir(dir, { withFileTypes: true }).then(resolve, reject));
      }, 3000);
      if (opts?.signal) {
        opts.signal.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        }, { once: true });
      }
    });

  const t0 = Date.now();
  const r = await searchFastWalk({
    searchRoot: ws,
    matchRel: () => true,
    timeoutMs: 120,
    readdirImpl: slowReaddir,
  });
  const elapsed = Date.now() - t0;
  assert.equal(r.timedOut, true);
  assert.equal(r.truncated, true);
  assert.ok(elapsed < 1500, `walk 超时未生效: ${elapsed}ms`);
});

test("gitignore 简单规则：目录、锚定、通配与取反", () => {
  const rules = parseGitignoreRules(["# comment", "*.log", "!keep.log", "/root-only.ts", "build/", "docs/*.tmp"].join("\n"));
  assert.equal(isIgnoredByRules("a.log", false, rules), true);
  assert.equal(isIgnoredByRules("sub/b.log", false, rules), true);
  assert.equal(isIgnoredByRules("keep.log", false, rules), false);
  assert.equal(isIgnoredByRules("root-only.ts", false, rules), true);
  assert.equal(isIgnoredByRules("sub/root-only.ts", false, rules), false);
  assert.equal(isIgnoredByRules("build/out.js", false, rules), true);
  assert.equal(isIgnoredByRules("build", true, rules), true);
  assert.equal(isIgnoredByRules("docs/x.tmp", false, rules), true);
  assert.equal(isIgnoredByRules("docs/deep/x.tmp", false, rules), false);
});
