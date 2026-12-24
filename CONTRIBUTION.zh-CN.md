# 贡献指南

[English](./CONTRIBUTION.md) | **简体中文**

感谢你对 `opencode-everything-glob` 的兴趣。本项目是一个 OpenCode V2 薄插件：用 **Everything**（HTTP Server 或 `es.exe`）替代内置 `glob` 工具，**完全不触碰原生 `grep`**。欢迎提 Issue 和 PR。

## 提交 Issue

请尽量一次性提供以下信息，缺少关键信息的 Issue 可能无法复现：

| 项 | 说明 |
|---|---|
| 现象 | 期望行为 vs 实际行为，完整错误信息/日志片段 |
| OpenCode 版本 | 例如 `serve.mjs --version` 的输出（如 `2.6.6`），以及 OpenChamber / OpenCode 桌面端版本 |
| Everything 版本与安装形态 | Everything 1.4 / 1.5a、是否以 `-svc` 服务运行、是否安装了 HTTP Server 插件、`es.exe` 是否在 PATH |
| backend 配置 | `backend`（`auto` / `http` / `es`）、`httpUrl` 或 `esPath`、`fallback`、`maxResults`、`timeoutMs` 等（见 `src/config.js` 的 `DEFAULTS`） |
| 复现步骤 | 最小化的操作步骤、触发的 pattern、工作目录结构（脱敏后） |

**安全提醒：请勿在 Issue / PR / 日志中粘贴 token、password、API key 等敏感信息。** 如需贴日志，请先脱敏（插件自身的隔离测试日志会对密码做 `[REDACTED]` 处理，请效仿）。

## 本地准备

1. Fork 并 clone 本仓库。
2. Node.js **>= 22.18.0**（见 `package.json` 的 `engines.node`）。
3. **无运行时第三方依赖**：以 `package.json` 为准——本项目不声明 `dependencies`，全部使用 Node `node:` 内置模块，无需 `npm install` 即可运行（也不建议引入运行时依赖，见下文「代码风格」）。
4. 运行测试：

   ```powershell
   npm test              # node --test test/*.test.js（单元/集成测试，见 test/ 目录）
   npm run test:isolated # node scripts/test-isolated-server.mjs
   ```

   注意 `test:isolated` 并非纯离线测试：`scripts/test-isolated-server.mjs` 硬编码了本机 OpenChamber 内置 OpenCode Server 的路径（`serve.mjs` / `OpenCode.exe`），且需要 Windows 环境。在其他机器上运行前请先阅读该脚本确认路径，或仅以 `npm test` 为准。隔离测试使用 mock Everything（HTTP 与 `es` 均为本地模拟），但会真实启动隔离的 OpenCode Server 实例并验证插件注册、grep 未被触碰、工作区外路径被拒等。

## 仓库结构与 `src/` 模块职责

根目录 `index.js` 为 OpenCode V2 默认导出（`{ id, setup }`，并 re-export 若干 API）。`src/` 下按职责拆分：

| 文件 | 职责 |
|---|---|
| `src/index.js` | 插件入口 `setup()`：合并配置、通过 `ctx.tool.transform` 的 `editor.update("glob", ...)` 原地替换 `execute`，捕获内置 glob 作为 `builtin` fallback 引用，注册自测 RPC，返回清理函数；`createPlugin()` 工厂 |
| `src/config.js` | 配置归一化：优先级 options > 环境变量（`OPENCODE_EVERYTHING_GLOB_*`）> 默认值（`DEFAULTS`）；非法值回退默认并记入 `warnings`，不抛错 |
| `src/glob.js` | 零依赖 glob 匹配器：`*`、`**`、`?`、`{a,b}`（含嵌套）、`[abc]` / `[!abc]`；默认 `dot: false`；限制展开数与模式长度，避免 ReDoS |
| `src/query.js` | 构造 Everything 搜索表达式（粗筛超集，字符实体转义）与后端抓取数量计算；精确匹配由本地 glob 正则二次过滤 |
| `src/backends/http.js` | Everything HTTP Server 后端：构造搜索 URL（`search`/`count`/`json`/`path_column=1` 等）并发起请求；拒绝带凭据的 URL |
| `src/backends/es.js` | `es.exe` 后端：严格数组传参、不经 shell；强制 UTF-8 输出、`-txt` 全文路径列等，避免 es.ini 污染 |
| `src/executor.js` | glob 执行核心：输入校验、`ctx.permission.assert` 权限断言、后端选择与回退（`builtin` / `fast-walk` / `error`）、`AsyncLocalStorage` 防重入、超时与缓存 |
| `src/filter.js` | 候选路径统一过滤：工作区与指定 `path` 双重范围约束、realpath 防符号链接/junction 逃逸、排除目录、gitignore、磁盘存在性校验、输出格式化 |
| `src/ignore.js` | `.gitignore` 基础规则解析（非完整 gitignore 语义，见文件头注释） |
| `src/walk.js` | 本地回退遍历（`fallback: "fast-walk"`）：目录遍历 + 排除目录判定 |
| `src/util.js` | 路径工具：`isPathInsideOrEqual`、安全 `realpath`、deadline 创建、错误摘要 |
| `src/selftest.js` | 服务端自检：从真实工具注册表取出已注册的 glob 并直接调用（不经模型推理） |

