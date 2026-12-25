import fs from "node:fs";
import path from "node:path";
import { isPathInsideOrEqual, safeRealpath } from "./util.js";
import { hasExcludedDirSegment } from "./walk.js";
import { isIgnoredByRules } from "./ignore.js";

/**
 * 对后端候选路径做统一的安全与语义过滤，并格式化为与内置 glob 对齐的结构：
 * - 工作区（除非 allowExternalPaths）与指定 path 目录双重范围约束
 * - 排除符号链接/联接点 realpath 逃逸与指向根目录自身之外的越界项
 * - 本地 glob 正则精确匹配（含 **、{a,b}、hidden 规则）、排除目录、gitignore
 * - 磁盘存在性校验（剔除 Everything 索引延迟产生的已删除文件）与 file/directory 类型判定
 * - output 为相对工作区目录路径（与内置 path.relative(location.directory, abs) 一致），
 *   content 为绝对路径逐行文本（与内置 toModelContent 一致），附截断提示
 */
export function filterAndFormatCandidates({
  candidates,
  searchRoot,
  searchReal,
  workspaceDir,
  workspaceReal,
  allowExternalPaths = false,
  matcher,
  excludeDirs = [],
  gitignoreRules = [],
  limit,
  backendMayHaveMore = false,
  extraMetadata = {},
  entries = [],
  seen = new Set(),
  deferPartial = false,
  selection,
}) {
  let exceededLimit = false;

  for (const cand of candidates) {
    if (!cand || typeof cand.fullPath !== "string") continue;
    if (!path.isAbsolute(cand.fullPath)) continue;
    const fullPath = path.normalize(cand.fullPath);

    // 1. 必须在指定搜索目录内（且不是搜索目录本身）
    if (!isPathInsideOrEqual(searchRoot, fullPath)) continue;
    const relSearch = path.relative(searchRoot, fullPath);
    if (!relSearch) continue;

    // 2. 默认不得越出工作区
    if (!allowExternalPaths && !isPathInsideOrEqual(workspaceDir, fullPath)) continue;

    // 3. 相对搜索根的 glob 精确匹配
    const relPosix = relSearch.split(path.sep).join("/");
    if (matcher && !matcher.test(relPosix)) continue;

    // 4. 排除目录段（显式点名豁免）
    if (hasExcludedDirSegment(relPosix, excludeDirs, matcher?.literalSegments)) continue;

    // 5. 磁盘存在性 + 类型
    let st;
    try {
      st = fs.statSync(fullPath);
    } catch {
      continue;
    }
    const isDir = st.isDirectory();

    // 6. gitignore 简单规则
    if (isIgnoredByRules(relPosix, isDir, gitignoreRules)) continue;

    // 7. realpath 防符号链接/联接点逃逸
    const real = safeRealpath(fullPath);
    if (!real) continue;
    if (!isPathInsideOrEqual(searchReal, real)) continue;
    if (path.relative(searchReal, real) === "") continue; // 不能是搜索根自身
    if (!allowExternalPaths && !isPathInsideOrEqual(workspaceReal, real)) continue;

    if (selection) {
      selection.accept(fullPath, st);
      continue;
    }
    const dedupKey = process.platform === "win32" ? fullPath.toLowerCase() : fullPath;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    const relToWorkspace = path.relative(workspaceDir, fullPath);
    entries.push({
      path: relToWorkspace,
      type: isDir ? "directory" : "file",
      absPath: fullPath,
    });

    if (entries.length > limit) {
      exceededLimit = true;
      break;
    }
  }

  // 等最后一页再构造输出，避免每页重新复制前面的所有结果。
  if (selection || (deferPartial && backendMayHaveMore && entries.length < limit)) return null;
  const finalEntries = entries.slice(0, limit);
  const truncated = exceededLimit || (backendMayHaveMore && finalEntries.length >= limit && limit > 0);
  const output = finalEntries.map((e) => ({ path: e.path, type: e.type }));

  const contentLines = finalEntries.length === 0 ? ["No files found"] : finalEntries.map((e) => path.resolve(workspaceDir, e.path));
  if (truncated) {
    contentLines.push("", `(Results are truncated: showing first ${finalEntries.length} results. Consider using a more specific path or pattern.)`);
  }

  return {
    output,
    content: contentLines.join("\n"),
    metadata: {
      count: finalEntries.length,
      truncated,
      ...extraMetadata,
    },
  };
}
