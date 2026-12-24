import { test } from "node:test";
import assert from "node:assert/strict";
import { expandBraces, globToRegExp, compileGlob, GlobPatternError } from "../src/glob.js";

test("glob: expandBraces 支持基本、多组与嵌套花括号", () => {
  assert.deepEqual(expandBraces("*.{ts,js}"), ["*.ts", "*.js"]);
  assert.deepEqual(expandBraces("{src,test}/*.{a,b}"), ["src/*.a", "src/*.b", "test/*.a", "test/*.b"]);
  assert.deepEqual(expandBraces("a{b,{c,d}}e"), ["abe", "ace", "ade"]);
  assert.deepEqual(expandBraces("{abc}"), ["{abc}"]); // 无逗号视为字面量
});

test("glob: expandBraces 超过上限抛 GlobPatternError 防止组合爆炸", () => {
  const huge = "{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}"; // 512
  assert.throws(() => expandBraces(huge), GlobPatternError);
  assert.throws(() => expandBraces("x".repeat(5000)), GlobPatternError);
});

test("glob: ** 跨零层或多层目录，* 不跨目录", () => {
  const m = compileGlob("**/*.ts");
  for (const ok of ["a.ts", "src/a.ts", "src/deep/x/a.ts", "a-b.test.ts"]) {
    assert.equal(m.test(ok), true, `应匹配 ${ok}`);
  }
  for (const bad of ["a.js", "a.ts.bak", "src/a.js", ".git/a.ts"]) {
    assert.equal(m.test(bad), false, `不应匹配 ${bad}`);
  }

  const s = compileGlob("src/*.ts");
  assert.equal(s.test("src/a.ts"), true);
  assert.equal(s.test("src/x/a.ts"), false);
  assert.equal(s.test("other/a.ts"), false);

  const g = compileGlob("src/**/*.js");
  assert.equal(g.test("src/a.js"), true);
  assert.equal(g.test("src/x/y/a.js"), true);
  assert.equal(g.test("other/a.js"), false);
});

test("glob: 中间 ** 与末尾 ** 的边界语义", () => {
  const m = compileGlob("a/**/b");
  assert.equal(m.test("a/b"), true);
  assert.equal(m.test("a/x/b"), true);
  assert.equal(m.test("a/x/y/b"), true);
  assert.equal(m.test("x/a/b"), false);

  const tail = compileGlob("src/**");
  assert.equal(tail.test("src/a"), true);
  assert.equal(tail.test("src/a/b"), true);
  assert.equal(tail.test("src/.hidden/a"), false);

  const all = compileGlob("**");
  assert.equal(all.test("a"), true);
  assert.equal(all.test("a/b/c"), true);
  assert.equal(all.test(".git"), false);
});

test("glob: hidden(dot) 规则 —— 模式段需显式以点开头才可匹配点文件", () => {
  assert.equal(compileGlob("**/*.json").test(".config/app.json"), false);
  assert.equal(compileGlob("**/.config/*.json").test(".config/app.json"), true);
  assert.equal(compileGlob(".env*").test(".env"), true);
  assert.equal(compileGlob(".env*").test(".env.local"), true);
  assert.equal(compileGlob("*.json", { dot: true }).test(".foo.json"), true);
  assert.equal(compileGlob("**/*.ts", { dot: true }).test(".git/a.ts"), true);
});

test("glob: ?, {a,b}, 字符组 [] 与 Windows 路径分隔符兼容", () => {
  assert.equal(compileGlob("file?.ts").test("file1.ts"), true);
  assert.equal(compileGlob("file?.ts").test("file12.ts"), false);
  assert.equal(compileGlob("file?.ts").test("file/.ts"), false);

  assert.equal(compileGlob("*.{ts,js}").test("x.js"), true);
  assert.equal(compileGlob("*.{ts,js}").test("x.ts"), true);
  assert.equal(compileGlob("*.{ts,js}").test("x.json"), false);

  assert.equal(compileGlob("{src,test}/**/*.{ts,tsx}").test("test/unit/a.tsx"), true);
  assert.equal(compileGlob("{src,test}/**/*.{ts,tsx}").test("lib/a.ts"), false);

  assert.equal(compileGlob("[ab]d.ts").test("ad.ts"), true);
  assert.equal(compileGlob("[ab]d.ts").test("cd.ts"), false);
  assert.equal(compileGlob("[!ab]d.ts").test("cd.ts"), true);
  assert.equal(compileGlob("[!ab]d.ts").test("ad.ts"), false);

  // Windows 反斜杠 pattern 归一化
  assert.equal(compileGlob("src\\**\\*.ts").test("src/a/b.ts"), true);
  // 输入路径反斜杠归一化
  assert.equal(compileGlob("src/**/*.ts").test("src\\a\\b.ts"), true);

  // nocase
  assert.equal(compileGlob("SRC/*.TS", { nocase: true }).test("src/a.ts"), true);
  assert.equal(compileGlob("SRC/*.TS").test("src/a.ts"), false);
});

test("glob: globToRegExp 锚定整个字符串且拒绝路径穿越段", () => {
  const re = globToRegExp("src/*.ts");
  assert.equal(re.test("src/a.ts"), true);
  assert.equal(re.test("x/src/a.ts"), false);
  assert.equal(re.test("src/a.ts.tmp"), false);
  assert.equal(compileGlob("**/*").test("../outside/a.ts"), false); // '..' 点开头的段被 (?!\.) 拒绝
  assert.equal(compileGlob("*.ts").test("/abs/a.ts"), false);
});

test("glob: 长非匹配字符串下正则线性时间完成（无灾难性回溯）", () => {
  const re = globToRegExp("**/*.{ts,js}");
  const longPath = "a/".repeat(20_000) + "b".repeat(20_000);
  const t0 = Date.now();
  re.test(longPath);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 500, `glob 匹配耗时过长: ${elapsed}ms`);
});
