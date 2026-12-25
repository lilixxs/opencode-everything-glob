# AGENT-SETUP：让另一个 Agent 帮你安装 opencode-everything-glob

本文档提供给把第 2 部分提示词交给另一个 Agent（如 OpenCode 会话）在 Windows 本机执行的使用者。替换 `glob` 工具实现（增强描述）并新增独立的 `everything_search` 工具（固定 Rust `ipc`，不走 `glob` 回退），不触碰 `grep`；零 npm 运行时依赖（见 `package.json`：`os: ["win32"]`、`engines.node: ">=22.18.0"`）。

---

## 第 1 部分：路线、规则与配置入口

### 后端路线（默认推荐 `ipc`）

| 后端 | 定位 | 构建 Rust | 需 Everything | 关键说明 |
|---|---|---|---|---|
| `ipc` | **默认推荐** | 是 | 主程序（非仅 `-svc`） | 经 `WM_COPYDATA` 直连 Everything 索引，无需 `es.exe` 或 HTTP Server；窗口类 `EVERYTHING_TASKBAR_NOTIFICATION`（命名实例 `_(<esInstance>)`）；受索引延迟影响；不返回 `metadata.skipped` |
| `native` | 可选（实时遍历） | 是 | 否 | 同一 Rust 二进制本地遍历，无索引延迟；不跟随符号链接/联接点；返回 `metadata.skipped`；不进入 `auto` 缓存 |
| `es` | 可选（免构建） | 否 | 主程序 | 需用户自行放置 `es.exe`；退出码 `7`/`8` 为 IPC 不可用，`9` 视为空结果 |
| `http` | 可选（免构建） | 否 | 是 | 需用户自行启用仅绑定 `127.0.0.1` 的无认证 HTTP Server；响应体上限 32 MiB；不支持凭据（401/403） |
| `auto` | 源码默认 | 视情况 | 视情况 | 仅在 `esPath`、`esInstance`、`httpUrl`、`esArgsPrefix` 全为默认且 Rust 二进制存在时按 `ipc → http → es` 尝试；否则跳过 `ipc` 只试 `http → es`。**不会**尝试 `native` |

> **实测行为（为何推荐显式 `"backend": "ipc"`）**：`src/config.js` 会用 `new URL(...).toString()` 归一化 `httpUrl`，显式填写默认 `"http://127.0.0.1:8080"` 会补尾斜杠变成 `"http://127.0.0.1:8080/"`，而 `src/executor.js` 按 `!== "http://127.0.0.1:8080"` 判断已配置，因此 `auto` 会跳过 `ipc`。显式设置 `"backend": "ipc"` 可避免误偏离。

### 6 步概览（与第 2 部分提示词一一对应）

1. **只读体检**：检查 Windows、Node.js（`>= 22.18.0`）、Rust/Cargo（`native/Cargo.toml`：`rust-version = "1.85"`）与链接器、Everything 主程序/服务状态、可选 `es.exe`/HTTP，以及用户级 `opencode.json`（脱敏）。
2. **克隆/复用与按需构建**：克隆或安全复用仓库；`ipc`/`native` 分支运行 `npm run build:native` 生成固定产物 `native\target\release\everything-glob.exe`。
3. **以源码为准核对配置**：对照 `src/config.js`（`DEFAULTS`、`ENV_MAP`、`normalizeOptions`）与 `src/executor.js` 核对最终 `options`。
4. **备份并幂等更新 `opencode.json`**：先生成 `opencode.json.bak-YYYYMMDD-HHMMSS`，仅新增或原地更新匹配条目，写后 `JSON.parse` 校验。
5. **校验实际后端（防回退误判）**：用 `limit > 0` 调用 `glob`，核对 `metadata.backend`、`metadata.fallback`（及 `metadata.fallbackReason`）、`metadata.count`、`metadata.elapsedMs`、`metadata.stats` 与 stderr 日志；无法获取时标“待确认”。
6. **汇报与回滚说明**：汇报体检结果、备份路径、脱敏配置差异、实际后端校验结论及回滚/卸载方法。

### 配置说明与安全底线

