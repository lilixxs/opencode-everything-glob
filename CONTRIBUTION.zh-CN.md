# 贡献指南

[English](./CONTRIBUTION.md) | **简体中文**

仅支持 Windows 的 OpenCode V2 插件（`package.json` 声明 `"os": ["win32"]`）：用 Everything（`ipc` / `http` / `es`）或本地 Rust 遍历（`native`）替代内置 `glob`（并增强描述），并新增独立的 `everything_search` 工具（固定 Rust `ipc`，不走 `glob` fallback），不触碰原生 `grep`。

## 提交 Issue

| 项 | 说明 |
|---|---|
| 现象 | 期望 vs 实际行为，脱敏后的完整错误/日志片段 |
| 运行环境 | Windows 版本、Node.js 版本、OpenCode/OpenChamber 版本（`serve.mjs --version`） |
| Rust 与二进制 | Rust/Cargo 版本、MSVC/GNU 工具链、`native/target/release/everything-glob.exe` 是否存在 |
| Everything | 版本（1.4/1.5）、GUI 还是纯 `-svc`、实例名、HTTP 插件 / `es.exe` 状态 |
| 配置与复现 | 相关 `options`（见 `src/config.js`）、最小 pattern、脱敏目录结构 |

请勿在 Issue、PR 或日志中粘贴 token、password、API key 或个人路径。

## 本地准备与构建

- **环境要求**：Windows、Node.js **>= 22.18.0**、零 npm 运行时/开发依赖（仅用 `node:` 内置模块，无需 `npm install`）。
- **Rust 工具链**（可选，构建/测试 `native` 与 `ipc` 需要）：Rust stable **>= 1.85**（edition 2021，`native/Cargo.toml`）、Cargo 与 Windows 链接器（MSVC 或 GNU）。依赖：`serde`、`serde_json` 与仅 Windows 的 `windows-sys`。
- **构建**：`npm run build:native` 调用 `node scripts/cargo.mjs build`，在 `native/` 下执行 `cargo build --release --locked --target-dir target`（若 `cargo` 报 `ENOENT`，回退尝试 `<CARGO_HOME>/bin/cargo.exe` 或 `~/.cargo/bin/cargo.exe`）。
  - 产物为 `native/target/release/everything-glob.exe`（`native` 与 `ipc` 共用），已加入 `.gitignore`。
  - 修改 `native/Cargo.toml` 依赖时需同步更新 `native/Cargo.lock`（构建使用 `--locked`）。
  - `src/backends/native.js` 固定使用该默认路径，不开放二进制路径配置。

## 格式与静态检查

仓库在 `package.json`、`.github/workflows/native.yml` 中未配置 JS/Rust lint 或格式化步骤，也无 `rustfmt.toml` / `clippy.toml`。改动 Rust 代码时，如已安装对应组件可手动执行：

```powershell
cargo fmt --manifest-path native/Cargo.toml -- --check
cargo clippy --manifest-path native/Cargo.toml --locked --all-targets
```

## 关键模块

