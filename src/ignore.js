import fs from "node:fs";
import path from "node:path";
import { globToRegExp } from "./glob.js";

/**
 * 读取目录根下的 .gitignore 并实现基础规则（非完整 gitignore 语义）：
 * - 支持空行、# 注释、! 取反、末尾 / 目录专用、前导 / 根锚定、含 / 的模式按根锚定
 * - 不支持嵌套 .gitignore、.git/info/exclude、全局 gitignore、转义空格等全部边角语义
 * - 与 git 一致：已排除目录内部不能靠 ! 重新包含
 */
export function loadGitignoreRules(dir) {
  const file = path.join(dir, ".gitignore");
  let content;
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > 256 * 1024) return [];
    content = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return parseGitignoreRules(content);
}

export function parseGitignoreRules(content) {
  const rules = [];
  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.replace(/\s+$/, "");
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("\\#")) line = line.slice(1);
    let negated = false;
    if (line.startsWith("!")) {
      negated = true;
      line = line.slice(1);
    } else if (line.startsWith("\\!")) {
      line = line.slice(1);
    }
    let dirOnly = false;
    if (line.endsWith("/")) {
      dirOnly = true;
      line = line.slice(0, -1);
    }
    let anchored = line.startsWith("/");
    if (anchored) line = line.slice(1);
    if (!line) continue;
    if (line.includes("/")) anchored = true;

    const pattern = anchored ? line : `**/${line}`;
    const regex = globToRegExp(pattern, { dot: true, nocase: process.platform === "win32" });
    rules.push({ pattern, regex, negated, dirOnly, anchored });
  }
  return rules;
}

/**
 * 判断相对路径（正斜杠、相对于读取 .gitignore 的根）是否被忽略。
 * @param {string} relPosix
 * @param {boolean} isDir
 * @param {Array<{ regex: RegExp, negated: boolean, dirOnly: boolean }>} rules
 */
export function isIgnoredByRules(relPosix, isDir, rules) {
  if (!rules || rules.length === 0) return false;
  const norm = relPosix.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!norm) return false;
  const segs = norm.split("/");
  const dirPrefixes = [];
  for (let k = 1; k < segs.length; k++) dirPrefixes.push(segs.slice(0, k).join("/"));

  let ignored = false;
  for (const rule of rules) {
    let matched = false;
    if (rule.dirOnly) {
      // 目录规则：匹配任一祖先目录，或自身是目录且匹配
      for (const dp of dirPrefixes) {
        if (rule.regex.test(dp)) {
          matched = true;
          break;
        }
      }
      if (!matched && isDir && rule.regex.test(norm)) matched = true;
    } else {
      matched = rule.regex.test(norm);
    }
    if (matched) ignored = !rule.negated;
  }
  return ignored;
}