- **完整选项与环境变量**：参见 [README.zh-CN.md](./README.zh-CN.md)（中文基础选项）；`ipc` / `native` 新增行为及全部默认值一律以 [src/config.js](./src/config.js) 与 [README.md](./README.md) 为准。
- **独立工具 `everything_search`**：固定直连 Rust `ipc`（需构建二进制并运行 Everything 主程序，忽略 `options.backend`，不走 `glob` fallback）。支持字面量子串 `query`、`extensions`（字符串数组）、`type`（`file`/`directory`/`all`）、`minSize`/`maxSize`（字节）、`modifiedAfter`/`modifiedBefore`（ISO 日期 UTC 或带时区 ISO 时间）、`sortBy`（`name`/`path`/`size`/`modified`）、`sortOrder`（`asc`/`desc`）、`includeMetadata`（`true` 时每行输出 JSON `{path,type,size,modified}`）、`hidden`、`path`、`limit`（严格整数 `0..maxResults`）。跨页全局排序建议传入较窄目录 `path`。
- **关键要点**：
  - `OPENCODE_EVERYTHING_GLOB_DEBUG` 仅在值为 `"1"` 时生效；`esArgsPrefix` 与 `selfTest` 仅供测试，正常使用勿配置。
  - `excludeDirs` 作用于 `ipc`、`native`、`es`、`http`、`fast-walk`（含 `everything_search`），**不作用于 `builtin` 回退**。
  - 两个工具的 `metadata.stats`（`calls`、`failures`、`fallbacks`、`hits`、`elapsedMs`、`backends`）按工作区和工具在内存独立累计，重载重置，不记录关键词或路径。
  - `npm run bench:ipc`（见 `scripts/bench-ipc.mjs`）会同时调用 `ipc` 和 `es.exe`，无 `es.exe` 时不可用作纯 `ipc` 校验。
- **权限、备份与回滚**：
  - 权限与越界校验在回退 `try/catch` 之外执行，拒绝或越界直接抛错，绝不回退绕过。两工具访问外部路径均需 `allowExternalPaths: true`、`sessionID` 及宿主 `glob` + `external_directory`（按真实目录 `searchReal`）权限；`everything_search` 即使在工作区内也始终需要 `sessionID` 和宿主权限断言，并额外断言 `everything_search` 权限。
  - 绝不读取、打印或外泄凭据；不改 Everything 防火墙/认证/系统服务/注册表；不代开 HTTP Server 或擅自安装软件。
  - 配置写坏用 `opencode.json.bak-YYYYMMDD-HHMMSS` 恢复；卸载仅需从 `plugins` 数组删除本插件条目并重载/重启 OpenCode。

---

## 第 2 部分：可直接复制的 Agent 安装提示词