| 路径 | 职责 |
|---|---|
| `index.js`, `src/index.js` | OpenCode V2 入口（`{ id, setup }`）；经 `editor.update("glob", ...)` 原地替换并设置 `DEFAULT_GLOB_DESCRIPTION`（保留 `input`/`output` schema，退回 `editor.add`），经 `editor.add` 注册 `everything_search`，为两工具分别挂接 `createMeter()`，捕获原 `execute`，返回清理函数 |
| `src/config.js` | `DEFAULTS` 与 `normalizeOptions()`（`options` > `OPENCODE_EVERYTHING_GLOB_*` > 默认值）；非法值回退并记录警告 |
| `src/executor.js` | `DEFAULT_GLOB_DESCRIPTION`、参数与边界校验、`authorize()`（`ctx.permission.assert`：`glob`，独立搜索加 `everything_search`，外部目录按 `searchReal` 断言 `external_directory`）、后端选择（`auto` / `ipc` / `http` / `es` / `native`）、`ipc` 分页、`search()`（固定 Rust `ipc`，不走 `glob` fallback）及带 `AsyncLocalStorage` 防重入的 `fallback` |
| `src/search-options.js`, `src/metrics.js` | `searchSchema`、`sizeBands()` 与 `createSelection()`（严格参数校验、本地精筛、有界最大堆跨页 top-K 排序、`canStopAt()` 早停与 JSON 行输出）；`createMeter()`（按工作区与工具在内存累计统计，不记录关键词/路径） |
| `src/filter.js`, `src/ignore.js`, `src/walk.js` | 双重范围与 `realpath` 防逃逸过滤（支持 `everything_search` 的 `selection` 钩子）、输出格式化、根目录基础 `.gitignore` 与 `fast-walk` BFS 回退 |
| `src/glob.js`, `src/query.js`, `src/util.js`, `src/selftest.js` | glob 编译、Everything 查询构造（`ipc` 可收窄固定前缀）、路径/超时工具及可选自测 RPC |
| `src/backends/{http,es,native}.js`, `src/native-queue.js` | HTTP、`es.exe` 与 Rust 行协议后端；`native`/`ipc` 共享跨工作区并发闸门 |
| `native/src/{main,windows,matcher,ipc}.rs` | stdin/stdout NDJSON 辅助程序，分发本地 Win32 遍历（`windows.rs`、`matcher.rs`）与 Everything `WM_COPYDATA` IPC（`ipc.rs`） |
| `scripts/` | `cargo.mjs`（Cargo 包装）、`bench-native.mjs`、`bench-ipc.mjs`、`test-isolated-server.mjs` |
| `test/` | 离线/模拟 JS 测试、`native-bridge.test.js`（mock 预加载）与 `native.test.js`（含无条件与二进制门控用例） |

`src/executor.js` 中 `auto` 按**归一化后的值**判断（`esPath !== "es.exe"`、`esArgsPrefix.length > 0`、`esInstance`、`httpUrl !== "http://127.0.0.1:8080"`）：显式传入 `esPath: "es.exe"` **不会**禁用 `ipc`，而显式传入默认 `httpUrl: "http://127.0.0.1:8080"` 会被补上末尾 `/` 导致跳过 `ipc`。

## 测试与基准

| 命令 | 需二进制 | 需 Everything | 范围与条件 |
|---|---|---|---|
| `npm test` | 否 | 否 | 执行 `test/*.test.js`（含 `search-bands.test.js`、`search-options.test.js`、`search-tool.test.js`）。`test/native-bridge.test.js` 通过 `NODE_OPTIONS` mock 离线运行；`test/native.test.js` 有 3 个无条件用例，缺少二进制时 **跳过 8 个**（均无需真实 Everything） |
| `npm run test:native` | 是（先构建） | 否 | 先构建 release 二进制，再运行 `cargo test --locked`（`main.rs`、`matcher.rs`、`ipc.rs`）和 `test/native*.test.js`（不跑其他 JS 测试） |
| `npm run test:isolated` | 可选 | 否（`--live-ipc`：是） | 默认跑 4 个模拟/回退场景；有二进制加 `rust-native`，传 `--live-ipc` 才加 `rust-ipc`（需默认 Everything GUI 运行并索引临时工作区；启用 `checkSearch` 校验 `everything_search` 及外部路径拒绝/允许）。脚本硬编码本机 OpenChamber OpenCode Server 路径，他机运行前需自行检查调整；日志密码脱敏为 `[REDACTED]` |
| `npm run bench:native [dirs]` | 是（不构建） | 否 | 在临时目录（`dirs * 100` 空文件，默认 `dirs=100`）对比 Rust `native` 与 JS `searchFastWalk`，校验结果集一致后清理 |
| `npm run bench:ipc [esPath]` | 是（不构建） | 是（默认 GUI） | 对已有 `native/src`（`*.rs`）对比 Rust `ipc` 与 `es.exe`（避免新建文件索引延迟），与 `fs.readdirSync` 核对结果 |

运行任一基准脚本前需先执行 `npm run build:native`。

`everything_search` 补充覆盖范围（以下 JS 测试均离线运行，无需 Rust 二进制或真实 Everything）：

