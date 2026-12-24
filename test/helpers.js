import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { fileURLToPath } from "node:url";

const OPENCODE_TEMP_ROOT = path.join(os.homedir(), "AppData", "Local", "Temp", "opencode");
fs.mkdirSync(OPENCODE_TEMP_ROOT, { recursive: true });

/**
 * 创建隔离测试目录：严格位于 Temp/opencode/everything-glob-test-* 之下，并在测试结束后自动清理。
 */
export function makeSandbox(t, label = "case") {
  const dir = fs.mkdtempSync(path.join(OPENCODE_TEMP_ROOT, `everything-glob-test-${Date.now()}-${label}-`));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // ignore cleanup race on Windows
    }
  });
  return dir;
}

/**
 * 启动 127.0.0.1 随机端口的 mock HTTP 服务，测试结束强制关闭所有连接（不留监听端口/keep-alive 句柄）。
 */
export function listenMockHttp(t, handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const url = `http://127.0.0.1:${addr.port}/`;
      t.after(
        () =>
          new Promise((done) => {
            try {
              server.closeAllConnections?.();
            } catch {
              // ignore
            }
            server.close(() => done());
          }),
      );
      resolve({ server, url, port: addr.port });
    });
    server.on("error", reject);
  });
}

export const BUILTIN_GLOB_DESCRIPTION =
  'Search file paths using a glob pattern (examples: "**/*.ts", "src/**/*.tsx").';
export const BUILTIN_GREP_DESCRIPTION =
  "Search file contents using ripgrep's regular expression syntax or literal text matching.";

/**
 * 模拟 OpenCode 2.6.6 的 State 重放式 tool 注册表 + Promise 桥 editor 接口。
 * 每次 transform / dispose 都在 fresh initial 状态上按注册顺序重放全部 transform。
 */
export function createMockPluginContext({ workspaceDir, options = {}, builtinGlobImpl, permissionImpl } = {}) {
  const transforms = [];
  const builtinCalls = [];

  const makeInitialMap = () => {
    const map = new Map();
    map.set("grep", {
      name: "grep",
      description: BUILTIN_GREP_DESCRIPTION,
      input: { marker: "grep-input" },
      output: { marker: "grep-output" },
      options: { codemode: false },
      execute: async () => ({ content: "grep-result" }),
    });
    map.set("glob", {
      name: "glob",
      description: BUILTIN_GLOB_DESCRIPTION,
      input: { marker: "glob-input-effect-schema" },
      output: { marker: "glob-output-effect-schema" },
      options: { codemode: false },
      execute: async (input, ctxInfo) => {
        builtinCalls.push({ input, ctxInfo });
        if (builtinGlobImpl) return builtinGlobImpl(input, ctxInfo);
        return {
          output: [{ path: "builtin.ts", type: "file" }],
          content: path.resolve(workspaceDir, "builtin.ts"),
          metadata: { count: 1, truncated: false },
        };
      },
    });
    return map;
  };

  let currentMap = makeInitialMap();
  const rebuild = () => {
    const map = makeInitialMap();
    for (const entry of transforms) entry.run(map);
    currentMap = map;
  };

  const ctx = {
    location: { directory: workspaceDir },
    options,
    permission: permissionImpl ? { assert: permissionImpl } : undefined,
    tool: {
      transform: async (cb) => {
        const entry = {
          active: true,
          run(map) {
            if (!entry.active) return;
            const editor = {
              list: () => Array.from(map.values()),
              get: (name) => map.get(name),
              update: (name, fn) => {
                const orig = map.get(name);
                if (!orig) return;
                const draft = { ...orig, options: { ...(orig.options || {}) } };
                fn(draft);
                draft.name = orig.name;
                map.set(name, draft);
              },
              add: (tool) => {
                map.set(tool.name, { ...tool });
              },
              remove: (name) => {
                map.delete(name);
              },
            };
            cb(editor);
          },
        };
        transforms.push(entry);
        rebuild();
        return {
          dispose: async () => {
            const idx = transforms.indexOf(entry);
            if (idx >= 0) transforms.splice(idx, 1);
            rebuild();
          },
        };
      },
      list: async () => Array.from(currentMap.values()),
    },
  };

  return {
    ctx,
    getGlob: () => currentMap.get("glob"),
    getGrep: () => currentMap.get("grep"),
    builtinCalls,
  };
}

export function writeFixtureFiles(root, relFiles) {
  for (const rel of relFiles) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, `content of ${rel}\n`, "utf8");
  }
}

export function toEverythingResults(items) {
  return items.map(({ fullPath, isDir }) => ({
    type: isDir ? "folder" : "file",
    name: path.basename(fullPath),
    path: path.dirname(fullPath),
  }));
}

export const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
