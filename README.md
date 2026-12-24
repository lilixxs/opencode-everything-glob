# opencode-everything-glob

**English** | [简体中文](./README.zh-CN.md)

An OpenCode plugin that replaces the built-in `glob` implementation with an Everything index backend or a local Rust traversal backend — with the native `grep` fully preserved.

- The plugin runtime is pure ESM JavaScript with **zero npm runtime dependencies** (only Node built-in `node:` modules). The optional `native` and `ipc` backends are two modes of the same Rust binary built from source; it has **no npm dependencies** either.
- Node.js **>= 22.18**.
- Platform support: **Windows only.**
  - **Everything backends** (`ipc` / `http` / `es`) require Everything, which is a Windows application. `ipc` and `native` additionally require the Rust binary built from source (Windows only, see below).
  - If no backend is available or the native binary is missing, the plugin falls back automatically per the `fallback` option (default `builtin`), so `glob` keeps working.

## What it does / does not do

**What it does**

- Replaces only the `execute` of the `glob` tool: it is overridden in place via `editor.update("glob", ...)` from `ctx.tool.transform`; the built-in `input`/`output` schemas, `description`, and `codemode: false` are preserved.
- Every call first runs `ctx.permission.assert({ action: "glob", resources: [pattern], ... })`, consistent with native `glob` semantics; a `path` outside the workspace additionally asserts `action: "external_directory"`.
- Permission denials, out-of-workspace paths, and invalid arguments throw directly — **fallback is never triggered and permissions are never bypassed**.
- Four search backends: `ipc` (direct Everything IPC via `WM_COPYDATA`, through the Rust binary), `http` (Everything HTTP Server), `es` (`es.exe`) and `native` (local streaming Rust traversal). On failure, the plugin falls back according to the `fallback` option (default `builtin`: delegates to the original built-in implementation captured before replacement; no recursion).

**What it does not do**