测试位于 `test/`（如 `glob.test.js`、`http-backend.test.js`、`es-backend.test.js`、`query-config.test.js`、`walk-ignore.test.js`、`plugin.test.js`）。

## 代码风格

- **纯 ESM**（`package.json` 中 `"type": "module"`），只使用 Node 内置 `node:*` 模块。
- **不引入运行时第三方依赖**；以 `package.json`（无 `dependencies` 字段）为准。如认为确有必要新增依赖，请在 PR 中单独说明理由，默认会被拒绝。
- 注释语言与现有代码一致：注释使用中文，标识符使用英文；JSDoc 风格参考现有文件。
- 保持与内置工具行为对齐的语义（输入/输出 schema、输出文本格式），不要顺手改动无关行为。

## 不可逾越的底线

以下约束是本插件存在的意义，PR 违反任一条都不会被合并：

1. **只覆盖 `glob`，不动 `grep`**：不注册、不覆盖、不包装 `grep`。
2. **保留原生权限校验**：每次调用先执行与原生一致的 `ctx.permission.assert(...)`；**权限拒绝、工作区外 `path` 拒绝等绝不触发回退**，任何回退路径都不得绕过权限。
3. **工作区路径限制 + 符号链接逃逸防护**：默认仅允许搜索工作区内；候选路径须同时位于解析后的 `path` 目录与工作区内，并经 `realpath` 二次校验。仅当显式开启 `allowExternalPaths` 时才放开外部路径。
4. **超时与 fallback 兜底必须保留**：`timeoutMs` 超时与 `fallback`（`builtin` / `fast-walk` / `error`）机制不得被移除或削弱；`fallback: "builtin"` 只能通过替换前捕获的原内置 execute 引用委托，不得通过工具名递归调用。
5. Everything 返回的候选只作**超集**，必须经过本地精确 glob 过滤后才返回。

## PR 流程

1. Fork 本仓库，从 `main`（或默认分支）创建特性分支，例如 `fix/xxx`、`feat/xxx`。
2. 修改后确保 `npm test` 通过；涉及注册逻辑、后端交互或过滤逻辑时，如环境允许，再运行 `npm run test:isolated` 并附上结果摘要。
3. PR 描述中请说明：
   - 改动内容与动机；
   - 验证方式（跑了哪些测试、结果如何；未运行的隔离测试请注明原因）；
   - 是否触及上述「不可逾越的底线」（应为否）。
4. **文档同步**：改动用户可见行为、配置项或目录结构时，按适用同步更新 `README.md`；若改动涉及 Agent 快捷安装 prompt 或默认配置，同步更新 `AGENT-SETUP.md`。中英文 README / CONTRIBUTION 涉及相同内容时，同步更新对应语言版本。纯内部重构不强制改文档，但请在 PR 中说明。
5. 一个 PR 只做一件事；不夹带无关格式化或重命名。
6. PR 描述与提交信息中同样**不要包含** token、password 等敏感信息。

## 行为准则

保持友善、就事论事。安全相关的强化（如逃逸防护、权限校验）永远优先于功能便利性。
