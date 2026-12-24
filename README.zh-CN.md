# opencode-everything-glob

[English](./README.md) | **简体中文**

一个 OpenCode 插件：用 Everything 文件名索引替代内置 `glob` 的实现，毫秒级找文件，完全保留原生 `grep`。

- 纯 ESM JavaScript，**零运行时第三方依赖**，只使用 Node `node:` 内置模块。
- Node.js **>= 22.18**。
- 仅支持 **Windows**（Everything 本身是 Windows 工具）。
- Everything 不可用时，默认自动回退到原生内置 `glob`（`fallback: "builtin"`），功能不中断。

## 做什么 / 不做什么

**做什么**

- 仅替换 `glob` 工具的 `execute`：通过 `ctx.tool.transform` 的 `editor.update("glob", ...)` 原地覆盖；保留内置的 `input`/`output` schema、`description`、`codemode: false`。
- 每次调用先执行 `ctx.permission.assert({ action: "glob", resources: [pattern], ... })`，与原生 `glob` 语义一致；工作区外 `path` 额外断言 `action: "external_directory"`。
- 权限拒绝、工作区外路径、非法参数一律直接抛错，**绝不触发回退、绝不绕过权限**。
- Everything 后端不可用/超时/失败时，按 `fallback` 策略回退（默认 `builtin`：委托替换前捕获的原内置实现，不递归）。

**不做什么**

- **不碰 `grep`**：不注册、不覆盖、不修改 `grep`。
- 不修改原生 `glob` 的 schema；模型侧看到的参数与返回结构与原生一致。
- 不读取、不存储任何凭据；HTTP 后端不支持也不配置账号密码。
- 不修改 Everything 的任何设置，不联网下载安装任何组件。

## 准备工作

