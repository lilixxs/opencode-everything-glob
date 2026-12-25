/**
 * search-options（everything_search 高级搜索选择器）验收测试。
 *
 * 被测接口：
 * - createSelection(input, cfg)：input 为 everything_search 工具输入（关键词字段名为 query，
 *   依据 src/index.js 的 searchSchema 与 test/search-tool.test.js 用例）；cfg 为
 *   normalizeOptions 归一化配置。
 * - 返回 {limit, pattern, accept(fullPath, stat), finish()}：
 *   - accept 接收绝对路径与 Node fs.Stats，以传入 stat 为准（filter.js 只 stat 一次后透传，
 *     不得重新 stat）；调用方（src/filter.js selection 分支）忽略其返回值，命中在内部记账；
 *   - finish() 同步返回 {content, metadata:{count, truncated, backend:"ipc"}}，不含 output
 *     字段（everything_search 无 output schema，宿主 F8 校验禁止 output）；
 *   - includeMetadata:true 时每行为 JSON {path,type,size,modified}；有匹配且截断时所有行
 *     仍为 JSON（不附空行或文本提示行），截断只通过 metadata.truncated 标记；
 *     纯文本路径截断时附空行 + 截断提示（与 glob 惯例一致）。
 *
 * 边界行为：
 * - 非法参数一律抛错且错误信息点名参数（与 glob 工具输入校验风格一致），不静默回退默认值；
 *   limit 超过 maxResults 时抛错（不钳制）。
 * - minSize/maxSize 与 modifiedAfter/modifiedBefore 均为闭区间（边界命中包含）。
 * - 重复路径去重不占用 top K 名额、不把 truncated 置真；默认（caseSensitive:false）按小写去重。
 * - 输出累计超过 maxOutputBytes 时 accept() 抛错（与 executor IPC 路径
 *   "IPC results exceeded maxOutputBytes" 约定一致），而非静默截断。
 * - 排序并列时按绝对路径升序决胜，保证与喂入顺序无关的确定性结果。
 * 其他测试覆盖：searchSchema 导出本身（test/search-tool.test.js 已覆盖
 * additionalProperties）、executor/filter 与权限层的集成行为、keyword 大小写策略之外的平台差异。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createSelection } from "../src/search-options.js";
import { normalizeOptions } from "../src/config.js";
import { buildEverythingQuery } from "../src/query.js";
import { makeSandbox } from "./helpers.js";

function makeCfg(overrides = {}) {
  return normalizeOptions(overrides, {});
}

function makeFile(root, rel, content = "x") {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  return full;
}

function makeDir(root, rel) {
  const full = path.join(root, rel);
  fs.mkdirSync(full, { recursive: true });
  return full;
}

function setMtime(full, iso) {
  const d = new Date(iso);
  fs.utimesSync(full, d, d);
}

// 模拟 filter.js 精筛循环：对每个候选 stat 一次后调用 accept
function acceptMany(selection, fullPaths) {
  for (const p of fullPaths) selection.accept(p, fs.statSync(p));
}

function resultLines(result) {
  assert.equal(typeof result.content, "string");
  return result.content.split("\n");
}

// finish() 返回结构：content + metadata{count, truncated, backend:"ipc"}，且无 output 字段
function assertShape(result) {
  assert.equal(typeof result.content, "string");
  assert.ok(result.metadata && typeof result.metadata === "object");
  assert.equal(result.metadata.backend, "ipc");
  assert.ok(Number.isInteger(result.metadata.count), "count 应为整数");
  assert.equal(typeof result.metadata.truncated, "boolean");
  assert.ok(!("output" in result), "everything_search 无 output schema，不得返回 output 字段");
}

test("search-options: limit 归一化（默认 maxResults、0 合法、超界抛错不钳制）", () => {
  const cfg = makeCfg();
  assert.equal(createSelection({}, cfg).limit, 100);
  assert.equal(createSelection({ query: "x" }, cfg).limit, 100);
  assert.equal(createSelection({ limit: 0 }, cfg).limit, 0);
  assert.equal(createSelection({ limit: 5 }, cfg).limit, 5);
  assert.equal(createSelection({ limit: 100 }, cfg).limit, 100);

  const small = makeCfg({ maxResults: 10 });
  assert.equal(createSelection({}, small).limit, 10);
  assert.equal(createSelection({ limit: 10 }, small).limit, 10);

  assert.throws(() => createSelection({ limit: 101 }, cfg), /limit/);
  assert.throws(() => createSelection({ limit: 11 }, small), /limit/);
  assert.throws(() => createSelection({ limit: -1 }, cfg), /limit/);
  assert.throws(() => createSelection({ limit: 1.5 }, cfg), /limit/);
  assert.throws(() => createSelection({ limit: "abc" }, cfg), /limit/);
});

test("search-options: pattern 为 Everything 粗筛超集（关键词/扩展名进 terms，不安全词不注入）", (t) => {
  const root = makeSandbox(t, "pattern");
  const cfg = makeCfg();

  const byQuery = createSelection({ query: "foo" }, cfg);
  assert.equal(typeof byQuery.pattern, "string");
  assert.ok(byQuery.pattern.length > 0);
  const kwTerms = buildEverythingQuery(byQuery.pattern, root).terms;
  assert.ok(kwTerms.some((term) => term.includes("foo")), `粗筛项应含关键词: ${JSON.stringify(kwTerms)}`);

  const byExt = createSelection({ extensions: [".ts", "js"] }, cfg);
  const extTerms = buildEverythingQuery(byExt.pattern, root).terms;
  assert.ok(
    extTerms.some((term) => term.includes("ts")) && extTerms.some((term) => term.includes("js")),
    `扩展名应进入粗筛项: ${JSON.stringify(extTerms)}`,
  );

  // 通配符/空格/竖线等不安全关键词不得注入 Everything 查询（回退为无文件名粗筛的超集）
  for (const unsafe of ["re*rt", "a b", "a|b"]) {
    const sel = createSelection({ query: unsafe }, cfg);
    assert.equal(
      buildEverythingQuery(sel.pattern, root).terms.length,
      0,
      `query=${JSON.stringify(unsafe)} 不应进入粗筛项`,
    );
  }

  const noFilter = createSelection({}, cfg);
  assert.ok(typeof noFilter.pattern === "string" && noFilter.pattern.length > 0);
  buildEverythingQuery(noFilter.pattern, root); // 可构造查询、不抛错即可
});

test("search-options: query 按文件名（basename）字面量子串匹配，非 glob", (t) => {
  const root = makeSandbox(t, "query");
  const cfg = makeCfg();
  const a = makeFile(root, "report-2026.txt");
  const b = makeFile(root, "daily-report.md");
  const c = makeFile(root, "sub/myreport.txt"); // 子目录内，文件名含关键词
  const d = makeFile(root, "reports/plain.txt"); // 目录名含关键词、文件名不含
  const e = makeFile(root, "repot.txt"); // 拼写不同

  const sel = createSelection({ query: "report" }, cfg);
  acceptMany(sel, [d, e, b, a, c]); // 乱序喂入
  const r = sel.finish();
  assertShape(r);
  assert.equal(r.metadata.count, 3);
  assert.equal(r.metadata.truncated, false);
  assert.deepEqual(resultLines(r).slice().sort(), [a, b, c].sort());

  // 字面量语义：通配符不解释，仅当作普通子串
  const star = createSelection({ query: "re*rt" }, cfg);
  acceptMany(star, [a, e]);
  const rs = star.finish();
  assert.equal(rs.metadata.count, 0);
  assert.equal(rs.content, "No files found");
});

test("search-options: query/extensions 大小写敏感性跟随 cfg.caseSensitive", (t) => {
  const root = makeSandbox(t, "case");
  const f = makeFile(root, "report.txt");
  const ts = makeFile(root, "a.ts");
  const js = makeFile(root, "b.js");

  const ciQuery = createSelection({ query: "REPORT" }, makeCfg({ caseSensitive: false }));
  acceptMany(ciQuery, [ts, f]);
  assert.equal(ciQuery.finish().metadata.count, 1);

  const ciExt = createSelection({ extensions: [".TS"] }, makeCfg({ caseSensitive: false }));
  acceptMany(ciExt, [ts, js]);
  assert.equal(ciExt.finish().metadata.count, 1);

  const cs = createSelection({ query: "REPORT" }, makeCfg({ caseSensitive: true }));
  acceptMany(cs, [f]);
  assert.equal(cs.finish().content, "No files found");
});

test("search-options: extensions 过滤（可带点、精确后缀、空数组不过滤）", (t) => {
  const root = makeSandbox(t, "ext");
  const cfg = makeCfg();
  const ts = makeFile(root, "a.ts");
  const js = makeFile(root, "b.js");
  const md = makeFile(root, "c.md");
  const tsx = makeFile(root, "d.tsx");
  const noext = makeFile(root, "noext");
  const all = [ts, js, md, tsx, noext];

  const run = (extensions) => {
    const sel = createSelection({ extensions }, cfg);
    acceptMany(sel, all);
    return sel.finish();
  };

  assert.deepEqual(resultLines(run([".ts"])).sort(), [ts]);
  assert.deepEqual(resultLines(run(["ts"])).sort(), [ts]);
  assert.deepEqual(resultLines(run([".ts", "js"])).sort(), [ts, js].sort());
  assert.equal(run([]).metadata.count, 5);
});

test("search-options: type 过滤 file/directory/all", (t) => {
  const root = makeSandbox(t, "type");
  const cfg = makeCfg();
  const f1 = makeFile(root, "f1.txt");
  const sub1 = makeDir(root, "sub1");
  const f2 = makeFile(root, "sub1/f2.txt");
  const sub2 = makeDir(root, "sub2");
  const all = [f1, sub1, f2, sub2];

  const run = (type) => {
    const sel = createSelection({ type }, cfg);
    acceptMany(sel, all);
    return sel.finish();
  };

  assert.deepEqual(resultLines(run("file")).sort(), [f1, f2].sort());
  assert.deepEqual(resultLines(run("directory")).sort(), [sub1, sub2].sort());
  const ra = run("all");
  assert.equal(ra.metadata.count, 4);
  assert.deepEqual(resultLines(ra).sort(), [f1, f2, sub1, sub2].sort());
});

test("search-options: minSize/maxSize 字节闭区间过滤", (t) => {
  const root = makeSandbox(t, "size");
  const cfg = makeCfg();
  const s10 = makeFile(root, "s10.txt", "0123456789");
  const s50 = makeFile(root, "s50.txt", "x".repeat(50));
  const s100 = makeFile(root, "s100.txt", "x".repeat(100));
  const s500 = makeFile(root, "s500.txt", "x".repeat(500));
  const s1000 = makeFile(root, "s1000.txt", "x".repeat(1000));
  const all = [s10, s50, s100, s500, s1000];

  const run = (input) => {
    const sel = createSelection(input, cfg);
    acceptMany(sel, all);
    return sel.finish();
  };

  assert.deepEqual(resultLines(run({ minSize: 50, maxSize: 500 })).sort(), [s50, s100, s500].sort());
  assert.deepEqual(resultLines(run({ minSize: 200 })).sort(), [s500, s1000].sort());
  assert.deepEqual(resultLines(run({ maxSize: 100 })).sort(), [s10, s50, s100].sort());
  assert.equal(run({ minSize: 1000, maxSize: 1000 }).metadata.count, 1); // 双边界同时命中
});

test("search-options: modifiedAfter/modifiedBefore ISO 闭区间（Z、时区偏移与日期形式）", (t) => {
  const root = makeSandbox(t, "mtime");
  const cfg = makeCfg();
  const t0 = makeFile(root, "t0.txt");
  const t1 = makeFile(root, "t1.txt");
  const t2 = makeFile(root, "t2.txt");
  const t3 = makeFile(root, "t3.txt");
  const M0 = "2026-01-09T23:59:59.000Z";
  const M1 = "2026-01-10T08:00:00.000Z";
  const M2 = "2026-01-15T08:30:00.000Z";
  const M3 = "2026-01-20T12:00:00.000Z";
  setMtime(t0, M0);
  setMtime(t1, M1);
  setMtime(t2, M2);
  setMtime(t3, M3);
  const all = [t0, t1, t2, t3];

  const run = (input) => {
    const sel = createSelection(input, cfg);
    acceptMany(sel, all);
    return sel.finish();
  };

  assert.deepEqual(resultLines(run({ modifiedAfter: M2 })).sort(), [t2, t3].sort()); // 下边界含
  assert.deepEqual(resultLines(run({ modifiedBefore: M2 })).sort(), [t0, t1, t2].sort()); // 上边界含
  assert.deepEqual(resultLines(run({ modifiedAfter: M1, modifiedBefore: M3 })).sort(), [t1, t2, t3].sort());
  assert.deepEqual(resultLines(run({ modifiedAfter: M2, modifiedBefore: M2 })).sort(), [t2]); // 退化窗口
  // +02:00 偏移形式与 Z 形式表示同一时刻
  assert.deepEqual(resultLines(run({ modifiedAfter: "2026-01-15T10:30:00+02:00" })).sort(), [t2, t3].sort());
  // 日期形式（YYYY-MM-DD）按 UTC 零点解释
  assert.deepEqual(resultLines(run({ modifiedAfter: "2026-01-10" })).sort(), [t1, t2, t3].sort());
});

test("search-options: sortBy name/path/size/modified × asc/desc，并列按路径升序决胜", (t) => {
  const root = makeSandbox(t, "sort");
  const cfg = makeCfg();

  const fa = makeFile(root, "a.txt");
  const fb = makeFile(root, "b.txt");
  const fc = makeFile(root, "c.txt");
  const runName = (order) => {
    const sel = createSelection({ sortBy: "name", sortOrder: order }, cfg);
    acceptMany(sel, [fb, fc, fa]);
    return resultLines(sel.finish());
  };
  assert.deepEqual(runName("asc"), [fa, fb, fc]);
  assert.deepEqual(runName("desc"), [fc, fb, fa]);

  // path 与 name 排序结果可区分
  const pz = makeFile(root, "sub1/z.txt");
  const pa = makeFile(root, "sub2/a.txt");
  const top = makeFile(root, "top.txt");
  const runPath = (order) => {
    const sel = createSelection({ sortBy: "path", sortOrder: order }, cfg);
    acceptMany(sel, [top, pz, pa]);
    return resultLines(sel.finish());
  };
  assert.deepEqual(runPath("asc"), [pz, pa, top]);
  assert.deepEqual(runPath("desc"), [top, pa, pz]);
  const byName = createSelection({ sortBy: "name", sortOrder: "asc" }, cfg);
  acceptMany(byName, [top, pz, pa]);
  assert.deepEqual(resultLines(byName.finish()), [pa, top, pz]);

  const s1 = makeFile(root, "sz-small.txt", "x".repeat(10));
  const s2 = makeFile(root, "sz-mid.txt", "x".repeat(20));
  const s3 = makeFile(root, "sz-big.txt", "x".repeat(30));
  const runSize = (order) => {
    const sel = createSelection({ sortBy: "size", sortOrder: order }, cfg);
    acceptMany(sel, [s3, s1, s2]);
    return resultLines(sel.finish());
  };
  assert.deepEqual(runSize("asc"), [s1, s2, s3]);
  assert.deepEqual(runSize("desc"), [s3, s2, s1]);

  // 名称序与时间序相反，确保确实按 mtime 排序
  const m1 = makeFile(root, "mo-a.txt");
  const m2 = makeFile(root, "mo-b.txt");
  const m3 = makeFile(root, "mo-c.txt");
  setMtime(m1, "2026-03-03T00:00:00.000Z");
  setMtime(m2, "2026-03-01T00:00:00.000Z");
  setMtime(m3, "2026-03-02T00:00:00.000Z");
  const runMod = (order) => {
    const sel = createSelection({ sortBy: "modified", sortOrder: order }, cfg);
    acceptMany(sel, [m3, m1, m2]);
    return resultLines(sel.finish());
  };
  assert.deepEqual(runMod("asc"), [m2, m3, m1]);
  assert.deepEqual(runMod("desc"), [m1, m3, m2]);

  // size 并列时无论方向都按绝对路径升序（tie-a < tie-b，与名称序 a.txt<z.txt 相反），
  // 且与喂入顺序无关
  const ta = makeFile(root, "tie-a/z.txt", "x".repeat(10));
  const tb = makeFile(root, "tie-b/a.txt", "x".repeat(10));
  for (const order of ["asc", "desc"]) {
    const sel = createSelection({ sortBy: "size", sortOrder: order }, cfg);
    acceptMany(sel, [tb, ta]);
    assert.deepEqual(resultLines(sel.finish()), [ta, tb], `size 并列时 ${order} 应按路径升序决胜`);
  }
});

test("search-options: 全局 top K（按排序取前 K，而非先到先得）", (t) => {
  const root = makeSandbox(t, "topk");
  const cfg = makeCfg();
  const n1 = makeFile(root, "n1.txt", "x".repeat(10));
  const n2 = makeFile(root, "n2.txt", "x".repeat(40));
  const n3 = makeFile(root, "n3.txt", "x".repeat(20));
  const n4 = makeFile(root, "n4.txt", "x".repeat(50));
  const n5 = makeFile(root, "n5.txt", "x".repeat(30));

  const sel = createSelection({ sortBy: "size", sortOrder: "desc", limit: 2 }, cfg);
  acceptMany(sel, [n1, n2, n3, n4, n5]);
  const r = sel.finish();
  assertShape(r);
  assert.equal(r.metadata.count, 2);
  assert.equal(r.metadata.truncated, true);
  const lines = resultLines(r);
  assert.deepEqual(lines.slice(0, 2), [n4, n2]); // 全局最大的两项，而非最先到达的 n1/n2
  assert.ok(lines.includes(""), "截断提示前应有空行");
  assert.ok(/truncated/i.test(lines[lines.length - 1]), "截断时应附截断提示行");

  const asc = createSelection({ sortBy: "size", sortOrder: "asc", limit: 2 }, cfg);
  acceptMany(asc, [n5, n3, n1, n4, n2]);
  assert.deepEqual(resultLines(asc.finish()).slice(0, 2), [n1, n3]);

  const all = createSelection({ sortBy: "size", sortOrder: "desc", limit: 10 }, cfg);
  acceptMany(all, [n1, n2, n3, n4, n5]);
  const ra = all.finish();
  assert.equal(ra.metadata.count, 5);
  assert.equal(ra.metadata.truncated, false);
  assert.deepEqual(resultLines(ra), [n4, n2, n5, n3, n1]);

  // limit 恰好等于命中数：不截断
  const exact = createSelection({ sortBy: "size", sortOrder: "desc", limit: 5 }, cfg);
  acceptMany(exact, [n1, n2, n3, n4, n5]);
  const re = exact.finish();
  assert.equal(re.metadata.count, 5);
  assert.equal(re.metadata.truncated, false);
});

test("search-options: 重复路径去重，不占 top K 名额、不置 truncated", (t) => {
  const root = makeSandbox(t, "dup");
  const a = makeFile(root, "dup-a.txt", "x".repeat(10));
  const b = makeFile(root, "dup-b.txt", "x".repeat(40));
  const statA = fs.statSync(a);

  const sel = createSelection({}, makeCfg());
  sel.accept(a, statA);
  sel.accept(a, statA);
  sel.accept(a, statA);
  sel.accept(b, fs.statSync(b));
  const r = sel.finish();
  assertShape(r);
  assert.equal(r.metadata.count, 2);
  assert.deepEqual(resultLines(r).sort(), [a, b].sort());

  // 重复不膨胀截断：不同路径仅 2 个 <= limit 3
  const s2 = createSelection({ limit: 3 }, makeCfg());
  s2.accept(b, fs.statSync(b));
  s2.accept(b, fs.statSync(b));
  s2.accept(b, fs.statSync(b));
  s2.accept(a, statA);
  const r2 = s2.finish();
  assert.equal(r2.metadata.count, 2);
  assert.equal(r2.metadata.truncated, false);

  // 重复不挤占 top K 名额：limit 1 时最大者胜出
  const s3 = createSelection({ sortBy: "size", sortOrder: "desc", limit: 1 }, makeCfg());
  s3.accept(a, statA);
  s3.accept(a, statA);
  s3.accept(b, fs.statSync(b));
  const r3 = s3.finish();
  assert.equal(r3.metadata.count, 1);
  assert.equal(r3.metadata.truncated, true);
  assert.deepEqual(resultLines(r3).slice(0, 1), [b]);

  // 默认大小写不敏感去重：win32 路径大小写不同视为同一路径
  const s4 = createSelection({}, makeCfg({ caseSensitive: false }));
  const upper = path.join(root, "DUP-A.TXT");
  s4.accept(a, statA);
  s4.accept(upper, fs.statSync(upper));
  assert.equal(s4.finish().metadata.count, 1);
});

test("search-options: includeMetadata 每行 JSON {path,type,size,modified}，截断只标 metadata", (t) => {
  const root = makeSandbox(t, "meta");
  const cfg = makeCfg();
  const dir = makeDir(root, "meta-dir");
  const file = makeFile(root, "meta-file.txt", "x".repeat(42));
  setMtime(dir, "2026-04-01T00:00:00.000Z");
  setMtime(file, "2026-04-02T00:00:00.000Z");
  const dStat = fs.statSync(dir);
  const fStat = fs.statSync(file);

  const sel = createSelection(
    { type: "all", includeMetadata: true, sortBy: "name", sortOrder: "asc" },
    cfg,
  );
  acceptMany(sel, [file, dir]);
  const r = sel.finish();
  assertShape(r);
  assert.equal(r.metadata.count, 2);
  const lines = resultLines(r);
  assert.equal(lines.length, 2, "未截断时不应有附加提示行");
  const objs = lines.map((l) => JSON.parse(l));
  assert.deepEqual(Object.keys(objs[0]).sort(), ["modified", "path", "size", "type"]);
  assert.equal(objs[0].path, dir); // name asc: meta-dir < meta-file
  assert.equal(objs[0].type, "directory");
  assert.equal(objs[0].size, dStat.size);
  assert.equal(Date.parse(objs[0].modified), dStat.mtime.getTime());
  assert.equal(objs[1].path, file);
  assert.equal(objs[1].type, "file");
  assert.equal(objs[1].size, fStat.size);
  assert.equal(Date.parse(objs[1].modified), fStat.mtime.getTime());

  // 截断（有匹配且 includeMetadata）：所有行都必须可 JSON.parse，不附空行或文本提示，
  // 截断只通过 metadata.truncated 标记
  const x = makeFile(root, "meta-x.txt", "y");
  const y = makeFile(root, "meta-y.txt", "z");
  const tr = createSelection(
    { type: "file", includeMetadata: true, sortBy: "name", sortOrder: "asc", limit: 2 },
    cfg,
  );
  acceptMany(tr, [y, x, file]);
  const rt = tr.finish();
  assert.equal(rt.metadata.count, 2);
  assert.equal(rt.metadata.truncated, true); // 截断的唯一标记
  const tl = resultLines(rt);
  assert.equal(tl.length, 2, "截断时也应只有 K 行 JSON，不得附加提示行");
  const tObjs = tl.map((l) => JSON.parse(l)); // 任何一行不可解析即失败
  assert.ok(tl.every((l) => !/truncated/i.test(l)), "不得混入文本截断提示");
  assert.equal(tObjs[0].path, file);
  assert.equal(tObjs[1].path, x);
});

test("search-options: 输出超过 maxOutputBytes 时 accept 抛错（与 IPC 上限约定一致）", (t) => {
  const root = makeSandbox(t, "cap");
  const files = [];
  for (let i = 0; i < 20; i++) {
    files.push(makeFile(root, `cap-file-${String(i).padStart(3, "0")}-long-padding-name.txt`, "x"));
  }

  const tight = makeCfg({ maxOutputBytes: 1024 });
  assert.equal(tight.maxOutputBytes, 1024);
  const sel = createSelection({ sortBy: "name", sortOrder: "asc" }, tight);
  let accepted = 0;
  let err = null;
  for (const f of files) {
    try {
      sel.accept(f, fs.statSync(f));
      accepted++;
    } catch (e) {
      err = e;
      break;
    }
  }
  assert.ok(err, "累计保留字节超过 maxOutputBytes 应抛错");
  assert.match(err.message, /maxOutputBytes/);
  assert.ok(accepted >= 1 && accepted < files.length, `应在累积中途抛错而非全量保留: accepted=${accepted}`);

  // 宽松上限（默认 4 MiB）下同批文件完整返回
  const selBig = createSelection({ sortBy: "name", sortOrder: "asc" }, makeCfg());
  acceptMany(selBig, files);
  const r = selBig.finish();
  assertShape(r);
  assert.equal(r.metadata.count, files.length);
  assert.equal(r.metadata.truncated, false);
});

test("search-options: 无命中时返回 No files found 且 backend 仍为 ipc", (t) => {
  const root = makeSandbox(t, "empty");
  const f = makeFile(root, "plain.txt");

  const miss = createSelection({ query: "zzz-no-match" }, makeCfg());
  acceptMany(miss, [f]);
  const r = miss.finish();
  assertShape(r);
  assert.equal(r.content, "No files found");
  assert.equal(r.metadata.count, 0);
  assert.equal(r.metadata.truncated, false);

  const noFeed = createSelection({ query: "x" }, makeCfg());
  const r2 = noFeed.finish();
  assert.equal(r2.content, "No files found");
  assert.equal(r2.metadata.count, 0);
  assert.equal(r2.metadata.backend, "ipc");
});

test("search-options: accept 以传入的 fs.Stats 为准（不重新 stat）", (t) => {
  const root = makeSandbox(t, "stat");
  const small = makeFile(root, "stat-small.txt", "x".repeat(10));
  const big = makeFile(root, "stat-big.txt", "x".repeat(500));
  setMtime(small, "2026-02-01T00:00:00.000Z");
  setMtime(big, "2026-05-01T00:00:00.000Z");
  const bigStat = fs.statSync(big);

  // 把 big 的 stat 用在 small 的路径上：过滤与元数据都应取传入值，而非磁盘真值
  const sel = createSelection({ minSize: 100, includeMetadata: true }, makeCfg());
  sel.accept(small, bigStat);
  const r = sel.finish();
  assert.equal(r.metadata.count, 1); // 传入 size=500 通过 minSize，而非磁盘上的 10
  const obj = JSON.parse(resultLines(r)[0]);
  assert.equal(obj.path, small);
  assert.equal(obj.size, 500);
  assert.equal(Date.parse(obj.modified), bigStat.mtime.getTime());
});

test("search-options: query + extensions + type + 大小/时间窗组合过滤", (t) => {
  const root = makeSandbox(t, "combo");
  const cfg = makeCfg();
  const hit = makeFile(root, "combo-report-final.pdf", "x".repeat(300));
  const wrongExt = makeFile(root, "combo-report-draft.txt", "x".repeat(300));
  const wrongName = makeFile(root, "combo-summary.pdf", "x".repeat(300));
  const wrongTime = makeFile(root, "combo-report-old.pdf", "x".repeat(300));
  const wrongType = makeDir(root, "combo-report-dir.pdf"); // 目录名带 .pdf，靠 stat 判型排除
  setMtime(hit, "2026-06-15T00:00:00.000Z");
  setMtime(wrongTime, "2026-01-01T00:00:00.000Z");

  const sel = createSelection(
    {
      query: "report",
      extensions: [".pdf"],
      type: "file",
      minSize: 100,
      modifiedAfter: "2026-06-01T00:00:00Z",
      modifiedBefore: "2026-06-30T23:59:59.999Z",
      sortBy: "name",
      sortOrder: "asc",
    },
    cfg,
  );
  acceptMany(sel, [wrongType, wrongTime, wrongName, wrongExt, hit]);
  const r = sel.finish();
  assertShape(r);
  assert.equal(r.metadata.count, 1);
  assert.deepEqual(resultLines(r), [hit]);
});

test("search-options: 非法参数一律抛错且错误信息点名参数", () => {
  const cfg = makeCfg();
  const cases = [
    [{ bogusKey: 1 }, /unknown/i],
    [{ limit: -1 }, /limit/],
    [{ limit: 1.5 }, /limit/],
    [{ limit: "abc" }, /limit/],
    [{ limit: 101 }, /limit/],
    [{ query: 123 }, /query/],
    [{ query: ["a"] }, /query/],
    [{ query: "a\0b" }, /query/],
    [{ extensions: "ts" }, /extensions/],
    [{ extensions: [123] }, /extensions/],
    [{ extensions: [""] }, /extension/i],
    [{ type: "symlink" }, /type/],
    [{ minSize: -1 }, /minSize/],
    [{ maxSize: "abc" }, /maxSize/],
    [{ minSize: 500, maxSize: 100 }, /size/i],
    [{ modifiedAfter: "not-a-date" }, /modifiedAfter/],
    [{ modifiedAfter: "2026-01-15T08:30:00" }, /modifiedAfter/], // 缺时区
    [{ modifiedBefore: "2026-02-30" }, /modifiedBefore/], // 非法日历日期
    [{ modifiedAfter: "2026-06-02T00:00:00Z", modifiedBefore: "2026-06-01T00:00:00Z" }, /modification/i],
    [{ sortBy: "bogus" }, /sortBy/],
    [{ sortOrder: "up" }, /sortOrder/],
    [{ includeMetadata: "yes" }, /includeMetadata/],
    [{ hidden: 1 }, /hidden/],
    [{ path: "" }, /path/],
  ];
  for (const [input, re] of cases) {
    assert.throws(() => createSelection(input, cfg), re, `input=${JSON.stringify(input)}`);
  }
});
