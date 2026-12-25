# opencode-everything-glob

[English](./README.md) | **简体中文**

![在 Rust IPC 模式下，OpenCode 用 glob 匹配路径，或用 everything_search 按名称、大小和日期筛选。两个工具都查询 Everything 索引并返回匹配文件。](./docs/images/everything-search.zh-CN.png)

一个 OpenCode V2 插件（`0.1.0`）：用 Everything 索引后端（`ipc`、`http`、`es`）或本地 Rust 遍历后端（`native`）替代内置 `glob` 的实现（并增强其描述），同时新增独立的 `everything_search` 工具（固定走 Rust `ipc`，不走 `glob` 回退），完全保留原生 `grep`。

- 纯 ESM JavaScript（`"type": "module"`），**零 npm 运行时依赖**（仅使用 Node 内置 `node:` 模块）。
- Node.js **`>= 22.18.0`**。
- **仅支持 Windows**（`package.json` 中 `"os": ["win32"]`）。
- `ipc` 与 `native` 两个后端共用同一个由本机从源码构建的 Rust 可执行文件（`native/target/release/everything-glob.exe`）；仓库**不附带**预编译二进制，且无 npm 依赖。
- 后端失败或不可用时，按 `fallback` 配置回退（默认 `"builtin"`）。

## 做什么 / 不做什么

**做什么**

- 替换 `glob` 工具的 `execute`：通过 `ctx.tool.transform` 的 `editor.update("glob", ...)` 原地覆盖，并将 `draft.description` 更新为 `DEFAULT_GLOB_DESCRIPTION`（引导关键词/大小/日期/排序走 `everything_search`、内容搜索走 `grep`、已知路径走 `read`），同时保留内置 `input`/`output` schema 并设置 `codemode: false`。仅当宿主不支持 `editor.update` 或 `glob` 尚未注册时退回 `editor.add`。
- 通过 `editor.add` 新增独立的 `everything_search` 工具（`codemode: false`、`searchSchema`），固定直连 Rust `ipc` 后端（忽略 `options.backend`，不走 `glob` 的 `fallback`）。
- 在进入后端/回退 `try/catch` **之前**执行参数校验、工作区边界检查与 `ctx.permission.assert`。权限拒绝、工作区外路径、非法参数、非法 glob 语法一律直接抛错——**绝不触发回退、绝不绕过权限**。
- 为 `glob` 提供四个具体后端（`ipc`、`native`、`http`、`es`）加 `auto` 模式，以及三种回退策略（`builtin`、`fast-walk`、`error`）。
- 为两个工具分别挂接独立的内存统计器（`src/metrics.js`），返回 `metadata.count`、`metadata.elapsedMs`、`metadata.fallback` 与 `metadata.stats`（重载重置，不记录关键词或路径）。

**不做什么**

- **不碰 `grep`**：不注册、不覆盖、不包装 `grep`。
- 不修改模型侧看到的原生 `glob` `input`/`output` schema（仅增强 `description`）。
- 不读取、不存储、不发送任何凭据（HTTP 后端不支持认证）。
- 不修改 Everything 设置，不注册后台服务，不写磁盘索引，不缓存搜索结果。
- 运行时不下载任何二进制；Rust crate（`serde`、`serde_json`，以及 Windows 下的 `windows-sys`）仅在源码构建时由 Cargo 拉取。
- `native` 与 `fast-walk` 遍历时不跟随符号链接、联接点（junction）或重解析点。
- `native` 模式不保证输出排序（顶层子树可能并发枚举）。

## 准备工作与从源码构建

插件即使在没有 Everything、也没有构建 Rust 二进制的情况下也能加载（依赖 `fallback`）。如需启用后端：

### Rust 二进制（`ipc` 与 `native` 必需）

1. Windows（`win32`），Node.js `>= 22.18.0`。
2. **Rust stable `>= 1.85`**、**Cargo** 以及 Windows 链接器（Visual Studio Build Tools「使用 C++ 的桌面开发」MSVC，或 GNU 工具链）。
3. 在仓库根目录从源码构建：

   ```bash
   npm run build:native
   ```

   该命令执行 `node scripts/cargo.mjs build`，即在 `native/` 下运行 `cargo build --release --locked --target-dir target`，生成 `native/target/release/everything-glob.exe`。若 `cargo` 不在 `PATH`（返回 `ENOENT`），`scripts/cargo.mjs` 会回退查找 `%CARGO_HOME%\bin\cargo.exe`（或 `~/.cargo/bin/cargo.exe`）。

