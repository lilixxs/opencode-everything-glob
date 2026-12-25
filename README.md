# opencode-everything-glob

**English** | [简体中文](./README.zh-CN.md)

An OpenCode V2 plugin (`0.1.0`) that replaces the built-in `glob` tool implementation with an Everything index backend (`ipc`, `http`, or `es`) or a local Rust traversal backend (`native`), while leaving the native `grep` tool untouched.

- Pure ESM JavaScript (`"type": "module"`) with **zero npm runtime dependencies** (Node built-in `node:` modules only).
- Node.js **`>= 22.18.0`**.
- **Windows only** (`"os": ["win32"]` in `package.json`).
- The `ipc` and `native` backends share a single Rust binary (`native/target/release/everything-glob.exe`) built from source on the target machine; it is **not** shipped prebuilt and has no npm dependencies.
- When a backend fails or is unavailable, `glob` falls back according to `fallback` (default `"builtin"`).

## What it does / does not do

**What it does**

- Replaces only `glob`'s `execute` via `ctx.tool.transform` → `editor.update("glob", ...)`, preserving the built-in `input`/`output` schemas, `description`, and setting `codemode: false`. Falls back to `editor.add` only if `editor.update` is unavailable or `glob` does not exist yet.
- Runs input validation, workspace boundary checks, and `ctx.permission.assert` **before** entering the backend/fallback block. Permission denials, disallowed external paths, invalid arguments, and invalid glob syntax throw directly — **never triggering fallback and never bypassing permissions**.
- Supports four concrete backends (`ipc`, `native`, `http`, `es`) plus `auto`, and three fallback strategies (`builtin`, `fast-walk`, `error`).

**What it does not do**

- **Does not touch `grep`**: it is never registered, overridden, or wrapped.
- Does not change the native `glob` parameter/output schema seen by the model.
- Does not read, store, or transmit credentials (the HTTP backend does not support authentication).
- Does not modify Everything settings, install background services, write disk indexes, or cache search results.
- Does not download binaries at runtime; Rust crates (`serde`, `serde_json`, and `windows-sys` on Windows) are fetched by Cargo at build time only.
- Does not follow symbolic links, junctions, or reparse points during `native` or `fast-walk` traversal.
- Does not guarantee sorted output order in `native` mode (top-level subtrees may be enumerated concurrently).

## Prerequisites & building from source

The plugin loads even without Everything or a Rust binary (relying on `fallback`). To enable a backend:

### Rust binary (required for `ipc` and `native`)

1. Windows (`win32`), Node.js `>= 22.18.0`.
2. **Rust stable `>= 1.85`**, **Cargo**, and a Windows linker (Visual Studio Build Tools with C++ desktop development for MSVC, or the GNU toolchain).
3. Build from source in the repository root:

   ```bash
   npm run build:native
   ```

   This runs `node scripts/cargo.mjs build`, which executes `cargo build --release --locked --target-dir target` in `native/` and produces `native/target/release/everything-glob.exe`. If `cargo` is not on `PATH` (`ENOENT`), `scripts/cargo.mjs` falls back to `%CARGO_HOME%\bin\cargo.exe` (or `~/.cargo/bin/cargo.exe`).