1. **Windows** 系统，已安装并运行 [Everything](https://www.voidtools.com/)（1.4 或 1.5 均可）。
2. 二选一（或都配，配合 `auto` 自动选择）：
   - **`es.exe`（推荐）**：从 voidtools 官方下载 ES 命令行工具，放到本地目录，例如 `C:\tools\es\es.exe`。需确保 Everything 的 GUI 客户端在运行（`es.exe` 通过 IPC 与客户端通信）。
   - **Everything HTTP Server**：Everything 1.4 内置 HTTP Server 插件；1.5 需单独安装官方 HTTP Server 插件并在 Tools → Options → HTTP Server 中启用，建议仅绑定 `127.0.0.1`。
3. 若两者都未启用：插件加载不报错，`glob` 自动回退到原生实现（默认 `builtin`）。

## 安装与启用

```bash
git clone https://github.com/lilixxs/opencode-everything-glob.git
```

在 OpenCode 配置文件（如 `opencode.json`）的 `plugins` 数组中加入本插件。**绝对路径**引用不会触发 npm 安装：

```json
{
  "plugins": [
    {
      "package": "C:\\tools\\opencode-everything-glob",
      "options": {
        "backend": "es",
        "esPath": "C:\\tools\\es\\es.exe",
        "esInstance": "",
        "fallback": "builtin",
        "maxResults": 100,
        "timeoutMs": 5000
      }
    }
  ]
}
```

- 上例显式指定 `"backend": "es"`（推荐：有 `es.exe` 时直连 Everything 索引）；`src/config.js` 的默认值是 `"auto"`（先 HTTP 后 ES 并缓存）。`esInstance: ""` 表示使用默认实例。
- `package` 也可以直接写入口文件绝对路径，如 `"C:\\tools\\opencode-everything-glob\\index.js"`。
- 也可以只写包目录字符串 `"C:\\tools\\opencode-everything-glob"`，此时全部使用默认配置。
- 修改配置后需重启/重载 OpenCode 生效。

## 配置项（`options`）

默认值以 `src/config.js` 为准；优先级：`options` > 环境变量 > 默认值。非法值回退默认并在 stderr 输出 warning，不抛错。

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `backend` | `"auto" \| "http" \| "es"` | `"auto"` | `http` 仅用 HTTP 后端；`es` 仅用 `es.exe`；`auto` 依次尝试 HTTP、ES，并缓存可用后端 |
| `httpUrl` | `string` | `"http://127.0.0.1:8080"` | Everything HTTP Server 地址；仅允许 `http:`/`https:`，不允许内嵌用户名密码。默认 8080 只是占位，需与实际监听端口一致 |
| `esPath` | `string` | `"es.exe"` | `es.exe` 路径；推荐绝对路径如 `C:\tools\es\es.exe` |
| `esInstance` | `string` | `""` | Everything 实例名；非空时向 `es.exe` 传 `-instance <name>` |
| `fallback` | `"builtin" \| "fast-walk" \| "error"` | `"builtin"` | Everything 失败后的回退策略：`builtin` 委托原内置 glob；`fast-walk` 用内置迭代 BFS 遍历；`error` 直接抛错 |
| `maxResults` | int（1–100000） | `100` | 默认返回上限，也是单次返回的硬上限（`input.limit` 会被截断到该值） |
| `timeoutMs` | int（50–120000） | `5000` | Everything 阶段总超时预算（毫秒）；`auto` 下 HTTP+ES 合计不超过该预算 |
| `maxOutputBytes` | int（1024–67108864） | `4194304`（4 MiB） | `es` 模式 stdout 最大字节数，超出即终止子进程并回退 |
| `probeCacheMs` | int（0–600000） | `30000` | `auto` 模式缓存健康后端的毫秒数；失败后立即失效；`0` 关闭缓存 |
| `allowExternalPaths` | `boolean` | `false` | 是否允许 `path` 指向工作区外（仍须通过 `external_directory` 权限断言，且结果限定在该 `path` 内） |
| `excludeDirs` | `string[]` | `["node_modules", ".git", "dist", "build"]` | 排除的目录名；模式中显式点名可豁免（如 `dist/**/*.js`）。传 `[]` 可关闭 |
| `respectGitignore` | `boolean` | `false` | 是否应用搜索根目录下 `.gitignore` 的基础规则（不支持嵌套 `.gitignore`、`.git/info/exclude`、全局 gitignore） |
| `caseSensitive` | `boolean` | Windows 上 `false`（其他平台 `true`） | 本地精确匹配是否区分大小写 |
| `maxDepth` | int（1–1024） | `64` | `fast-walk` 最大遍历深度 |
| `debug` | `boolean` | `false` | 输出更详细的回退日志到 stderr（不打印凭据） |
| `esArgsPrefix` | `string[]` | `[]` | 仅供测试/包装器在 `es.exe` 参数前插入前缀（如配合 `esPath: "node.exe"` 跑 mock）；普通用户勿配置 |
| `selfTest` | `object` | 未开启 | 仅测试用：显式配置后才注册临时自检 RPC 并写自检 JSON；正常使用不开放任何 RPC。字段：`outFile`（必填，输出路径）、`pattern`（默认 `"**/*.ts"`）、`fixtureRel`（默认 `""`） |

### 环境变量（`options` 优先级更高）

| 环境变量 | 对应选项 |
|---|---|
| `OPENCODE_EVERYTHING_GLOB_BACKEND` | `backend` |
| `OPENCODE_EVERYTHING_GLOB_HTTP_URL` | `httpUrl` |
| `OPENCODE_EVERYTHING_GLOB_ES_PATH` | `esPath` |
| `OPENCODE_EVERYTHING_GLOB_ES_INSTANCE` | `esInstance` |
| `OPENCODE_EVERYTHING_GLOB_FALLBACK` | `fallback` |
| `OPENCODE_EVERYTHING_GLOB_MAX_RESULTS` | `maxResults` |
| `OPENCODE_EVERYTHING_GLOB_TIMEOUT_MS` | `timeoutMs` |
| `OPENCODE_EVERYTHING_GLOB_DEBUG`（设为 `"1"`） | `debug` |

### 工具调用参数（与原生 `glob` 一致）

| 参数 | 类型 | 说明 |
|---|---|---|
| `pattern` | `string`（必填） | Glob 模式，如 `**/*.ts`、`src/**/*.{ts,tsx}` |
| `path` | `string`（可选） | 搜索目录，默认 `"."`（工作区根）。默认不允许解析到工作区之外 |
| `hidden` | `boolean`（可选） | 是否包含点开头的隐藏文件/目录，默认 `false` |
| `limit` | `number`（可选） | 本次最大返回条数，默认取 `maxResults`，并被其封顶 |

## 后端选择与常见问题

**`auto`（默认）**：先试 HTTP，失败再试 `es.exe`；成功后缓存 `probeCacheMs` 毫秒，期间直接走缓存的后端，失败即缓存失效。两次尝试合计不超过 `timeoutMs`。

**只有 `es.exe` 时**：设 `"backend": "es"`。确保 Everything GUI 正在运行，否则 `es.exe` 会报 IPC 错误（退出码 7/8），插件随后按 `fallback` 处理。

**只有 HTTP 时**：设 `"backend": "http"` 和正确的 `httpUrl`。Everything HTTP 仅 Basic 认证且无 TLS，请只绑定 `127.0.0.1`、不设密码、可关闭文件下载；本插件不配置也不发送凭据，服务器启用认证会收到清晰的 401/403 报错。

**`esInstance` 为什么默认留空**：多数机器只有一个默认 Everything 实例，`es.exe` 不带 `-instance` 即连默认实例。仅在同机存在多个命名 Everything 实例（例如官方版 + 第三方软件自带的 Everything 服务）时才需要填写，且实例名必须与 Everything 配置中的实例名完全一致——填错会导致连不上。不确定就留空。

**索引延迟**：Everything 是索引式搜索，刚写入、尚未入库的新文件不会出现在 HTTP/ES 结果中；刚删除的文件会被本地 `fs.statSync` 存在性检查剔除。需要立即看到最新文件时，改用 `fallback: "builtin"` 的原生 glob 语义即可（回退路径不走 Everything）。

**权限与工作区限制**：`allowExternalPaths: false`（默认）时，`path` 解析后越出工作区直接报错，且所有后端返回的候选都必须位于解析后的 `path` 内、工作区内，并通过 `realpath` 二次校验（防 junction/符号链接逃逸）。设为 `true` 后仍需 `external_directory` 权限断言通过。

**`excludeDirs` 的作用范围**：仅作用于本插件的过滤路径（Everything 后端与 `fast-walk` 回退），**不影响 `builtin` 回退**（原生 glob 的行为）。模式中显式点名的目录可豁免排除，例如 `dist/**/*.js` 不会被 `dist` 排除。

**为什么默认回退到 `builtin`**：保证未启用 Everything 时行为与原生 `glob` 完全一致；回退委托的是替换前捕获的原内置 execute（非按名字调用），并有 `AsyncLocalStorage` 防重入保护，不会递归。

## 已知限制

- 仅 Windows；本地磁盘路径（Everything 未索引的远程/虚拟文件系统不在范围内）。
- `respectGitignore` 只支持搜索根目录下 `.gitignore` 的常见规则，不支持嵌套 `.gitignore`、`.git/info/exclude` 与全局 gitignore。
- Everything 全盘索引可能返回大量候选，插件本地二次过滤；搜索根很大且模式很严时，可能出现截断的保守提示（`truncated: true`）。
- HTTP 响应体上限 32 MiB；`es.exe` 输出上限由 `maxOutputBytes` 控制。

## 工作原理（简述）

1. 校验 `pattern` / `path` / `limit`，解析搜索根目录并做工作区边界检查。
2. 执行 `ctx.permission.assert({ action: "glob", resources: [pattern], ... })`；工作区外再断言 `external_directory`。权限失败直接抛错。
3. Everything 后端返回候选路径后，本地二次过滤：范围约束、`realpath` 防符号链接逃逸、glob 精确匹配、`excludeDirs`、可选 gitignore、磁盘存在性校验。
4. Everything 阶段整体受 `timeoutMs` 约束；失败后按 `fallback` 回退（`builtin` 委托原内置实现，`fast-walk` 迭代遍历，`error` 直接抛错）。回退不递归、不绕过权限。

## 测试

```bash
npm test              # node --test test/*.test.js（单元测试）
npm run test:isolated # 隔离环境启动真实 OpenCode Server 的集成测试
```

## 相关文档

- [AGENT-SETUP.md](./AGENT-SETUP.md) — 让另一个 Agent 代为安装/验证本插件的提示词与排障速查
- [CONTRIBUTION.zh-CN.md](./CONTRIBUTION.zh-CN.md) — 贡献指南：环境准备、仓库结构、不可逾越的底线、PR 流程

## 许可证

[MIT](./LICENSE)