4. 构建说明：
   - `native/Cargo.toml` 使用 Rust `edition = "2021"`、`rust-version = "1.85"`、`publish = false`；编译期依赖为 `serde`、`serde_json` 与（Windows 下的）`windows-sys`（`0.59`）。glob 匹配器（`native/src/matcher.rs`）仅使用 `std`。
   - `native/target/` 已被 `.gitignore` 忽略，不分发预编译产物，每次克隆需自行构建。
   - 可执行文件路径在 `src/backends/native.js` 中按相对路径固定定位（`../../native/target/release/everything-glob.exe`），不支持配置修改。
   - `ipc` 与 `native` 共用同一行协议辅助进程（每个已加载插件模块管理）：stdin 每行一个 JSON 请求，stdout 逐行输出以 `/` 分隔的相对路径 JSON 字符串，末尾输出 `{"truncated":bool,"skipped":N}`。最多保留 **1 个空闲进程**，空闲 **1.5 秒**后关闭 stdin（timer 已 `unref()`），进程读到 EOF 自行退出。同一已加载插件模块内所有工作区共享 **4 并发 / 64 等待队列**（排队时间计入 `timeoutMs`）。

### Everything 索引（`ipc`、`es`、`http` 必需）

在 Windows 上安装并运行 [Everything](https://www.voidtools.com/)（1.4 或 1.5），再选择通信方式：

- **`ipc`（无需 `es.exe`、无需 HTTP Server）**：先完成上面的 Rust 构建，并确保 **Everything 主程序正在运行**（仅运行 `-svc` 服务不会创建 `WM_COPYDATA` 所需的 `EVERYTHING_TASKBAR_NOTIFICATION` 窗口）。命名实例通过 `esInstance` 指定。
- **`es`（无需构建 Rust）**：从 voidtools 官方下载 `es.exe`，放置到本地目录（如 `C:\path\to\es\es.exe`）或加入 `PATH`，并保持 Everything GUI 客户端运行。
- **`http`（无需构建 Rust）**：启用 Everything HTTP Server（1.4 内置；1.5 需单独安装官方 HTTP Server 插件），在 Tools → Options → HTTP Server 中开启。建议仅绑定 `127.0.0.1`；本插件不发送任何凭据。

## 安装与配置

```bash
git clone https://github.com/lilixxs/opencode-everything-glob.git
```

在 OpenCode 配置文件（如 `opencode.json`）的 `plugins` 数组中加入本插件。引用绝对路径不会触发 npm 安装。请将 `C:\\path\\to\\opencode-everything-glob` 替换为本机实际路径（JSON 中 Windows 反斜杠需写为 `\\`）。

### `ipc`（显式 Everything IPC，构建 Rust 后推荐）

```json
{
  "plugins": [
    {
      "package": "C:\\path\\to\\opencode-everything-glob",
      "options": {
        "backend": "ipc",
        "esInstance": "",
        "fallback": "builtin",
        "maxResults": 100,
        "timeoutMs": 5000
      }
    }
  ]
}
```

### `auto`（省略 `options` 时的默认模式）

```json
{
  "plugins": [
    {
      "package": "C:\\path\\to\\opencode-everything-glob",
      "options": {
        "backend": "auto",
        "fallback": "builtin",
        "maxResults": 100,
        "timeoutMs": 5000
      }
    }
  ]
}
```

若希望 `auto` 优先尝试 `ipc`，请不要显式填写 `httpUrl`、`esPath`、`esInstance` 或 `esArgsPrefix`（详见[后端行为与 `auto` 条件](#后端行为与-auto-条件)）。

### `native`（本地 Rust 遍历，无需 Everything）

```json
{
  "plugins": [
    {
      "package": "C:\\path\\to\\opencode-everything-glob",
      "options": {
        "backend": "native",
        "fallback": "builtin",
        "maxResults": 100,
        "timeoutMs": 5000
      }
    }
  ]
}
```

### `es`（`es.exe`，无需构建 Rust）

```json
{
  "plugins": [
    {
      "package": "C:\\path\\to\\opencode-everything-glob",
      "options": {
        "backend": "es",
        "esPath": "C:\\path\\to\\es\\es.exe",
        "esInstance": "",
        "fallback": "builtin",
        "maxResults": 100,
        "timeoutMs": 5000
      }
    }
  ]
}
```

### `http`（Everything HTTP Server，无需构建 Rust）

```json
{
  "plugins": [
    {
      "package": "C:\\path\\to\\opencode-everything-glob",
      "options": {
        "backend": "http",
        "httpUrl": "http://127.0.0.1:8080",
        "fallback": "builtin",
        "maxResults": 100,
        "timeoutMs": 5000
      }
    }
  ]
}
```

- `package` 也可直接填写 `index.js` 入口文件绝对路径，或只写包目录字符串以使用全部默认值。
- 修改配置后需重启或重载 OpenCode 生效。

## 配置参考（`options`）

默认值以 `src/config.js` 的 `DEFAULTS` 为准。优先级：`options` > 环境变量 > 默认值。非法值回退默认值并向 stderr 打印 warning，不抛错。

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `backend` | `"auto" \| "ipc" \| "native" \| "http" \| "es"` | `"auto"` | 搜索后端模式，详见[后端行为与 `auto` 条件](#后端行为与-auto-条件) |
| `httpUrl` | `string` | `"http://127.0.0.1:8080"` | Everything HTTP Server 地址；仅允许 `http:`/`https:`，禁止内嵌用户名/密码。内部会经 `new URL(...).toString()` 归一化 |
| `esPath` | `string` | `"es.exe"` | `es.exe` 路径（不在 `PATH` 中时建议填绝对路径） |
| `esInstance` | `string` | `""` | Everything 命名实例；留空连接默认实例。非空时向 `es.exe` 传 `-instance <name>`，在 `ipc` 中匹配窗口类 `EVERYTHING_TASKBAR_NOTIFICATION_(<name>)` |
| `fallback` | `"builtin" \| "fast-walk" \| "error"` | `"builtin"` | 后端失败时的回退策略：委托原内置 `glob`、执行迭代 BFS `fast-walk`、或直接抛错 |
| `maxResults` | int（`1`–`100000`） | `100` | 默认返回条数上限，也是 `input.limit` 的硬上限 |
| `timeoutMs` | int（`50`–`120000`） | `5000` | 后端阶段总超时预算（毫秒）；`auto` 下多次尝试共享该预算，`ipc`/`native` 含排队等待时间 |
| `maxOutputBytes` | int（`1024`–`67108864`） | `4194304`（4 MiB） | `es`、`native`、`ipc` 子进程 stdout 最大字节数；同时也限制 JS 侧 IPC 累积保留结果的字节数 |
| `probeCacheMs` | int（`0`–`600000`） | `30000` | `auto` 模式下缓存可用后端（`ipc` / `http` / `es`）的毫秒数；失败立即失效，`0` 关闭缓存。不用于显式 `native` |
| `allowExternalPaths` | `boolean` | `false` | 是否允许 `path` 指向工作区外（仍须通过 `external_directory` 权限断言，且结果限定在该 `path` 内） |
| `excludeDirs` | `string[]` | `["node_modules", ".git", "dist", "build"]` | 排除目录名；模式中以字面量段显式点名时豁免（如 `dist/**/*.js`）。传 `[]` 关闭。作用于 `native`、`ipc`、`http`、`es` 和 `fast-walk`（不影响 `builtin`） |
| `respectGitignore` | `boolean` | `false` | 应用 `<searchRoot>/.gitignore` 的基础规则（仅普通文件且 `<= 256 KiB`）。不支持嵌套 `.gitignore`、`.git/info/exclude` 与全局 gitignore |
| `caseSensitive` | `boolean` | `win32` 上 `false`（其他平台 `true`） | 本地 glob 匹配（`compileGlob` / Rust `Matcher`）是否区分大小写 |
| `maxDepth` | int（`1`–`1024`） | `64` | `native` 与 `fast-walk` 的最大遍历深度 |
| `debug` | `boolean` | `false` | 将每次回退原因输出到 stderr（否则按 `backend\|fallback\|reason` 前缀去重）；不打印凭据 |
| `esArgsPrefix` | `string[]` | `[]` | 仅供测试/包装器在 `es.exe` 参数前插入前缀（如配合 `esPath` 运行 Node mock）；普通用户勿配 |
| `selfTest` | `object` | 未启用 | 仅供测试：启用启动自检报告和临时 RPC `/api/rpc/opencode-everything-glob/selftest`。字段：`outFile`（必填）、`pattern`（默认 `"**/*.ts"`）、`fixtureRel`（默认 `""`） |

### 环境变量（`options` 优先级更高）

| 环境变量 | 对应选项 |
|---|---|
| `OPENCODE_EVERYTHING_GLOB_BACKEND` | `backend`（`auto` / `ipc` / `native` / `http` / `es`） |
| `OPENCODE_EVERYTHING_GLOB_HTTP_URL` | `httpUrl` |
| `OPENCODE_EVERYTHING_GLOB_ES_PATH` | `esPath` |
| `OPENCODE_EVERYTHING_GLOB_ES_INSTANCE` | `esInstance` |
| `OPENCODE_EVERYTHING_GLOB_FALLBACK` | `fallback` |
| `OPENCODE_EVERYTHING_GLOB_MAX_RESULTS` | `maxResults` |
| `OPENCODE_EVERYTHING_GLOB_TIMEOUT_MS` | `timeoutMs` |
| `OPENCODE_EVERYTHING_GLOB_DEBUG`（设为 `"1"`） | `debug` |

### 工具调用参数

#### `glob`（保留原生 `input`/`output` schema，增强 `description`）

| 参数 | 类型 | 说明 |
|---|---|---|
| `pattern` | `string`（必填） | Glob 模式，如 `**/*.ts`、`src/**/*.{ts,tsx}` |
| `path` | `string`（可选） | 本地盘符下的搜索目录，默认 `"."`（工作区根目录）。两个工具均拒绝 UNC 和设备路径。 |
| `hidden` | `boolean`（可选） | 是否包含点开头文件/目录，默认 `false` |
| `limit` | `number`（可选） | 本次返回上限；向下取整并被 `maxResults` 封顶（为 `0` 时返回空且 `metadata.backend = "none"`） |

#### `everything_search`（独立工具；固定 Rust `ipc`，不走 `glob` fallback）

始终直连 Rust `ipc` 后端（需已构建 `native/target/release/everything-glob.exe` 且 Everything 主程序运行），忽略 `options.backend`，不进入 `options.fallback`。所有参数均为可选，拒绝未知字段（`additionalProperties: false`）。

| 参数 | 类型 | 说明 |
|---|---|---|
| `query` | `string` | 按文件名或目录名匹配字面子串，禁止 NUL。索引优先按简单扩展名粗筛，其次按不超过 128 个字符的简单关键词粗筛。插件在本地核对完整子串。 |
| `extensions` | `string[]` | 文件扩展名数组，带或不带前导点均可（如 `["js", ".ts"]`）；拒绝空项、`/`、`\`、`\0` 及空白字符 |
| `type` | `"file" \| "directory" \| "all"` | 返回条目类型（默认 `"all"`）。`"file"` 向 IPC 附加 `file:` 与 `size:` 边界（`minSize`/`maxSize`）；`"directory"` 仅附加 `folder:`（大小边界仅本地过滤）；`"all"` 均不附加（大小边界仅本地过滤）。 |
| `minSize` / `maxSize` | `integer >= 0` | 文件大小下/上限（字节，含边界；`minSize <= maxSize`；仅在 `type: "file"` 时下发至 IPC，且始终在本地按 `stat.size` 复核） |
| `modifiedAfter` / `modifiedBefore` | `string` | 修改时间下/上限（含边界）：ISO 日期（`YYYY-MM-DD`，UTC）或带时区 ISO 时间（`Z` 或 `±HH:MM` / `±HHMM`）；`modifiedAfter <= modifiedBefore` |
| `sortBy` | `"name" \| "path" \| "size" \| "modified"` | 全局排序字段（默认 `"path"`） |
| `sortOrder` | `"asc" \| "desc"` | 排序方向（默认 `"asc"`） |
| `includeMetadata` | `boolean` | 为 `true` 时，每条命中输出一行 JSON，包含 `path`、`type`、`size` 和 `modified`（不追加截断提示行；无结果时仍返回 `"No files found"`）。通过 `metadata.truncated` 判断是否截断。默认 `false`。 |
| `hidden` | `boolean` | 是否包含点开头文件/目录（默认 `false`） |
| `path` | `string` | 搜索目录（默认 `"."`）。拒绝 UNC 与设备路径；外部目录需配置 `allowExternalPaths: true` 并获宿主授权。大范围分段规则见[最大文件示例与分段行为](#最大文件示例与分段行为)。 |
| `limit` | `integer`（`0..maxResults`） | 严格整数上限（默认 `maxResults`；非整数或超出 `maxResults` 会报错；为 `0` 时返回空且 `metadata.backend = "none"`） |

`everything_search` 同样应用 `excludeDirs`（无字面量路径段豁免，需搜索被排除目录时设 `excludeDirs: []`）、`respectGitignore`、`caseSensitive`、`maxOutputBytes` 与 `timeoutMs`，返回 `{ content, metadata }`（无 `output` 数组）。跨页全局 top-K 排序使用有界最大堆并以 `path` 升序稳定决胜。

调用示例：

```json
{
  "path": "src",
  "query": "search",
  "extensions": ["js", ".ts"],
  "type": "file",
  "minSize": 100,
  "modifiedAfter": "2026-01-01T00:00:00Z",
  "sortBy": "modified",
  "sortOrder": "desc",
  "includeMetadata": true,
  "limit": 20
}
```

当 `includeMetadata: true` 时，`content` 每行格式为 `{"path":"C:\\repo\\src\\search-options.js","type":"file","size":1234,"modified":"2026-01-02T03:04:05.000Z"}`。

##### 最大文件示例与分段行为

查找 `C:\` 最大的 50 个文件（外部目录：需配置 `allowExternalPaths: true`，并由宿主授予 `external_directory` 权限，且仍会断言 `everything_search` 与 `glob`）：

```json
{
  "path": "C:\\",
  "type": "file",
  "sortBy": "size",
  "sortOrder": "desc",
  "includeMetadata": true,
  "limit": 50
}
```

- **触发条件**：**仅当**同时指定 `type: "file"`、`sortBy: "size"`、`sortOrder: "desc"` 时才启用大范围分段优化。先执行 256 条 IPC 探测页；若已覆盖全部候选则直接结束，否则丢弃探测结果，改按互斥的降序大小区间（从 `2^30` 每次减半至 `2^20`，按 `minSize..maxSize` 裁剪，最后合并至 `minSize`）通过 Everything `size:>=`/`size:<=` 逐段扫描。
- **临界段并列处理**：每个区间都会完整扫描全部 IPC 分页后再调用 `canStopAt(min)`。仅当已见到至少 `limit + 1` 个有效匹配（`overflowed`）**且**当前第 K 项的实测 `fs.statSync` 大小 `>= min` 时才停止，因此临界大小上的并列文件会被完整评估，并按 `path` 升序稳定决胜。
- **索引延迟**：Everything 索引可能滞后于刚写入或刚扩容的文件；若文件实测已变大但索引中的大小仍在被跳过的较低区间，可能漏选。已删除文件会在本地由 `fs.statSync` 过滤；索引偏大的条目在停止前也会按实测 `stat.size` 复核。
- **其他排序与超时**：其余组合（`type` 非 `"file"`、`sortOrder: "asc"`，或按 `name`/`path`/`modified` 排序）不启用分段，可能扫描全部匹配 IPC 分页直至耗尽或触发 `timeoutMs` 超时。超时时请缩小 `path` 到子目录、补充 `query`/`extensions`、限定 `minSize`/`maxSize`（IPC `size:` 边界仅在 `type: "file"` 时生效）或调高 `timeoutMs`（上限 `120000`）。不承诺具体查询耗时或性能。

## 后端行为与 `auto` 条件

可在 `glob` 与 `everything_search` 返回结果的 `metadata` 中查看运行时信息：

- `metadata.backend`：`"ipc"`、`"native"`、`"http"`、`"es"`、`"builtin"`、`"fast-walk"`，或 `"none"`（`limit === 0`）。`everything_search` 仅返回 `"ipc"` 或 `"none"`。
- `metadata.count`：本次返回条目数。
- `metadata.elapsedMs`：本次调用耗时（毫秒，保留两位小数）。
- `metadata.fallback`：布尔值，表示是否触发回退（`metadata.fallbackReason !== undefined`）。
- `metadata.stats`：`{ calls, failures, fallbacks, hits, elapsedMs, backends }`，按**工作区和工具**在内存中独立累计（`src/metrics.js`，每次返回新快照，不会修改先前快照），重载/重启后重置；仅记录数值计数与各后端调用次数（含 `limit === 0` 时的 `"none"`，不记录关键词、路径、错误信息或结果内容）。抛错时会累计 `calls`、`failures` 与 `elapsedMs`，不返回 metadata。
- `metadata.truncated`：`glob` 在本地命中超过 `limit` 或凑满 `limit`（`limit > 0`）且后端仍有更多候选时为 `true`；`everything_search` 仅在 `limit > 0` 且观察到至少 `limit + 1` 个有效匹配时为 `true`。`metadata.skipped` 仅由 `native` 返回。

| 模式 | 需 Rust 二进制 | 需 Everything | 行为与探测顺序 | 失败时回退 |
|---|---|---|---|---|
| `ipc` | 是 | 是（主程序窗口，非仅 `-svc`） | 直连 `WM_COPYDATA`（Everything SDK v1 Unicode），支持分页 | 是（按 `fallback`） |
| `native` | 是 | 否 | 本地 Win32 流式遍历（`GetFileInformationByHandleEx`），实时文件系统 | 是（按 `fallback`） |
| `http` | 否 | 是（HTTP Server 插件） | 单次 `GET /?json=1&path_column=1...`（无凭据，32 MiB 上限） | 是（按 `fallback`） |
| `es` | 否 | 是（GUI 客户端） | 单次调用 `es.exe`（`shell: false`，`-argv -cp 65001 -txt ...`） | 是（按 `fallback`） |
| `auto` | 仅走 `ipc` 时 | 是 | **不会尝试 `native`。** 详见下方条件 | 是（按 `fallback`） |

### `auto` 探测规则

依据 `src/executor.js`：

1. 只要以下任一条件成立，`configured` 即为 `true`：`esPath !== "es.exe"`、`esArgsPrefix.length > 0`、`esInstance` 非空，或 `httpUrl !== "http://127.0.0.1:8080"`。
2. 当 `!configured && nativeAvailable()` 时，`auto` 顺序为 `["ipc", "http", "es"]`。
3. 否则，`auto` 顺序为 `["http", "es"]`（不尝试 `ipc`）。
4. 若 `probeCacheMs` 缓存的后端仍在有效期内且位于本次候选列表中，会被提前到首位。成功则刷新缓存，失败则立即失效。所有尝试共享同一个 `timeoutMs` 预算（单次至少获得 `50 ms`，不超过剩余预算）。

> **关于 `auto` 中 `httpUrl` 的注意**：`src/config.js` 会用 `new URL(String(raw.httpUrl)).toString()` 归一化显式传入的 `httpUrl`，将 `"http://127.0.0.1:8080"` 变为 `"http://127.0.0.1:8080/"`。因此即使显式写入默认地址，也会触发 `cfg.httpUrl !== "http://127.0.0.1:8080"`，导致 `auto` 跳过 `ipc`。要走 IPC，请省略 `httpUrl` 或显式设置 `"backend": "ipc"`。

### 分页机制（`ipc` 与 `http`/`es`）

- **`ipc`（分页）**：通过 `computeBackendFetchCount` 计算 `fetchCount = Math.min(Math.max(limit * 4, 100), 20_000)`。从 `offset = 0`、`size = Math.min(fetchCount, 1024)` 开始拉页，之后每页 `size = Math.min(size * 2, 1024)`（Rust 端接受的 IPC 单页上限为 `20000`，JS 端当前限制为每页最多 `1024`）。
  - 内存中仅保留已命中结果（`entries`、`seen`）与当前页；`retainedBytes`（每条按 `Buffer.byteLength(path) + 1` 计算）超过 `maxOutputBytes` 时抛错。
  - 当 `pattern` 不含 `{`、`}`、`\` 时，`buildEverythingQuery(..., true)` 会提取安全的固定目录前缀以缩小 Everything 索引查询范围。
  - 翻页步长 `offset += page.items.length + page.skipped`（Rust 因越界或非规范路径组件跳过的记录也计入偏移，避免死循环）。凑满 `limit` 条命中或 Everything 返回 `!page.truncated` 时停止；若 `consumed === 0` 或 `consumed > size` 则抛错。
  - `ipc` **不在 Rust 中执行 glob 匹配**，也**不返回 `metadata.skipped`**；精确 glob 匹配、`excludeDirs`、`respectGitignore`、`statSync` 与 `realpath` 复核均在 JS（`src/filter.js`）完成。
- **`http` 与 `es`（单次请求）**：仅按 `offset = 0` 请求一次 `computeBackendFetchCount(limit)` 条，无分页循环。
  - `http` 响应体上限 32 MiB；拒绝 HTTP 401/403（不发送凭据）与重定向（`redirect: "error"`）。
  - `es` 退出码 `0` 为成功、`9`（无结果）按空结果处理；退出码 `7`/`8` 表示 Everything IPC 不可用或返回异常。

### `native` 遍历与回退细节

- **`native`**：使用 Win32 `GetFileInformationByHandleEx`（`FileFullDirectoryInfo`），打开目录时附带 `FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT`。重解析点（符号链接/联接点）静默跳过（不计入 `skipped`）；非法 UTF-16 名称、损坏目录记录与无权限/打开失败的目录计入 `skipped`（输出为 `metadata.skipped`）。`limit > 1` 时最多 4 个 scoped 线程经有界通道（容量 8）并发枚举顶层子树，因此顺序不确定。匹配、`excludeDirs` 与根目录 `.gitignore` 在 Rust 中执行；JS 仍独立复核 `realpath`、边界、`statSync` 与去重。
- **回退策略**：
  - `"builtin"`（默认）：直接调用替换前捕获的原内置 `execute` 引用，配合 `AsyncLocalStorage` 与 `SELF_EXECUTE` 符号防止递归。若原内置函数不可用或检测到重入，自动降级为 `fast-walk`。
  - `"fast-walk"`：迭代式 BFS（`src/walk.js`，每批 32 个 `fs.readdir`，目录项排序，不进入符号链接），超时为 `Math.max(timeoutMs, 1000)`，`collectLimit = Math.min(Math.max(limit * 8, limit + 50), 5000)`。
  - `"error"`：直接抛出后端错误原因。

## 权限与工作区边界

`src/executor.js` 中以下检查均在后端/回退 `try/catch` **之外**执行：

1. 校验 `pattern`（非空字符串）、`limit`（有限非负数，截断至 `maxResults`）与 `path`（支持 `file://` 转本地路径；拒绝其他长度 > 1 的 URI scheme 以及 `C:foo` 类盘符相对路径；目标必须存在且为目录）。
2. 默认 `allowExternalPaths: false` 时，`path` 的 `realpath` 若超出 `workspaceReal` 直接抛错。
3. 当 `ctx.permission.assert` 可用且 `toolCtx.sessionID` 为非空字符串时，`glob` 断言 `action: "glob"`、`resources: [pattern]`。`everything_search` 会先断言 `action: "everything_search"`、`resources: [searchReal]`（`save: [searchReal]`），再断言 `action: "glob"`（`resources: ["**"]`）。两工具在启用 `allowExternalPaths: true` 且 `path` 位于工作区外时，都会按真实目录额外断言 `action: "external_directory"`、`resources: [searchReal]`（`save: [searchReal]`）。若缺少非空 `sessionID` 或宿主 `ctx.permission.assert`，外部路径搜索（以及工作区内的所有 `everything_search` 调用）会直接抛错；权限拒绝直接抛错。
4. 非法 glob 模式（`GlobPatternError`）直接抛错。
5. 所有后端返回的候选均须经过 `src/filter.js`：位于 `searchRoot` 内（非其自身）、默认位于 `workspaceDir` 内、通过 `fs.statSync` 存在性检查，并以 `safeRealpath` 对 `searchReal` 及（默认）`workspaceReal` 二次校验，防止符号链接/联接点逃逸。

`excludeDirs` 与 `respectGitignore` 仅作用于 `native`、`ipc`、`http`、`es`、`fast-walk`，**不影响 `builtin` 回退**。

## 已知限制

- **仅 Windows**：不支持 Linux 或 macOS（`"os": ["win32"]`）。
- **Everything 索引延迟**：`ipc`、`http`、`es` 查询 Everything 索引，刚写入且尚未入库的文件可能缺失；已删除文件会在本地通过 `fs.statSync` 过滤。`fallback: "builtin"` 仅在后端*失败*时触发，不是实时性开关。需要实时结果请使用 `"backend": "native"`。
- **IPC 窗口要求**：`ipc` 需要 Everything 主程序窗口（`EVERYTHING_TASKBAR_NOTIFICATION`）；仅运行 `-svc` 服务而无客户端窗口时无法响应 `ipc` 查询。
- **仅根目录 `.gitignore`**：`respectGitignore` 仅解析 `<searchRoot>/.gitignore` 的基础规则（`<= 256 KiB`），不支持嵌套 `.gitignore`、`.git/info/exclude` 与全局 gitignore。
- **大候选集与截断**：`http` 与 `es` 仅做一次过采样请求（`fetchCount` 上限 `20000`），严格过滤时可能返回保守的 `metadata.truncated: true`。`http` 响应体上限 32 MiB；`es`/`native`/`ipc` 的 stdout（及 JS 侧 IPC 累积结果）受 `maxOutputBytes` 限制。
- **Native 请求边界**：`native/src/main.rs` 要求单行请求 JSON `< 4 MiB`、`limit` `1..=100000`、`maxDepth` `1..=1024`、`patterns` `1..=256`、`rules` `<= 4096`（每条规则展开后 `<= 256` 个模式，总字节 `<= 256 KiB`）。辅助进程单行 stdout 上限 `65536` 字符。
- **Native 顺序与重解析点**：`native` 输出无序，且静默跳过重解析点。

## 工作原理（简述）

1. 校验工具参数（`glob`，或经 `createSelection` 校验 `everything_search`），解析 `searchRoot`/`searchReal` 并检查工作区边界。
2. 断言权限（`glob`；`everything_search` 额外断言 `everything_search`；工作区外按 `searchReal` 额外断言 `external_directory`），失败直接抛错。
3. `glob` 路由至 `native` 或 `runEverythingStage`（`ipc` / `http` / `es` / `auto`，支持 `probeCacheMs` 与共享 `timeoutMs` 预算）；`everything_search` 直接调用 `runOneBackend("ipc", ...)`，不走 `glob` fallback。`ipc` 与 `native` 共用 4 并发 / 64 队列与 1.5 秒空闲 Rust 进程。
4. 在 `src/filter.js` 中统一过滤与格式化（边界、`realpath`、`statSync`、去重；非 `native` 后端同时执行精确 glob 匹配、`excludeDirs`、`respectGitignore`；`everything_search` 通过 `selection` 有界最大堆跨页排序）。
5. `glob` 后端失败（且调用方未取消）时执行 `fallback`（`builtin`、`fast-walk` 或 `error`）。两个工具均经 `createMeter()` 包装，附加 `count`、`elapsedMs`、`fallback` 与 `stats`。

## 命令与测试

所有脚本定义于 `package.json`：

```bash
npm test                            # node --test test/*.test.js（单元测试，无需 Rust）
npm run build:native                # node scripts/cargo.mjs build（cargo build --release --locked）
npm run test:native                 # build:native + cargo test --locked + node --test test/native*.test.js
npm run bench:native                # 仅跑基准（需先构建）：对比 Rust native 与 JS fast-walk
                                    #   可选参数：[dirs]（默认 100 目录 x 100 文件 = 10,000 文件，上限 1000）
npm run bench:ipc                   # 仅跑基准（需先构建，且需运行 Everything 与 es.exe）：
                                    #   对比 Rust ipc 与 es.exe 检索 native/src（*.rs），各 10 轮
                                    #   可选参数：[esPath]（默认 "es.exe"）
npm run test:isolated               # 隔离环境真实 OpenCode Server 集成测试（mock HTTP/es + 若已构建含 native）
npm run test:isolated -- --live-ipc # 在上述基础上追加真实 rust-ipc 场景（backend: "auto"，
                                    #   fallback: "error"，断言 metadata.backend === "ipc" 且 count === 2）
```

- `npm run bench:native` 与 `npm run bench:ipc` **不会**自动构建 Rust 二进制，请先执行 `npm run build:native`。两者都会校验对比后端的排序结果集完全一致，并输出 `firstMs`、`medianMs`、`maxMs`。
- `npm run test:isolated` 并非开箱即用：`scripts/test-isolated-server.mjs` 硬编码了本机 OpenCode Server 运行时路径（`serve.mjs` / `OpenCode.exe`）。在其他机器运行前请先检查并调整这些路径。附加 `--live-ipc` 还需已构建 Rust 二进制且 Everything 主程序正在运行。

## 相关文档

- [AGENT-SETUP.md](./AGENT-SETUP.md) — 面向另一个 Agent 的安装指南、可复制提示词与排障速查（Windows：`ipc`、`native`、`es`、`http`）
- [CONTRIBUTION.md](./CONTRIBUTION.md) | [CONTRIBUTION.zh-CN.md](./CONTRIBUTION.zh-CN.md) — 贡献指南、核心底线与 PR 流程

## 许可证

[MIT](./LICENSE)