4. Build facts:
   - `native/Cargo.toml` uses Rust `edition = "2021"`, `rust-version = "1.85"`, `publish = false`, and compile-time dependencies `serde`, `serde_json`, and (on Windows) `windows-sys` (`0.59`). The glob matcher (`native/src/matcher.rs`) uses only `std`.
   - `native/target/` is git-ignored and no prebuilt binary is shipped; every clone builds locally.
   - The executable path is fixed relative to `src/backends/native.js` (`../../native/target/release/everything-glob.exe`) and is not configurable.
   - Both `ipc` and `native` share one line-protocol helper per loaded plugin module: one JSON request per line on stdin, stdout emits `/`-separated relative path JSON strings followed by `{"truncated":bool,"skipped":N}`. At most **1 idle worker** is kept for **1.5 s** (unref'd timer; stdin closes on expiry so the worker exits on EOF). Across workspaces in the same loaded plugin module, at most **4 concurrent queries** run against the binary and up to **64** more wait in a queue (wait time counts toward `timeoutMs`).

### Everything index (required for `ipc`, `es`, and `http`)

Install and run [Everything](https://www.voidtools.com/) (1.4 or 1.5) on Windows, then pick a transport:

- **`ipc` (no `es.exe`, no HTTP Server)**: build the Rust binary above and keep the **Everything main application** running (a service-only `-svc` instance does not create the `EVERYTHING_TASKBAR_NOTIFICATION` window that `WM_COPYDATA` targets). Use `esInstance` for a named instance.
- **`es` (no Rust build needed)**: download `es.exe` from voidtools, place it locally (e.g. `C:\path\to\es\es.exe`) or on `PATH`, and keep the Everything GUI client running.
- **`http` (no Rust build needed)**: enable Everything HTTP Server (built into 1.4; separate official plugin on 1.5) under Tools → Options → HTTP Server. Bind to `127.0.0.1` only. This plugin sends no credentials.

## Installation & configuration

```bash
git clone https://github.com/lilixxs/opencode-everything-glob.git
```

Add the plugin to `plugins` in your OpenCode config file (e.g. `opencode.json`). Using an absolute path avoids triggering an npm install. Replace `C:\\path\\to\\opencode-everything-glob` with your local clone path (escape backslashes as `\\` in JSON).

### `ipc` (explicit Everything IPC, recommended after building Rust)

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

### `auto` (default when `options` is omitted)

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

Do not explicitly set `httpUrl`, `esPath`, `esInstance`, or `esArgsPrefix` if you want `auto` to try `ipc` first (see [Backend behavior & `auto` conditions](#backend-behavior--auto-conditions)).

### `native` (local Rust traversal, no Everything required)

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

### `es` (`es.exe`, no Rust build required)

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

### `http` (Everything HTTP Server, no Rust build required)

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

- `package` may also point directly to `index.js`, or be written as a plain directory string to use all defaults.
- Restart or reload OpenCode after editing the configuration.

## Configuration reference (`options`)

Defaults come from `DEFAULTS` in `src/config.js`. Precedence: `options` > environment variables > defaults. Invalid values fall back to defaults and emit warnings to stderr without throwing.

| Option | Type | Default | Description |
|---|---|---|---|
| `backend` | `"auto" \| "ipc" \| "native" \| "http" \| "es"` | `"auto"` | Search backend mode. See [Backend behavior & `auto` conditions](#backend-behavior--auto-conditions) |
| `httpUrl` | `string` | `"http://127.0.0.1:8080"` | Everything HTTP Server URL; `http:`/`https:` only, no embedded username/password. Normalized via `new URL(...).toString()` |
| `esPath` | `string` | `"es.exe"` | Path to `es.exe` (absolute path recommended if not on `PATH`) |
| `esInstance` | `string` | `""` | Everything named instance. Empty targets the default instance. Non-empty passes `-instance <name>` to `es.exe` and targets window class `EVERYTHING_TASKBAR_NOTIFICATION_(<name>)` for `ipc` |
| `fallback` | `"builtin" \| "fast-walk" \| "error"` | `"builtin"` | Strategy on backend failure: delegate to original built-in `glob`, run iterative BFS `fast-walk`, or throw |
| `maxResults` | int (`1`–`100000`) | `100` | Default result limit and hard cap on `input.limit` |
| `timeoutMs` | int (`50`–`120000`) | `5000` | Total timeout budget (ms) for the backend stage; shared across attempts in `auto` and includes queue wait time for `ipc`/`native` |
| `maxOutputBytes` | int (`1024`–`67108864`) | `4194304` (4 MiB) | Max stdout bytes for `es`, `native`, and `ipc` subprocesses; also caps retained IPC output bytes in JS |
| `probeCacheMs` | int (`0`–`600000`) | `30000` | Duration (ms) to cache the winning backend in `auto` mode (`ipc` / `http` / `es`). Invalidated immediately on failure; `0` disables caching. Not used for explicit `native` |
| `allowExternalPaths` | `boolean` | `false` | Allow `path` outside the workspace (still requires `external_directory` permission assertion and confines results to `path`) |
| `excludeDirs` | `string[]` | `["node_modules", ".git", "dist", "build"]` | Excluded directory names; directories explicitly named as literal segments in the pattern are exempt (e.g. `dist/**/*.js`). Pass `[]` to disable. Applies to `native`, `ipc`, `http`, `es`, and `fast-walk` (not `builtin`) |
| `respectGitignore` | `boolean` | `false` | Apply basic rules from `<searchRoot>/.gitignore` (regular file `<= 256 KiB` only). Nested `.gitignore`, `.git/info/exclude`, and global gitignore are not supported |
| `caseSensitive` | `boolean` | `false` on `win32` (`true` elsewhere) | Case sensitivity for local glob matching (`compileGlob` / Rust `Matcher`) |
| `maxDepth` | int (`1`–`1024`) | `64` | Maximum traversal depth for `native` and `fast-walk` |
| `debug` | `boolean` | `false` | Log every fallback reason to stderr (otherwise deduplicated by `backend\|fallback\|reason` prefix). Never prints credentials |
| `esArgsPrefix` | `string[]` | `[]` | Testing/wrapper only: prepended to `es.exe` arguments (e.g. running a Node mock via `esPath`). Do not set in normal use |
| `selfTest` | `object` | disabled | Testing only: enables startup self-test report and temporary RPC `/api/rpc/opencode-everything-glob/selftest`. Fields: `outFile` (required), `pattern` (default `"**/*.ts"`), `fixtureRel` (default `""`) |

### Environment variables (`options` takes precedence)

| Environment variable | Maps to |
|---|---|
| `OPENCODE_EVERYTHING_GLOB_BACKEND` | `backend` (`auto` / `ipc` / `native` / `http` / `es`) |
| `OPENCODE_EVERYTHING_GLOB_HTTP_URL` | `httpUrl` |
| `OPENCODE_EVERYTHING_GLOB_ES_PATH` | `esPath` |
| `OPENCODE_EVERYTHING_GLOB_ES_INSTANCE` | `esInstance` |
| `OPENCODE_EVERYTHING_GLOB_FALLBACK` | `fallback` |
| `OPENCODE_EVERYTHING_GLOB_MAX_RESULTS` | `maxResults` |
| `OPENCODE_EVERYTHING_GLOB_TIMEOUT_MS` | `timeoutMs` |
| `OPENCODE_EVERYTHING_GLOB_DEBUG` (when `"1"`) | `debug` |

### Tool call parameters (unchanged from native `glob`)

| Parameter | Type | Description |
|---|---|---|
| `pattern` | `string` (required) | Glob pattern (e.g. `**/*.ts`, `src/**/*.{ts,tsx}`) |
| `path` | `string` (optional) | Search directory (default `"."`, workspace root) |
| `hidden` | `boolean` (optional) | Include dot-prefixed files/directories (default `false`) |
| `limit` | `number` (optional) | Max results for this call; floored and clamped to `maxResults` (`0` returns empty with `metadata.backend = "none"`) |

## Backend behavior & `auto` conditions

Check `metadata.backend` on the tool result: `"ipc"`, `"native"`, `"http"`, `"es"`, `"builtin"`, `"fast-walk"`, or `"none"` (when `limit === 0`). `metadata.truncated` indicates whether `limit` was reached or the backend reported more candidates. `metadata.skipped` is emitted only by `native`.

| Mode | Requires Rust binary | Requires Everything | Probe order / behavior | Fallback on failure |
|---|---|---|---|---|
| `ipc` | Yes | Yes (main app window, not `-svc` only) | Direct `WM_COPYDATA` (Everything SDK v1 Unicode) with pagination | Yes (per `fallback`) |
| `native` | Yes | No | Local Win32 streaming traversal (`GetFileInformationByHandleEx`), live filesystem | Yes (per `fallback`) |
| `http` | No | Yes (HTTP Server plugin) | Single `GET /?json=1&path_column=1...` request (no credentials, 32 MiB cap) | Yes (per `fallback`) |
| `es` | No | Yes (GUI client) | Single `es.exe` spawn (`shell: false`, `-argv -cp 65001 -txt ...`) | Yes (per `fallback`) |
| `auto` | For `ipc` only | Yes | **Never tries `native`.** See condition below | Yes (per `fallback`) |

### `auto` selection rule

From `src/executor.js`:

1. `configured` is `true` if any of these hold: `esPath !== "es.exe"`, `esArgsPrefix.length > 0`, non-empty `esInstance`, or `httpUrl !== "http://127.0.0.1:8080"`.
2. If `!configured && nativeAvailable()`, `auto` tries `["ipc", "http", "es"]`.
3. Otherwise, `auto` tries `["http", "es"]` (no `ipc` attempt).
4. If a cached backend from `probeCacheMs` is still valid and present in the candidate list, it is tried first. Success updates the cache; failure clears it immediately. All attempts share one `timeoutMs` budget (each attempt receives at least `50 ms` up to the remaining budget).

> **Note on `httpUrl` in `auto` mode**: `src/config.js` normalizes any explicitly supplied `httpUrl` via `new URL(String(raw.httpUrl)).toString()`, which turns `"http://127.0.0.1:8080"` into `"http://127.0.0.1:8080/"`. Explicitly setting `"httpUrl"` — even to the default address — therefore makes `cfg.httpUrl !== "http://127.0.0.1:8080"` and causes `auto` to skip `ipc`. Omit `httpUrl` (or set `"backend": "ipc"`) to use IPC.

### Pagination (`ipc` vs `http`/`es`)

- **`ipc` (paginated)**: computes `fetchCount = Math.min(Math.max(limit * 4, 100), 20_000)` (`computeBackendFetchCount`). Requests pages starting at `offset = 0` and `size = Math.min(fetchCount, 1024)`, doubling `size` up to `1024` per page. Note that the Rust binary accepts IPC page limits up to `20000`, while JS requests at most `1024` per page.
  - Only matched entries (`entries`, `seen`) and the current page are retained in memory; `retainedBytes` (`Buffer.byteLength(path) + 1` per entry) throws if it exceeds `maxOutputBytes`.
  - When `pattern` has no `{`, `}`, or `\`, `buildEverythingQuery(..., true)` narrows the Everything scope path using safe leading literal directory segments.
  - Advances `offset += page.items.length + page.skipped` (so entries skipped by Rust for being outside `root` or having non-normal components do not stall pagination). Stops when `limit` matches are collected or the Everything reply indicates no more items (`!page.truncated`). Throws if `consumed === 0` or `consumed > size`.
  - `ipc` does **not** run glob matching in Rust and does **not** return `metadata.skipped`; exact glob matching, `excludeDirs`, `respectGitignore`, `statSync`, and `realpath` validation all happen in JS (`src/filter.js`).
- **`http` and `es` (single request)**: request `fetchCount = computeBackendFetchCount(limit)` items with `offset = 0` once, with no pagination loop.
  - `http` caps response bodies at 32 MiB and rejects HTTP 401/403 (no credentials sent) and redirects (`redirect: "error"`).
  - `es` treats exit code `0` as success and `9` (no results) as empty; exit codes `7`/`8` indicate Everything IPC is unavailable or returned an invalid reply.

### `native` traversal & `fallback` details

- **`native`**: enumerates via Win32 `GetFileInformationByHandleEx` (`FileFullDirectoryInfo`) with `FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT`. Reparse points (symlinks/junctions) are skipped silently (not counted in `skipped`). Invalid UTF-16 names, malformed directory entries, and unreadable directories are counted in `skipped` (exposed as `metadata.skipped`). When `limit > 1`, up to 4 scoped worker threads enumerate top-level subtrees over a bounded channel (capacity 8), so order is non-deterministic. Matching, `excludeDirs`, and root `.gitignore` run in Rust; JS still re-validates `realpath`, containment, `statSync`, and deduplication.
- **Fallback**:
  - `"builtin"` (default): calls the original built-in `execute` reference captured before replacement, guarded by `AsyncLocalStorage` and a `SELF_EXECUTE` symbol so it never recurses. If the original function is unavailable or re-entrant, degrades to `fast-walk`.
  - `"fast-walk"`: iterative BFS (`src/walk.js`, batches of 32 `fs.readdir`, sorted entries, no symlink descent), timeout `Math.max(timeoutMs, 1000)`, `collectLimit = Math.min(Math.max(limit * 8, limit + 50), 5000)`.
  - `"error"`: throws directly with the backend failure reason.

## Permissions & workspace boundaries

In `src/executor.js`, the following checks execute **outside** the backend/fallback `try/catch`:

1. `pattern` (non-empty string), `limit` (finite non-negative number, clamped to `maxResults`), and `path` validation (`file://` converted via `fileURLToPath`; other multi-char URI schemes and drive-relative paths like `C:foo` are rejected; resolved path must exist and be a directory).
2. With `allowExternalPaths: false` (default), a `path` whose `realpath` resolves outside `workspaceReal` throws immediately.
3. When `ctx.permission.assert` is available and `toolCtx.sessionID` is a non-empty string, asserts `action: "glob"` with `resources: [pattern]`. If `path` is outside the workspace (when `allowExternalPaths: true`), additionally asserts `action: "external_directory"` with `resources: [searchRoot]`. Any denial throws immediately.
4. Invalid glob patterns (`GlobPatternError`) throw directly.
5. Every candidate returned by any backend must pass `src/filter.js`: inside `searchRoot` (not `searchRoot` itself), inside `workspaceDir` (unless `allowExternalPaths: true`), `fs.statSync` existence check, and `safeRealpath` containment check against both `searchReal` and (by default) `workspaceReal` to block symlink/junction escapes.

`excludeDirs` and `respectGitignore` apply to `native`, `ipc`, `http`, `es`, and `fast-walk` — **not** to the `builtin` fallback.

## Known limitations

- **Windows only**: no Linux or macOS support (`"os": ["win32"]`).
- **Everything index latency**: `ipc`, `http`, and `es` query Everything's index, so brand-new unindexed files may be absent; recently deleted files are filtered out locally by `fs.statSync`. `fallback: "builtin"` triggers only on backend failure, not staleness. Use `"backend": "native"` for live filesystem results.
- **Everything IPC window requirement**: `ipc` needs the Everything main application window (`EVERYTHING_TASKBAR_NOTIFICATION`); a service-only (`-svc`) install without the client window cannot serve `ipc` queries.
- **Root-only `.gitignore`**: `respectGitignore` supports only basic rules from `<searchRoot>/.gitignore` (`<= 256 KiB`). Nested `.gitignore`, `.git/info/exclude`, and global gitignore are unsupported.
- **Large candidate sets**: `http` and `es` do a single oversampled query (`fetchCount` up to `20000`) and may return conservative truncation (`metadata.truncated: true`) when strict filters eliminate many candidates. `http` bodies are capped at 32 MiB; `es`/`native`/`ipc` stdout is capped at `maxOutputBytes` (and IPC retained results in JS are also capped at `maxOutputBytes`).
- **Native request limits**: `native/src/main.rs` requires request JSON line `< 4 MiB`, `limit` `1..=100000`, `maxDepth` `1..=1024`, `patterns` `1..=256`, `rules` `<= 4096` (each rule `<= 256` expanded patterns, total rule bytes `<= 256 KiB`). Individual stdout lines from the helper are capped at `65536` chars.
- **Native order & reparse points**: `native` output is unsorted and skips reparse points silently.

## How it works (briefly)

1. Validate `pattern`, `path`, and `limit`; resolve `searchRoot`/`searchReal` and enforce workspace boundaries.
2. Assert `action: "glob"` (plus `external_directory` for external paths). Failures throw directly.
3. Dispatch to `native`, or `runEverythingStage` (`ipc` / `http` / `es` / `auto` with `probeCacheMs` and shared `timeoutMs` budget). `ipc` and `native` share the 4-concurrent / 64-queue gate and 1.5 s idle Rust worker.
4. Filter and format candidates in `src/filter.js` (scope, `realpath` check, `statSync`, deduplication; plus exact glob matching, `excludeDirs`, and `respectGitignore` for non-`native` backends).
5. On backend failure (unless caller aborted), execute `fallback` (`builtin`, `fast-walk`, or `error`).

## Commands & testing

All scripts are defined in `package.json`:

```bash
npm test                            # node --test test/*.test.js (unit tests; Rust not required)
npm run build:native                # node scripts/cargo.mjs build (cargo build --release --locked)
npm run test:native                 # build:native + cargo test --locked + node --test test/native*.test.js
npm run bench:native                # benchmark only (build first): compares Rust native vs JS fast-walk
                                    #   optional arg: [dirs] (default 100 dirs x 100 files = 10,000 files, max 1000)
npm run bench:ipc                   # benchmark only (build first, Everything + es.exe required):
                                    #   compares Rust ipc vs es.exe over native/src (*.rs), 10 rounds each
                                    #   optional arg: [esPath] (default "es.exe")
npm run test:isolated               # isolated real OpenCode Server tests (mock HTTP/es + native if built)
npm run test:isolated -- --live-ipc # same isolated suite plus live rust-ipc scenario (backend: "auto",
                                    #   fallback: "error", expects metadata.backend === "ipc" and count === 2)
```

- `npm run bench:native` and `npm run bench:ipc` do **not** compile the Rust binary; run `npm run build:native` first. Both verify that compared backends produce the exact same sorted match set and print `firstMs`, `medianMs`, and `maxMs`.
- `npm run test:isolated` is not portable out of the box: `scripts/test-isolated-server.mjs` hardcodes local Windows paths to an OpenCode Server runtime (`serve.mjs` / `OpenCode.exe`). Review and adjust those paths before running it on another machine. Passing `--live-ipc` additionally requires a built Rust binary and a live running Everything main application.

## Related docs

- [AGENT-SETUP.md](./AGENT-SETUP.md) (Chinese) — agent setup guide, copy-paste prompt, and troubleshooting for Windows (`ipc`, `native`, `es`, `http`)
- [CONTRIBUTION.md](./CONTRIBUTION.md) | [CONTRIBUTION.zh-CN.md](./CONTRIBUTION.zh-CN.md) — contribution guide, ground rules, and PR process

## License

[MIT](./LICENSE)
