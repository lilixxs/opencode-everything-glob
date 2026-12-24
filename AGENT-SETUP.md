# AGENT-SETUP：让另一个 Agent 帮你安装 opencode-everything-glob

本文档给「把本文档里的 prompt 交给另一个 Agent（如 OpenCode 会话）执行」的人看。读完第 1 部分即可判断要不要用；第 2 部分是可直接复制的 prompt。

---

## 第 1 部分：使用说明与原理（1 分钟看懂）

### 这是什么

`opencode-everything-glob` 是一个 OpenCode 插件：用 Everything 的索引结果替代内置 `glob` 工具（`grep` 完全不动）。本仓库即插件本体。本文档的 prompt 会让另一个 Agent 在你的机器上：确认 Everything 状态 → 备份并修改你的 `opencode.json` → 验证插件生效。

### 前提条件

- Windows 系统，Everything（1.4 或 1.5a）已安装，且索引已建立、正在运行。
- **HTTP Server 必须由你自己开启**：插件不会、也不应替你修改 Everything 的设置、防火墙、认证或系统服务。1.5a 的 HTTP Server 还是独立插件，需要你按官方说明自行安装并启用（绑定 `127.0.0.1`）。不启用 HTTP 也可以用 `es.exe` 后端，但 `es.exe` 同样需要你自己下载放置。
- 你有 `~/.config/opencode/opencode.json`（Windows 通常为 `C:\Users\<用户名>\.config\opencode\opencode.json`）的读写权限。
- OpenCode 使用的 Node 运行时由 OpenCode/OpenChamber 自带即可，插件零运行时依赖。

### prompt 会让另一个 Agent 做的 7 步

1. **只读体检**：确认 Everything 进程/服务是否在跑、索引是否可用；检查 `es.exe`（`where es.exe` 和常见安装路径）与 HTTP Server 端口。
2. **定位配置**：找到用户级 `~/.config/opencode/opencode.json`，只读检查其中的 `plugins` 数组；全程不打印 `apiKey`/`token`/`password` 等敏感字段。
3. **克隆插件**：把仓库 `https://github.com/lilixxs/opencode-everything-glob` 克隆到 `Windows 用户目录\tools\opencode-everything-glob`（或你指定的 tools 目录）；目录已存在则 `git pull` 或直接复用，不强行覆盖本地改动。
4. **备份再改配置**：先带时间戳备份 `opencode.json`（如 `opencode.json.bak-20261224-153000`），然后**只新增/更新**与本插件 `package` 路径匹配的插件条目，其余配置原样保留，写后 `JSON.parse` 校验。
5. **写入推荐配置**：配置项以本仓库 `src/config.js` 为准（见下），执行 Agent 会逐项与源码核对，缺多以源码为准。
6. **验证后端**：用一次测试 `glob` 调用检查匹配结果与 `excludeDirs`（`node_modules` 等应被排除）或返回的 `metadata.backend`；若落到 `builtin`，提示你检查 `esPath` / Everything 是否在运行。
7. **汇报与回退**：汇报实际生效的后端、配置差异摘要（脱敏）与验证结果；给出回退方法。

### 写入的推荐配置（以 `src/config.js` 为准）

```json
{
  "backend": "es",
  "esPath": "C:\\path\\to\\es.exe",
  "esInstance": "",
  "fallback": "builtin",
  "maxResults": 100,
  "timeoutMs": 5000,
  "excludeDirs": ["node_modules", ".git", "dist", "build"],
  "respectGitignore": false,
  "allowExternalPaths": false
}
```

说明：

- `backend` 推荐填 `"es"`；`src/config.js` 中的代码默认值是 `"auto"`（先 HTTP 后 ES 并带缓存），其余未列出的选项（如 `httpUrl`、`maxOutputBytes`、`probeCacheMs`、`caseSensitive`、`maxDepth`、`debug`）一律沿用 `src/config.js` 的默认值。执行 Agent 必须以源码为准核对全部 option。
- `esPath` 填你实际检测到的 `es.exe` 绝对路径；找不到时保留 `"es.exe"`（依赖 PATH）并在报告中提示。
- `esInstance` 为空字符串表示默认 Everything 实例；多实例环境可填实例名（对应 `es.exe -instance <name>`）。
- `fallback: "builtin"` 保证 Everything 不可用时无缝退回原生 `glob`；`maxResults`/`timeoutMs`/`excludeDirs` 与源码默认一致。
- 全部配置项、环境变量覆盖（`OPENCODE_EVERYTHING_GLOB_*`）与告警行为见 `src/config.js`（`DEFAULTS`、`ENV_MAP`、`normalizeOptions`）。