```text
你是在 Windows 上为我安装并验证 opencode-everything-glob（替换 glob 并新增独立的 everything_search，不触碰 grep）的 Agent。任何一步被拒绝、缺少前提或失败，立即停止并汇报，不要绕过。

仓库地址（package.json）：https://github.com/lilixxs/opencode-everything-glob.git

硬性规则：
1. 绝不读取、打印或外泄 apiKey、token、password 等凭据；读取 opencode.json 时脱敏。
2. 只允许修改用户级 opencode.json 的 plugins 数组中匹配本插件的条目（幂等新增或原地更新），其余配置原样保留。
3. 改写 opencode.json 前必须先备份为 opencode.json.bak-YYYYMMDD-HHMMSS，并在汇报中给出备份路径。
4. 不绕过权限拒绝；不改 Everything 防火墙/认证/系统服务/计划任务/注册表；不代开 HTTP Server 或未经我同意安装软件、重启进程。
5. 遇 JSONC（含注释/尾逗号）导致 JSON.parse 失败时，停止并汇报让我处理，不强行删注释重写。
6. 禁止仅凭“返回了文件列表”判定成功，必须核对 metadata.backend；缺少该字段则实际后端必须标为“待确认”，stderr 仅为可选辅助证据。

路线选择：
- 默认推荐：执行 npm run build:native 后显式配置 "backend": "ipc"，直连运行中的 Everything 主程序。
- 可选分支（仅在我指定或默认前提缺失且经我确认后采用）："native"（同一 Rust 二进制本地遍历，无 Everything）、"es"（免构建，需已有 es.exe 且 Everything 主程序运行）、"http"（免构建，需我已启用仅绑定 127.0.0.1 的无认证 HTTP Server）。
- 勿用 "auto"：显式填默认 httpUrl（会补尾斜杠为 "http://127.0.0.1:8080/"）或非默认 esPath/esInstance/esArgsPrefix 时，auto 会跳过 ipc 只试 http → es，且永不尝试 native。

第 1 步（只读体检）：
- 检查 Windows（win32）、Node.js（>= 22.18.0）。
- 检查 Rust/Cargo（>= 1.85，见 native/Cargo.toml）与 Windows 链接器（MSVC 或 GNU）；cargo 不在 PATH 时检查 %CARGO_HOME%\bin\cargo.exe 与 %USERPROFILE%\.cargo\bin\cargo.exe。
- 只读检查 Everything 进程与服务，区分主程序运行与仅 -svc 服务（ipc 与 es 均需主程序窗口 EVERYTHING_TASKBAR_NOTIFICATION，命名实例为 EVERYTHING_TASKBAR_NOTIFICATION_(<实例名>)）。
- 按需只读检查 es.exe（where.exe es 及常见目录）或我指定的 httpUrl。
- 定位用户级配置（通常为 %USERPROFILE%\.config\opencode\opencode.json），检查能否 JSON.parse，并脱敏列出 plugins 中已有相关条目。

第 2 步（克隆/复用与按需构建）：
- 目录默认建议 %USERPROFILE%\tools\opencode-everything-glob（若我指定其他目录按我的来）。
- 已存在且为该仓库时先 git status：无改动可 git pull 复用；有本地改动绝不 reset/覆盖，停止询问我。
- 不存在则 git clone https://github.com/lilixxs/opencode-everything-glob.git <目标目录>。
- 若走 "ipc" 或 "native"：工具链齐全则在仓库目录执行 npm run build:native（scripts/cargo.mjs 调用 cargo build --release --locked --target-dir target），确认生成 <目标目录>\native\target\release\everything-glob.exe（路径固定相对插件目录，不可配置）；缺少工具链则停下来询问我是否安装 Rust 或改走 es/http。

第 3 步（核对配置，以源码为准）：
- 读取 src/config.js（DEFAULTS、ENV_MAP、normalizeOptions）与 src/executor.js，核对键名、类型、范围与默认值（勿写 selfTest/esArgsPrefix；ipc 配置勿无故添加 httpUrl/esPath）。
- 默认推荐 "ipc" 插件条目（合法 JSON，写入时替换为实际目录绝对路径；多实例才填 esInstance）：
  {
    "package": "C:\\tools\\opencode-everything-glob",
    "options": {
      "backend": "ipc",
      "esInstance": "",
      "fallback": "builtin",
      "maxResults": 100,
      "timeoutMs": 5000,
      "excludeDirs": ["node_modules", ".git", "dist", "build"],
      "respectGitignore": false,
      "allowExternalPaths": false
    }
  }
- 若改选其他分支，仅替换 options 为对应合法 JSON：
  - native：{"backend": "native", "fallback": "builtin", "maxResults": 100, "timeoutMs": 5000, "maxDepth": 64, "excludeDirs": ["node_modules", ".git", "dist", "build"], "respectGitignore": false, "allowExternalPaths": false}
  - es：{"backend": "es", "esPath": "C:\\tools\\es\\es.exe", "esInstance": "", "fallback": "builtin", "maxResults": 100, "timeoutMs": 5000, "excludeDirs": ["node_modules", ".git", "dist", "build"], "respectGitignore": false, "allowExternalPaths": false}
  - http：{"backend": "http", "httpUrl": "http://127.0.0.1:8080", "fallback": "builtin", "maxResults": 100, "timeoutMs": 5000, "excludeDirs": ["node_modules", ".git", "dist", "build"], "respectGitignore": false, "allowExternalPaths": false}

第 4 步（备份并幂等更新 opencode.json）：
- 若 opencode.json 不存在，停止询问我路径。
- 先复制备份 opencode.json.bak-YYYYMMDD-HHMMSS 并确认存在且非空，再执行 JSON.parse。
- 幂等更新 plugins：对路径做大小写、分隔符与尾斜杠归一化，同时识别对象条目（item.package）与字符串条目（包目录或其 index.js）。已匹配 1 条则原地更新；发现多条重复则停下询问我；未匹配则追加（无 plugins 字段则仅新增该字段）。
- 写后立即 JSON.parse 校验；失败则立即从备份恢复并停止汇报。
- 提示我重载/重启 OpenCode 生效；未经同意勿自行重启。

第 5 步（校验实际后端，防回退误判）：
- 重载后调用一次 glob（如 pattern "**/*.md"、path 为仓库目录、limit 大于 0，如 20；limit: 0 会返回 backend: "none"）。
- 逐项核对：
  1. metadata.backend 严格等于期望值（默认 "ipc"；可选分支 "native"/"es"/"http"）。若为 "builtin" 或 "fast-walk"，说明发生回退，判定验收未通过。
  2. metadata.fallback 为 false 且 metadata.fallbackReason 不存在；若存在，脱敏摘录并判未通过。同时记录 metadata.count、metadata.elapsedMs 与 metadata.stats（仅数值计数，无路径/关键词）。
  3. （可选辅助证据）若可读 stderr，确认出现 "[opencode-everything-glob] active: glob + everything_search (grep untouched); backend=..." 且无 "backend failed; using fallback="。
  4. 核对 excludeDirs（若仓库内无 node_modules/dist/build 等，如实说明“未覆盖到”；注意 builtin 回退不应用 excludeDirs）。
  5. 若缺少 metadata.backend 字段，必须汇报“实际后端待确认”（stderr 仅作可选辅助证据）；经我同意可临时将 options.fallback 改为 "error"（可配 "debug": true）重载复测以暴露故障，测完按我决定恢复 "builtin" 或保留 "error"。
- （可选）ipc 路线可额外调用一次 everything_search（传窄目录 path、limit > 0，如 10），核对 metadata.backend 为 "ipc"（注意它固定走 Rust ipc，不走 glob fallback，且始终需要 sessionID 与 everything_search/glob 权限）。
- 可选负向核对：allowExternalPaths 为 false 时，path: ".." 应直接报错而非回退绕过。
- 注意：不要把 npm run bench:ipc 当作纯 ipc 验证（它会同时调用 es.exe）。

第 6 步（汇报与回滚）：
- 汇报：体检结果、仓库目录与构建产物路径、备份路径、幂等判定（新增/更新）、脱敏后的最终条目、JSON.parse 校验结果、测试 glob 的 metadata.backend / fallback / fallbackReason / count / elapsedMs / stats / skipped（仅 native）/ excludeDirs 覆盖与 stderr 状态、可选 everything_search 校验结果、待确认项。
- 回滚与卸载：配置异常用 opencode.json.bak-YYYYMMDD-HHMMSS 恢复；卸载仅需从 plugins 删除本插件条目并重载/重启 OpenCode，无 Everything 侧残留。
```