- **It does not touch `grep`**: `grep` is not registered, overridden, or modified.
- It does not modify the native `glob` schema; the parameters and return shape the model sees are identical to the native ones.
- It does not read or store any credentials; the HTTP backend does not support or configure username/password.
- It does not modify any Everything settings. The `native` and `ipc` backends are served by one small Rust helper managed per loaded plugin module: one request per line on stdin, up to one idle worker kept for at most 1.5 s after the last query (stdin closed → it exits), no background service, no cached files or results, no index (the `ipc` mode reads the running Everything's index, it does not maintain one). The plugin downloads nothing at runtime. Building the binary from source fetches Rust crates via Cargo at build time only (`serde`, `serde_json`, plus `windows-sys`); the glob matcher itself is implemented with the Rust standard library.
- The `native` backend never follows symbolic links, junctions or reparse points, and skips non-UTF-8 file names; such entries are counted in `metadata.skipped` (links are skipped silently).
- The `native` backend emits paths in filesystem order (unsorted). If you need sorted output you must sort it yourself downstream.

## Prerequisites

The plugin loads without any backend installed; pick one of the two routes (or configure one and let `auto` decide), or install neither and rely on the fallback. Both routes require Windows.

### Route A — Everything index (Windows)

1. **Windows**, with [Everything](https://www.voidtools.com/) installed and running (1.4 or 1.5).
2. Pick how the plugin talks to Everything (or configure several and let `auto` choose):
   - **IPC via the Rust binary (`ipc` backend)**: run `npm run build:native` first (see Route B step 2). The plugin queries the running Everything instance directly via `WM_COPYDATA` (Everything SDK v1) — no `es.exe`, no HTTP Server, and no changes to Everything's settings. The Everything main application must be running (a service-only `-svc` instance does not create the window the plugin talks to). `esInstance` optionally selects a named instance.
   - **`es.exe` (recommended if you don't want to build anything)**: download the ES command-line tool from the official voidtools site and place it in a local directory, e.g. `C:\tools\es\es.exe`. Make sure the Everything GUI client is running (`es.exe` communicates with the client over IPC).
   - **Everything HTTP Server**: built-in HTTP Server plugin in Everything 1.4; on 1.5 you need to install the official HTTP Server plugin separately and enable it under Tools → Options → HTTP Server. Bind to `127.0.0.1` only.
3. If none is available: the plugin loads without errors and `glob` automatically falls back to the native implementation (default `builtin`).

### Route B — native Rust backend (Windows)

No Everything installation is required. The backend is built from source on the machine that runs it:

1. **Windows**, with **Rust stable >= 1.85**, **Cargo**, and a linker:
   - Visual Studio Build Tools (MSVC) with "Desktop development with C++"; the GNU toolchain (`stable-x86_64-pc-windows-gnu`) also works
2. Build:

   ```bash
   npm run build:native
   ```

   This runs `cargo build --release --locked --manifest-path native/Cargo.toml` and produces `native\target\release\everything-glob.exe`. The same binary serves both the `native` backend (local traversal) and the `ipc` backend (Everything IPC).

3. Rust compile-time dependencies are `serde` and `serde_json`, plus `windows-sys` (direct Win32 directory enumeration and IPC); the glob matcher is implemented with the Rust standard library. The npm package has **no runtime dependencies**; the native binary is **not shipped prebuilt** and `native/target/` is git-ignored — every clone builds its own binary. The binary path is fixed relative to the package (`src/backends/native.js`) and is intentionally not configurable, so a config file cannot point the plugin at an arbitrary executable.
4. Optional: `npm run test:native` — builds the binary first (`npm run build:native`), then runs `cargo test --locked --manifest-path native/Cargo.toml` and `node --test test/native*.test.js`.

`opencode-everything-glob` itself still manages no long-running service. The binary speaks a line protocol serving both backends: one JSON request per line on stdin, and the response ends with a trailer line `{"truncated":bool,"skipped":N}` marking the end of that response. The plugin keeps **at most one idle worker process per loaded plugin module** and reuses it for the next query — including queries from the `ipc` backend; if no query arrives within **1.5 seconds**, the worker's stdin is closed and it exits on its own. All other spawns are one-shot and exit after their request. On timeout or cancellation the child is killed. File and result data are never cached, and the plugin keeps no index and no background tray process or open port.

## Installation & configuration

```bash
git clone https://github.com/lilixxs/opencode-everything-glob.git
```

Add this plugin to the `plugins` array in your OpenCode config file (e.g. `opencode.json`). Referencing an **absolute path** will not trigger an npm install:

Everything route (Windows):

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

- The example above explicitly sets `"backend": "es"` (recommended when `es.exe` is available); the default in `src/config.js` is `"auto"`. `esInstance: ""` means the default instance is used.

Native route (after `npm run build:native`, Windows):

```json
{
  "plugins": [
    {
      "package": "C:\\path\\to\\opencode-everything-glob",
      "options": {
        "backend": "native"
      }
    }
  ]
}
```

Everything IPC route (after `npm run build:native`, with Everything running):

```json
{
  "plugins": [
    {
      "package": "C:\\path\\to\\opencode-everything-glob",
      "options": {
        "backend": "ipc",
        "esInstance": ""
      }
    }
  ]
}
```

Or simply build the binary and keep the default `"auto"`: with no Everything index option explicitly configured (`httpUrl` / `esPath` / `esInstance` / `esArgsPrefix`) and the binary present, `auto` tries `ipc` first, then `http`, then `es`. If any of those options is explicitly configured, or the binary is missing, `auto` tries only `http` then `es`.

- `package` may also be the absolute path of the entry file, e.g. `"C:\\tools\\opencode-everything-glob\\index.js"`.
- You can also just write the package directory as a string, `"C:\\tools\\opencode-everything-glob"`, in which case all-defaults are used.
- Restart/reload OpenCode after changing the configuration for it to take effect.

## Configuration options (`options`)

Defaults are authoritative in `src/config.js`; precedence: `options` > environment variables > defaults. Invalid values fall back to the default and print a warning to stderr; no error is thrown.

| Option | Type | Default | Description |
|---|---|---|---|
| `backend` | `"auto" \| "http" \| "es" \| "ipc" \| "native"` | `"auto"` | `http` uses only the HTTP backend; `es` uses only `es.exe`; `ipc` uses only the Everything IPC backend (direct `WM_COPYDATA` via the Rust binary; requires `npm run build:native` and a running Everything); `native` uses only the local Rust traversal (requires the same binary; never touches Everything); `auto`: if an Everything index is explicitly configured (non-default `httpUrl` / `esPath` / `esInstance` / `esArgsPrefix`), tries HTTP then ES (no IPC attempt); otherwise, when the Windows binary exists, tries `ipc` first, then HTTP, then ES; otherwise only HTTP then ES; a successful backend is cached (see `probeCacheMs`); all attempts share one `timeoutMs` budget; falls back per `fallback` on failure |
| `httpUrl` | `string` | `"http://127.0.0.1:8080"` | Everything HTTP Server address; only `http:`/`https:` are allowed, no embedded username/password. The default port 8080 is a placeholder — it must match the actual listening port |
| `esPath` | `string` | `"es.exe"` | Path to `es.exe`; an absolute path such as `C:\tools\es\es.exe` is recommended |
| `esInstance` | `string` | `""` | Everything instance name; when non-empty, `-instance <name>` is passed to `es.exe`, and the `ipc` backend targets the named instance's window (`EVERYTHING_TASKBAR_NOTIFICATION_(<name>)`) instead of the default one. Setting it also counts as explicitly configuring Everything for `auto` (see `backend`) |
| `fallback` | `"builtin" \| "fast-walk" \| "error"` | `"builtin"` | Fallback strategy when the selected backend fails: `builtin` delegates to the original built-in glob; `fast-walk` uses a built-in iterative BFS traversal; `error` throws directly |
| `maxResults` | int (1–100000) | `100` | Default return limit, and also the hard cap on a single response (`input.limit` is clamped to this value) |
| `timeoutMs` | int (50–120000) | `5000` | Total timeout budget for the backend phase (ms); under `auto`, the IPC/HTTP/ES attempts combined must not exceed this budget; also the deadline for the `native`/`ipc` subprocess, including time spent waiting in its queue |
| `maxOutputBytes` | int (1024–67108864) | `4194304` (4 MiB) | Max bytes of `es` mode stdout; the child process is killed and fallback kicks in once exceeded. Also caps the `native` and `ipc` subprocess stdout |
| `probeCacheMs` | int (0–600000) | `30000` | Milliseconds to cache the working backend in `auto` mode (applies to `ipc` / `http` / `es`; the explicit `native` backend is never cached); invalidated immediately on failure; `0` disables caching |
| `allowExternalPaths` | `boolean` | `false` | Whether `path` may point outside the workspace (still requires passing the `external_directory` permission assertion, and results are limited to within that `path`) |
| `excludeDirs` | `string[]` | `["node_modules", ".git", "dist", "build"]` | Directory names to exclude; a directory explicitly named in the pattern is exempt (e.g. `dist/**/*.js`). Pass `[]` to disable. Applies to native, Everything and `fast-walk` (not to the `builtin` fallback) |
| `respectGitignore` | `boolean` | `false` | Whether to apply the basic rules from the `.gitignore` at the search root (nested `.gitignore`, `.git/info/exclude`, and global gitignore are not supported). Applies to native, Everything and `fast-walk` |
| `caseSensitive` | `boolean` | `false` | Whether local exact matching is case-sensitive |
| `maxDepth` | int (1–1024) | `64` | Maximum traversal depth for `fast-walk` and `native` |
| `debug` | `boolean` | `false` | Log more detailed fallback logs to stderr (never prints credentials) |
| `esArgsPrefix` | `string[]` | `[]` | For tests/wrappers only: inserts a prefix before `es.exe` arguments (e.g. with `esPath: "node.exe"` to run a mock); end users should not set this |
| `selfTest` | `object` | not enabled | For testing only: a temporary self-test RPC is registered and a self-test JSON is written only after explicitly configured; no RPC is exposed in normal use. Fields: `outFile` (required, output path), `pattern` (default `"**/*.ts"`), `fixtureRel` (default `""`) |

### Environment variables (`options` takes precedence)

| Environment variable | Maps to |
|---|---|
| `OPENCODE_EVERYTHING_GLOB_BACKEND` | `backend` (accepts `auto` / `http` / `es` / `ipc` / `native`) |
| `OPENCODE_EVERYTHING_GLOB_HTTP_URL` | `httpUrl` |
| `OPENCODE_EVERYTHING_GLOB_ES_PATH` | `esPath` |
| `OPENCODE_EVERYTHING_GLOB_ES_INSTANCE` | `esInstance` |
| `OPENCODE_EVERYTHING_GLOB_FALLBACK` | `fallback` |
| `OPENCODE_EVERYTHING_GLOB_MAX_RESULTS` | `maxResults` |
| `OPENCODE_EVERYTHING_GLOB_TIMEOUT_MS` | `timeoutMs` |
| `OPENCODE_EVERYTHING_GLOB_DEBUG` (set to `"1"`) | `debug` |

### Tool call parameters (identical to native `glob`)

| Parameter | Type | Description |
|---|---|---|
| `pattern` | `string` (required) | Glob pattern, e.g. `**/*.ts`, `src/**/*.{ts,tsx}` |
| `path` | `string` (optional) | Search directory, default `"."` (workspace root). By default it may not resolve outside the workspace |
| `hidden` | `boolean` (optional) | Whether to include dot-prefixed hidden files/directories, default `false` |
| `limit` | `number` (optional) | Max results for this call, defaults to `maxResults` and is capped by it |

## Backend selection & FAQ

**Verifying which backend served a call**: inspect the tool result's `metadata.backend` — one of `"ipc"`, `"http"`, `"es"`, `"native"`, `"builtin"`, `"fast-walk"` (or `"none"` when `limit` is `0`). `metadata.truncated` indicates the `limit` was reached (or the backend reported more candidates available). `metadata.skipped` (entries skipped during traversal, e.g. unreadable directories, non-UTF-8 names) is reported only by the `native` backend.

**`auto` (default)**: if an Everything option is explicitly configured (non-default `httpUrl` / `esPath` / `esInstance` / `esArgsPrefix`), `auto` stays on the classic Everything path: it tries HTTP first, then `es.exe` (no IPC attempt), caches the working backend for `probeCacheMs` milliseconds, and the attempts together do not exceed `timeoutMs`. Otherwise — nothing Everything-related configured and `native/target/release/everything-glob.exe` exists (Windows) — `auto` tries `ipc` first, then HTTP, then `es`. If the binary is missing, it tries only HTTP then `es`. A successful attempt is cached for `probeCacheMs` (immediately invalidated on failure; set `0` to disable); the cached backend is tried first next time. If Everything fails over, the plugin falls back per `fallback`. (The explicit `native` backend never goes through this cache and never touches Everything.)

**`ipc` (explicit)**: set `"backend": "ipc"`. The plugin sends its Everything query straight to the running Everything instance via `WM_COPYDATA` (Everything SDK v1) from inside the Rust binary — no `es.exe`, no HTTP Server, and no changes to Everything's own settings. Requirements: Windows, Everything running (the main application whose `EVERYTHING_TASKBAR_NOTIFICATION` window receives the query — a service-only `-svc` install is not enough), and the binary built via `npm run build:native`. `esInstance` (optional) selects a named instance via `EVERYTHING_TASKBAR_NOTIFICATION_(<name>)`; empty means the default instance. The results are Everything index results — an index-based superset, with the same latency caveat as HTTP/ES — and the candidates are re-checked locally (exact glob match, scope, `realpath` re-validation) like every other backend. The `ipc` backend shares the Rust process, the 4-concurrent / 64-queued execution gate, the 1.5 s idle-worker reuse and the `maxOutputBytes` cap with the `native` backend. It does **not** glob-match in Rust; matching happens in JS. If the binary is missing, Everything is not running, or the query fails, the backend fails and `fallback` applies (the binary is never downloaded at runtime).

**`native` (explicit)**: always local traversal, never touches Everything. On failure (binary missing/corrupt, timeout, protocol error), the `fallback` strategy applies. Native results reflect the live filesystem at call time, unlike index-based backends.

**Only `es.exe` available**: set `"backend": "es"`. Make sure the Everything GUI is running, otherwise `es.exe` will report an IPC error (exit codes 7/8), and the plugin will then apply `fallback` handling.

**Only HTTP available**: set `"backend": "http"` and the correct `httpUrl`. This plugin never sends credentials: an Everything HTTP Server with authentication enabled will reject requests with 401/403. Do **not** remove or weaken authentication on the server just to make this plugin work. Bind the server to `127.0.0.1`, restrict access (firewall / loopback-only), disable file serving if you don't need it, and prefer the `es.exe`, `ipc` or `native` backends if you need authenticated access.

**`esInstance` is empty by default**: most machines have a single default Everything instance, and `es.exe` without `-instance` connects to the default one (`ipc` likewise targets the default instance). You only need to set it when multiple named Everything instances coexist on the same machine (e.g. the official build plus an Everything service bundled with third-party software), and the instance name must exactly match the instance name in the Everything configuration — a wrong name means it won't connect. Setting `esInstance` also makes `auto` treat Everything as explicitly configured (so it tries HTTP → ES, not IPC first). When in doubt, leave it empty.

**Index latency**: Everything is an index-based search, so newly written files that have not yet been indexed will not appear in HTTP/ES/IPC results; recently deleted files are filtered out by a local `fs.statSync` existence check. Setting `fallback: "builtin"` does **not** give you fresh results on demand — the fallback only engages when the selected backend *fails*; it is not a freshness switch. For up-to-date results use `"backend": "native"` (real-time local traversal, no index), or accept the index latency of Everything.

**Native traversal details**: output order is not guaranteed — on Windows (when `limit > 1`) up to **4 worker threads** enumerate the top-level subtrees concurrently (bounded channel, order not deterministic); otherwise entries stream in filesystem order. Symbolic links, junctions and other reparse points are never followed (skipped silently, not counted); names that are not valid UTF-8, contain `\`, or carry a drive-letter prefix are skipped and counted in `skipped`. The traversal stops at `maxDepth`, `limit`, `timeoutMs`, or `maxOutputBytes` (whichever hits first) and reports `truncated` when `limit` was hit; `excludeDirs`, `respectGitignore` and `hidden` are honored; `timeoutMs` expiry or cancellation kills the subprocess. Each query re-walks the filesystem — nothing is cached. Each loaded plugin module runs at most **4 queries against the binary concurrently** (shared by the `native` and `ipc` backends); up to 64 additional calls may wait in a queue, and the time spent waiting counts toward the caller's `timeoutMs` (a full queue or an exceeded timeout rejects the call, which then follows `fallback`). Every native result still passes the host-side `realpath` re-validation and scope checks in `src/filter.js` — the native backend never widens what is allowed.

**Permissions and workspace restrictions**: with `allowExternalPaths: false` (the default), a `path` that resolves outside the workspace errors out directly, and every candidate returned by any backend must lie within the resolved `path` and the workspace, verified a second time via `realpath` (to prevent junction/symlink escape). Even when set to `true`, the `external_directory` permission assertion must still pass. A permission denial never triggers a fallback.

**Scope of `excludeDirs`**: applies to this plugin's filtering paths (native, Everything backends and the `fast-walk` fallback), and **does not affect the `builtin` fallback** (the native glob behavior). A directory explicitly named in the pattern is exempt from exclusion — for example, `dist/**/*.js` will not be excluded by `dist`.

**Why the default fallback is `builtin`**: to guarantee behavior identical to native `glob` when no backend is usable. The fallback delegates to the original built-in execute captured before replacement (not invoked by name), with `AsyncLocalStorage` re-entrancy protection, so it never recurses.

## Known limitations

- The plugin is Windows-only. The Everything backends (`ipc` / `http` / `es`) require Everything (which hosts the index) on the Windows machine; the `native` and `ipc` backends require the Rust binary built from source on that same machine. No Linux or macOS support is provided.
- The `ipc` backend requires the Everything main application to be running (the `EVERYTHING_TASKBAR_NOTIFICATION` window must exist); a service-only (`-svc`) installation is not enough. If Everything is not running or the named instance does not exist, the `ipc` backend fails and `fallback` applies.
- `respectGitignore` only supports the common rules of the `.gitignore` at the search root; nested `.gitignore`, `.git/info/exclude`, and global gitignore are not supported.
- Everything's full-disk index may return a large number of candidates; the plugin applies a local second-pass filter. With a very large search root and a very strict pattern, a conservative truncation notice may appear (`truncated: true`).
- HTTP response bodies are capped at 32 MiB; `es.exe` output is capped by `maxOutputBytes`, as are the `native` and `ipc` subprocess stdout streams.

## How it works (briefly)

1. Validate `pattern` / `path` / `limit`, resolve the search root, and perform the workspace boundary check.
2. Run `ctx.permission.assert({ action: "glob", resources: [pattern], ... })`; additionally assert `external_directory` for paths outside the workspace. Permission failures throw directly.
3. Backend selection (`src/executor.js`): `ipc`/`native` run the Rust binary with a line protocol (stdin JSON request line → stdout NDJSON + trailer; at most one idle worker kept per loaded plugin module for ≤1.5 s, at most 4 concurrent queries plus a bounded wait queue; `ipc` additionally relays the query to Everything via `WM_COPYDATA`); Everything backends return candidate paths (a superset).
4. Local second-pass filter: scope restriction, `realpath` symlink-escape protection, exact glob matching (native results already matched in Rust, so that step is skipped; Everything — `ipc`/`http`/`es` — and `fast-walk` candidates are re-checked locally), `excludeDirs`, optional gitignore, and on-disk existence checks.
5. The backend phase is bounded by `timeoutMs`; on failure, fall back according to `fallback` (`builtin` delegates to the original built-in implementation, `fast-walk` iterates, `error` throws directly). The fallback never recurses and never bypasses permissions.

## Testing

```bash
npm test                  # node --test test/*.test.js (unit tests)
npm run test:isolated     # integration tests that start a real OpenCode Server in an isolated environment
npm run build:native      # cargo build --release --locked (requires Rust stable >= 1.85 + Windows linker: MSVC or GNU)
npm run test:native       # rebuilds native, then cargo test --locked and node --test test/native*.test.js
npm run bench:native      # benchmark only: does NOT build; run npm run build:native first
                          # creates a temporary 10000-file directory, compares JS fast-walk with the
                          # Rust backend over 9 warm rounds (cold start counted separately), reports
                          # the median and max, and verifies both match sets agree
```

`npm test` does not require Rust. `npm run test:native` rebuilds the binary first (so it fails fast if the toolchain is missing); `npm run bench:native` does **not** build — it requires the binary to already exist.

## Related docs

- [AGENT-SETUP.md](./AGENT-SETUP.md) (in Chinese) — prompts and a troubleshooting cheat sheet for having another agent install/verify this plugin (Windows + Everything route)
- [CONTRIBUTION.md](./CONTRIBUTION.md) — contribution guide: environment setup, repository layout, non-negotiable ground rules, PR process

## License

[MIT](./LICENSE)