- `test/search-bands.test.js`（2 个用例）：`sizeBands()` 边界区间无重叠无缺口；超大目录查最大 50 个文件时不扫描小文件并保留路径升序并列次序与 `metadata.truncated`；`canStopAt()` 在恰好满额或堆顶低于分段下界（索引过期）时保持 `false`，在 `overflowed` 且覆盖下界后返回 `true`。
- `test/search-options.test.js`（17 个用例）：`createSelection()` 严格参数校验（未知字段、非法边界/日期/缺时区、`limit` 不钳制）、粗筛 `pattern` 构造且不注入不安全关键词、basename 字面量 `query`、`extensions`、`type`、`minSize`/`maxSize` 与 ISO `modifiedAfter`/`modifiedBefore` 闭区间、`caseSensitive`、`sortBy` × `sortOrder` 及路径升序决胜、全局 top-K 与去重、`includeMetadata` JSON 行（截断仅标 `metadata.truncated`）、`maxOutputBytes` 超限抛错、空结果、复用传入 `fs.Stats` 与组合过滤。
- `test/search-tool.test.js`（4 个用例）：亚毫秒 `mtimeMs` 取整对齐、默认越界/Windows UNC/缺权限拒绝与卸载恢复注册表、junction `realpath` 授权顺序（`everything_search` → `glob` → `external_directory`）且任一拒绝不回退、统计不泄漏关键词或路径，以及两工具独立的 `metadata.stats`（`everything_search` 无 `output` 字段）。
- `--live-ipc`（`scripts/test-isolated-server.mjs` 的 `rust-ipc` 场景与 `src/selftest.js`）：启动自测核对 `globDescriptionUpdated` 与 `searchPresent`；RPC `selftest` 以 `checkSearch: true` 与 `allowExternalPaths: true`（`backend: "auto"`、`fallback: "error"`）运行，验证工作区内 `everything_search`（`count: 2`、`backend: "ipc"`、`stats.hits: 2`、`name` 降序 `beta.ts` 在 `alpha.ts` 前），确认首会话（`external_directory: "deny"`）报 `external_directory` 错误且无 `externalCount`，再新建第二会话（`external_directory: "allow"`）验证 `authorizedCount === 1`。注：`callSelfTest` 仅在 `rpc.unavailable` 时重试（最多 5 次、间隔 200 ms）。

## CI 范围

`.github/workflows/native.yml`（`Native search`）在 `push` 和 `pull_request` 上使用 `windows-latest`、Node `22.x`、`rustup default stable`，依次执行 `npm run test:native`（会先构建二进制，门控用例随之执行）与 `npm test`。

CI **不覆盖** `test:isolated`（含 `--live-ipc`）、真实 Everything 集成测试、基准测试、格式与静态检查、非 Windows 平台及预编译产物发布。

## 代码风格与安全约束

- 纯 ESM（仅 `node:*`，无 npm 依赖）；Rust 依赖保持精简，`native/src/matcher.rs` 保持纯 `std`。
- 注释用中文、标识符用英文，行为与内置 `glob` schema 及输出格式保持一致。
- **只覆盖 `glob` 并新增 `everything_search`，不动 `grep`**：不注册、不覆盖、不包装 `grep`。
- **权限与边界**：进入后端前先执行 `ctx.permission.assert`（工作区外按真实目录 `searchReal` 额外断言 `external_directory`）；两工具访问外部路径均需 `allowExternalPaths: true`、`sessionID` 及宿主权限断言。`everything_search` 即使在工作区内也始终要求 `sessionID` 与宿主权限断言，并额外断言 `everything_search` 权限；固定走 Rust `ipc`，不走 `glob` fallback。权限拒绝、越界与取消绝不触发回退。保留 `src/filter.js` 双重范围与 `realpath` 校验及 `native/src/windows.rs` 跳过重解析点行为。
- **统计隐私**：`src/metrics.js` 仅按工作区和工具在内存累计数值统计，不得记录关键词、路径、错误或结果内容。
- **超时、回退与过滤**：保留 `timeoutMs` 与 `fallback`（`builtin` 仅委托替换前捕获的原 `execute` 并带 `AsyncLocalStorage` 防重入）。Everything 结果仅作超集，须经 `src/filter.js` 精确匹配；`native` 结果仍须复核范围、类型与 `realpath`。

## PR 流程

1. 从 `main` 建分支，保持单个 PR 职责单一，不夹带无关改动。
2. 按改动范围执行验证（`npm test`；涉及 Rust/桥接时加 `npm run test:native`；环境允许时加隔离测试/基准）。
3. 说明实际执行的命令、结果及跳过/未跑项与原因，勿声称未验证结果。
4. 行为、结构、脚本或 CI 范围变动时同步更新对应双语文档（`README*.md`、`CONTRIBUTION*.md`、`AGENT-SETUP.md`）。
5. PR、提交信息与日志中勿包含 token、password 或个人路径。
