import fs from "node:fs/promises";
import path from "node:path";
import { createDeadline } from "./util.js";
import { isIgnoredByRules } from "./ignore.js";

/**
 * 判断某目录名是否属于默认排除目录（且未被 glob 模式显式点名）。
 * 大小写比较与平台文件系统习惯一致（Windows 不区分大小写）。
 */
export function isExcludedDirName(dirName, excludeDirs, literalSegments) {
  if (!excludeDirs || excludeDirs.length === 0) return false;
  if (literalSegments?.has(dirName)) return false;
  const lower = process.platform === "win32" ? dirName.toLowerCase() : dirName;
  for (const ex of excludeDirs) {
    const exNorm = process.platform === "win32" ? ex.toLowerCase() : ex;
    if (exNorm === lower && !(literalSegments && literalSegments.has(ex))) {
      // literalSegments.has(dirName) 已在上面覆盖精确匹配；此处兼容大小写不敏感文件系统上的显式点名
      if (process.platform === "win32") {
        for (const lit of literalSegments) {
          if (lit.toLowerCase() === lower) return false;
        }
      }
      return true;
    }
  }
  return false;
}

/** 检查相对路径中的目录段是否命中排除目录（非显式点名时）。 */
export function hasExcludedDirSegment(relPosix, excludeDirs, literalSegments) {
  const segs = relPosix.replace(/\\/g, "/").split("/");
  // 最后一个段可能是文件名，但目录本身作为候选时也可能匹配排除名；统一交给字面量点名豁免判断
  for (const seg of segs) {
    if (isExcludedDirName(seg, excludeDirs, literalSegments)) return true;
  }
  return false;
}

/**
 * 自带快速目录遍历（fallback='fast-walk'）：
 * - 迭代式 BFS，无递归调用栈；不进入符号链接/联接点目录（杜绝循环）
 * - 有界并发（每批 32 个 readdir）+ 超时中断 + 最大深度 + 收集数上限
 * - 绝不调用任何名为 glob 的工具或 ctx.tool，天然无递归
 */
export async function searchFastWalk({
  searchRoot,
  matchRel,
  excludeDirs = [],
  literalSegments,
  gitignoreRules = [],
  maxDepth = 64,
  timeoutMs = 5000,
  signal,
  collectLimit = 100,
  readdirImpl = fs.readdir,
  batchSize = 32,
}) {
  const deadline = createDeadline(timeoutMs, signal, "fast-walk");
  const queue = [{ dir: searchRoot, rel: "", depth: 0 }];
  const candidates = [];
  let head = 0;
  let timedOut = false;
  let scanned = 0;

  try {
    while (head < queue.length) {
      if (candidates.length >= collectLimit) break;
      if (deadline.signal.aborted) {
        if (signal?.aborted) throw signal.reason ?? new Error("Search aborted by caller");
        timedOut = true;
        break;
      }

      const batch = queue.slice(head, head + batchSize);
      head += batch.length;
      if (head >= 1024 && head * 2 >= queue.length) {
        queue.splice(0, head);
        head = 0;
      }

      const work = Promise.all(
        batch.map(async (item) => {
          try {
            const entries = await readdirImpl(item.dir, { withFileTypes: true, signal: deadline.signal });
            return { item, entries, ok: true };
          } catch {
            return { item, entries: [], ok: false }; // 无权限/已删除目录跳过
          }
        }),
      );

      let results, onAbort;
      try {
        results = await Promise.race([
          work,
          new Promise((_, rej) => {
            onAbort = () => {
              const e = new Error("fast-walk interrupted");
              e.code = "WALK_INTERRUPTED";
              rej(e);
            };
            if (deadline.signal.aborted) onAbort();
            else deadline.signal.addEventListener("abort", onAbort, { once: true });
          }),
        ]);
      } catch (err) {
        if (signal?.aborted) throw signal.reason ?? err;
        timedOut = true;
        break;
      } finally {
        deadline.signal.removeEventListener("abort", onAbort);
      }

      for (const { item, entries, ok } of results) {
        if (!ok) continue;
        scanned += entries.length;
        // 排序保证遍历顺序稳定
        entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        for (const ent of entries) {
          const name = ent.name;
          const relPosix = item.rel ? `${item.rel}/${name}` : name;
          const isDir = ent.isDirectory() && !ent.isSymbolicLink();

          if (isDir && isExcludedDirName(name, excludeDirs, literalSegments)) {
            continue; // 不返回也不下钻
          }

          if (matchRel(relPosix)) {
            const ignored = isIgnoredByRules(relPosix, isDir, gitignoreRules);
            if (!ignored) {
              candidates.push({
                fullPath: path.join(item.dir, name),
                typeHint: isDir ? "directory" : ent.isSymbolicLink() ? undefined : "file",
              });
              if (candidates.length >= collectLimit) break;
            }
          }

          // 仅下钻真实目录（不跟随符号链接/联接点），受 maxDepth 限制
          if (isDir && item.depth < maxDepth) {
            queue.push({ dir: path.join(item.dir, name), rel: relPosix, depth: item.depth + 1 });
          }
        }
        if (candidates.length >= collectLimit) break;
      }
    }
  } finally {
    deadline.clear();
  }

  // 如果因为收集满上限而提前停止且队列还有未处理目录，或者超时中断，都可能还有更多结果
  const stoppedEarly = timedOut || head < queue.length || candidates.length >= collectLimit;
  return {
    candidates,
    timedOut,
    truncated: stoppedEarly,
    scanned,
  };
}