---

## 附：高频排错

| 现象 | 处理 |
|---|---|
| `metadata.backend` 为 `builtin`/`fast-walk`、`fallback: true` 或带 `fallbackReason` | 已回退，未命中目标后端；查 `fallbackReason`/stderr 或临时设 `"fallback": "error"` 复现 |
| `Everything IPC instance unavailable` | 确认 Everything 主程序（非仅 `-svc`）运行，且 `esInstance` 与实例名一致 |
| 找不到 `everything-glob.exe` / `ENOENT` | 执行 `npm run build:native`；产物路径固定在 `native\target\release\everything-glob.exe` |
| `everything_search` 报 `Search requires a sessionID and host permission checks` 或失败不回退 | 该工具始终需要 `sessionID` 与宿主权限断言（`everything_search`、`glob`，外部目录另需 `allowExternalPaths: true` 与真实目录 `external_directory`）；且固定走 Rust `ipc`，不走 `glob` fallback |
| 大范围查最大文件慢或报 `Everything search timed out` | 同时指定 `type: "file"`、`sortBy: "size"` 和 `sortOrder: "desc"` 才能启用大小分段优化。若仍超时，缩小 `path` 或增加 `extensions`、`query`、`minSize` 筛选条件。所有分段共用 `timeoutMs`（默认 5000 毫秒，可设 50–120000 毫秒）。超时不会触发 `glob` 回退。 |
| `auto` 跳过 `ipc` | `httpUrl`（含显式填默认补尾斜杠后）/`esPath`/`esInstance`/`esArgsPrefix` 任一非默认或缺少二进制均会跳过；改为显式 `"backend": "ipc"` |
| `metadata.backend` 为 `none` | `limit` 传了 `0`，改为 `> 0` 重测 |
| `es.exe` 退出码 `7`/`8` | Everything 主程序或 IPC 不可用（`9` 为无结果，视为空） |
| HTTP `401`/`403` | 插件不支持凭据；勿削弱认证，改用 `ipc`/`es`/`native` |
| 搜不到刚新建文件 | `ipc`/`es`/`http` 有索引延迟；需实时结果用 `"backend": "native"` |
| 配置写坏 / 想卸载 | 用 `opencode.json.bak-YYYYMMDD-HHMMSS` 恢复；或从 `plugins` 删除本插件条目并重载 |