### 卸载

- **只删 `plugins` 项**：从 `opencode.json` 的 `plugins` 数组中删除匹配本插件 `package` 路径的条目（目录绝对路径或 `index.js` 入口路径），保留其他一切配置；然后重载/重启 OpenCode。插件不写磁盘其他位置、不注册系统服务，无其他需要清理的残留。
- 是否删除本地仓库目录 `tools\opencode-everything-glob` 由你决定；插件从未改动 Everything 设置，无需回滚 Everything 侧任何配置。

### 安全边界（内置于 prompt）

- 不读取、不打印、不外泄 `apiKey`/`token`/`password`；编辑前备份；只动 `plugins` 数组。
- 权限拒绝不得绕过；禁止修改 Everything 防火墙/认证/系统服务；拒绝时停止并汇报。
- 插件权限行为见 `src/index.js`：每次调用仍走 `ctx.permission.assert`，越权/越界直接报错而非回退。

---

## 第 2 部分：可直接复制的 prompt

```text
你是在 Windows 上为我安装并验证 opencode-everything-glob（OpenCode 插件，用 Everything 索引加速内置 glob）的 Agent。严格按以下步骤执行；任何一步被拒绝或失败，立即停止并汇报，不要绕过。

仓库地址：https://github.com/lilixxs/opencode-everything-glob

硬性规则（全程有效）：
1. 绝不读取、打印、记录或外泄任何 apiKey、token、password 或其他凭据；读 opencode.json 时对敏感字段脱敏后再展示。
2. 只允许修改用户 opencode.json 的 plugins 数组（新增或更新本插件条目）；其他配置原样保留，一个字节都不动。
3. 编辑 opencode.json 前，先带时间戳备份（如 opencode.json.bak-YYYYMMDD-HHMMSS），并在汇报中给出备份路径。
4. 权限拒绝不得绕过；禁止修改 Everything 的防火墙规则、认证设置、系统服务、计划任务或注册表；禁止替我开启 Everything HTTP Server 或安装软件——这些是我的决定，你只能告知我该怎么做。
5. 不确定或被拒绝时：停止并汇报，不自行扩大操作范围。

步骤：

第 1 步（只读体检）：
- 检查 Everything 是否在运行：进程列表（如 Get-Process Everything / tasklist）、是否有 `-svc` 服务实例；索引是否可用只能间接判断，不要修改任何 Everything 设置。
- 检查 `es.exe`：先 `where.exe es`，再查常见路径（如 C:\Program Files\Everything 1.5a\、C:\Program Files\Everything\、%USERPROFILE%\tools\es\ 等）与是否在 PATH 中。
- 检查 Everything HTTP Server 是否可达：按需探测 http://127.0.0.1:8080 及常见端口（只读探测；注意 80 端口常被其他服务占用，200 响应不等于是 Everything）。
- 定位用户级配置：通常是 ~/.config/opencode/opencode.json（Windows 上即 C:\Users\<用户名>\.config\opencode\opencode.json）。只读列出 plugins 数组内容（脱敏），不打印其他敏感字段。

第 2 步（克隆或复用）：
- 目标目录：建议放在 Windows 用户目录下的 tools\opencode-everything-glob（即 %USERPROFILE%\tools\opencode-everything-glob）；若我明确指定了其他 tools 目录，按我的指定来。
- 若目录已存在且为该仓库的 git 工作区：先 git status；无本地改动则 git pull 更新后复用；有本地改动则不强行覆盖、不 reset，直接复用现有代码并提示我，或停下来问我。
- 若不存在：git clone https://github.com/lilixxs/opencode-everything-glob 到该目录。

第 3 步（核对配置，以源码为准）：
- 读取仓库内 src/config.js，逐项核对下面“推荐配置”中的每个 option；另外通读 DEFAULTS、ENV_MAP、normalizeOptions，确认全部配置项的键名、类型、合法取值与默认值。缺项、多项或取值不符时，一律以 src/config.js 源码为准修正，并在汇报中说明差异。
- 推荐配置（backend 固定用 es；esPath 用第 1 步检测到的绝对路径，检测不到则填 "es.exe" 并提示我）：
  {
    "backend": "es",
    "esPath": "<检测到的 es.exe 绝对路径，或 \"es.exe\">",
    "esInstance": "",
    "fallback": "builtin",
    "maxResults": 100,
    "timeoutMs": 5000,
    "excludeDirs": ["node_modules", ".git", "dist", "build"],
    "respectGitignore": false,
    "allowExternalPaths": false
  }
- 注意：源码中 backend 的默认值是 "auto"，上面显式固定 "es" 是本安装的推荐选择；其余未列出的选项沿用 src/config.js 默认值，不要凭记忆编造选项名。

第 4 步（备份并写入 opencode.json）：
- 先备份：copy 一份带时间戳的 opencode.json.bak-YYYYMMDD-HHMMSS，报告备份路径。
- 解析 opencode.json（必须能被 JSON.parse 解析；若是 JSONC 含注释，先原样保留注释结构再改，或明确告知我需要处理注释）；只新增或更新 plugins 数组中 package 路径匹配本插件目录（或其 index.js 入口）的那一个条目，其余插件和全部其他顶层字段原样保留。若不存在匹配条目，则追加一个新条目；不要重排、不要重写无关内容。
- 条目形如：
  {
    "package": "<插件目录绝对路径，例如 C:\\Users\\<用户名>\\tools\\opencode-everything-glob>",
    "options": { ...第 3 步确认后的推荐配置... }
  }
- 写回后立即用 JSON.parse 校验整个文件可解析；解析失败则从备份恢复并停止汇报。
- 完成后提示我：需要重新加载配置或重启我管理的 OpenCode / OpenChamber 才能生效；未经我明确同意不要重启任何进程。

第 5 步（验证 glob 后端）：
- 让 OpenCode 执行一次测试 glob（例如 pattern "**/*.md"、path 为该仓库目录），检查：
  a. 返回的文件确实匹配 pattern；
  b. excludeDirs 生效（node_modules、.git、dist、build 下的结果被排除；若仓库内没有这些目录，可在汇报中说明“未覆盖到”）；
  c. 若返回结果含 metadata.backend：为 "es" 说明走 Everything 成功；为 "builtin" 或 "fast-walk" 说明回退了，请提示我检查 es.exe 路径、Everything 索引/IPC 是否可用（es.exe 需要 Everything 客户端在运行，而非仅 -svc 服务），或改用 HTTP 后端；
  d. 若不含 metadata 或无法读取，如实说明。
- 权限拒绝（如我未授权的目录）应如实报错而不是回退绕过；这是正确行为，不要试图绕开。

第 6 步（汇报）：
- 汇报：检测到的 Everything/es.exe/HTTP 状态；克隆或复用的提交；备份文件路径；opencode.json 中本插件条目的最终内容（脱敏）；JSON.parse 校验结果；测试 glob 的结果与 metadata.backend；是否需要我手动启用 Everything（HTTP Server 或 es.exe）及如何做；以及回退方法——从 plugins 数组删除本插件条目即可卸载，其他配置不受影响。
- 若任何一步被拒绝或失败：列出已完成到哪一步、哪些文件被改动（应只有 opencode.json 和新增的备份）、如何从备份恢复，然后停止。

再次强调：不改 Everything 防火墙/认证/系统服务，不读不打印任何凭据，权限拒绝不绕过，拒绝即停并汇报。
```

---

## 附：回退与排错速查

| 现象 | 处理 |
|---|---|
| 测试 glob 返回 `metadata.backend: "builtin"` | Everything 后端未就绪：确认 Everything 在运行且已建索引；`es.exe` 需要 Everything 客户端（GUI）运行而非仅 `-svc` 服务；核对 `esPath`、`esInstance` |
| `es.exe` 退出码 7/8 | Everything 客户端或 IPC 不可用；先打开 Everything 客户端窗口再试 |
| HTTP 401/403 | 你在 Everything HTTP Server 里设了认证；本插件不支持凭据，请自行改为空用户名/密码或仅绑定 `127.0.0.1` |
| 想完全恢复原生 glob | 从 `plugins` 删除本插件条目并重载/重启 OpenCode |
| `opencode.json` 写坏了 | 用第 4 步的时间戳备份 `opencode.json.bak-*` 恢复 |
