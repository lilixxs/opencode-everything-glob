# opencode-everything-glob

**English** | [简体中文](./README.zh-CN.md)

An OpenCode plugin that replaces the built-in `glob` implementation with the Everything filename index — file search in milliseconds, with the native `grep` fully preserved.

- Pure ESM JavaScript, **zero runtime third-party dependencies**, using only Node's built-in `node:` modules.
- Node.js **>= 22.18**.
- **Windows** only (Everything itself is a Windows tool).
- When Everything is unavailable, automatically falls back to the native built-in `glob` by default (`fallback: "builtin"`), so nothing breaks.

## What it does / does not do

**What it does**

- Replaces only the `execute` of the `glob` tool: it is overridden in place via `editor.update("glob", ...)` from `ctx.tool.transform`; the built-in `input`/`output` schemas, `description`, and `codemode: false` are preserved.
- Every call first runs `ctx.permission.assert({ action: "glob", resources: [pattern], ... })`, consistent with native `glob` semantics; a `path` outside the workspace additionally asserts `action: "external_directory"`.
- Permission denials, out-of-workspace paths, and invalid arguments throw directly — **fallback is never triggered and permissions are never bypassed**.
- If the Everything backend is unavailable/times out/fails, the plugin falls back according to the `fallback` strategy (default `builtin`: delegates to the original built-in implementation captured before replacement; no recursion).

**What it does not do**

- **It does not touch `grep`**: `grep` is not registered, overridden, or modified.
- It does not modify the native `glob` schema; the parameters and return shape the model sees are identical to the native ones.
- It does not read or store any credentials; the HTTP backend does not support or configure username/password.
- It does not modify any Everything settings and does not download or install any components from the network.

## Prerequisites

1. **Windows**, with [Everything](https://www.voidtools.com/) installed and running (1.4 or 1.5).
2. Pick one of the two options below (or configure both and let `auto` choose):
   - **`es.exe` (recommended)**: download the ES command-line tool from the official voidtools site and place it in a local directory, e.g. `C:\tools\es\es.exe`. Make sure the Everything GUI client is running (`es.exe` communicates with the client over IPC).
   - **Everything HTTP Server**: built-in HTTP Server plugin in Everything 1.4; on 1.5 you need to install the official HTTP Server plugin separately and enable it under Tools → Options → HTTP Server. Binding to `127.0.0.1` only is recommended.
3. If neither is enabled: the plugin loads without errors and `glob` automatically falls back to the native implementation (default `builtin`).

## Installation & configuration

```bash
git clone https://github.com/lilixxs/opencode-everything-glob.git
```

Add this plugin to the `plugins` array in your OpenCode config file (e.g. `opencode.json`). Referencing an **absolute path** will not trigger an npm install:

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

- The example above explicitly sets `"backend": "es"` (recommended: queries the Everything index directly when `es.exe` is available); the default in `src/config.js` is `"auto"` (try HTTP first, then ES, with caching). `esInstance: ""` means the default instance is used.
- `package` may also be the absolute path of the entry file, e.g. `"C:\\tools\\opencode-everything-glob\\index.js"`.
- You can also just write the package directory as a string, `"C:\\tools\\opencode-everything-glob"`, in which case all-defaults are used.
- Restart/reload OpenCode after changing the configuration for it to take effect.

## Configuration options (`options`)

Defaults are authoritative in `src/config.js`; precedence: `options` > environment variables > defaults. Invalid values fall back to the default and print a warning to stderr; no error is thrown.

| Option | Type | Default | Description |
|---|---|---|---|
| `backend` | `"auto" \| "http" \| "es"` | `"auto"` | `http` uses only the HTTP backend; `es` uses only `es.exe`; `auto` tries HTTP then ES and caches the working backend |
| `httpUrl` | `string` | `"http://127.0.0.1:8080"` | Everything HTTP Server address; only `http:`/`https:` are allowed, no embedded username/password. The default port 8080 is a placeholder — it must match the actual listening port |
| `esPath` | `string` | `"es.exe"` | Path to `es.exe`; an absolute path such as `C:\tools\es\es.exe` is recommended |
| `esInstance` | `string` | `""` | Everything instance name; when non-empty, `-instance <name>` is passed to `es.exe` |
| `fallback` | `"builtin" \| "fast-walk" \| "error"` | `"builtin"` | Fallback strategy when Everything fails: `builtin` delegates to the original built-in glob; `fast-walk` uses a built-in iterative BFS traversal; `error` throws directly |
| `maxResults` | int (1–100000) | `100` | Default return limit, and also the hard cap on a single response (`input.limit` is clamped to this value) |
| `timeoutMs` | int (50–120000) | `5000` | Total timeout budget for the Everything phase (ms); under `auto`, HTTP+ES combined must not exceed this budget |
| `maxOutputBytes` | int (1024–67108864) | `4194304` (4 MiB) | Max bytes of `es` mode stdout; the child process is killed and fallback kicks in once exceeded |
| `probeCacheMs` | int (0–600000) | `30000` | Milliseconds to cache a healthy backend in `auto` mode; invalidated immediately on failure; `0` disables caching |
| `allowExternalPaths` | `boolean` | `false` | Whether `path` may point outside the workspace (still requires passing the `external_directory` permission assertion, and results are limited to within that `path`) |
| `excludeDirs` | `string[]` | `["node_modules", ".git", "dist", "build"]` | Directory names to exclude; a directory explicitly named in the pattern is exempt (e.g. `dist/**/*.js`). Pass `[]` to disable |
| `respectGitignore` | `boolean` | `false` | Whether to apply the basic rules from the `.gitignore` at the search root (nested `.gitignore`, `.git/info/exclude`, and global gitignore are not supported) |
| `caseSensitive` | `boolean` | `false` on Windows (`true` on other platforms) | Whether local exact matching is case-sensitive |
| `maxDepth` | int (1–1024) | `64` | Maximum traversal depth for `fast-walk` |
| `debug` | `boolean` | `false` | Log more detailed fallback logs to stderr (never prints credentials) |
| `esArgsPrefix` | `string[]` | `[]` | For tests/wrappers only: inserts a prefix before `es.exe` arguments (e.g. with `esPath: "node.exe"` to run a mock); end users should not set this |
| `selfTest` | `object` | not enabled | For testing only: a temporary self-test RPC is registered and a self-test JSON is written only after explicitly configured; no RPC is exposed in normal use. Fields: `outFile` (required, output path), `pattern` (default `"**/*.ts"`), `fixtureRel` (default `""`) |

### Environment variables (`options` takes precedence)

| Environment variable | Maps to |
|---|---|
| `OPENCODE_EVERYTHING_GLOB_BACKEND` | `backend` |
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

**`auto` (default)**: tries HTTP first, then `es.exe`; on success the working backend is cached for `probeCacheMs` milliseconds, during which the cached backend is used directly, and the cache is invalidated on failure. The two attempts together do not exceed `timeoutMs`.

**Only `es.exe` available**: set `"backend": "es"`. Make sure the Everything GUI is running, otherwise `es.exe` will report an IPC error (exit codes 7/8), and the plugin will then apply `fallback` handling.

**Only HTTP available**: set `"backend": "http"` and the correct `httpUrl`. Everything HTTP only supports Basic auth and has no TLS — bind to `127.0.0.1` only, set no password, and you may disable file downloads; this plugin neither configures nor sends credentials, and a server with auth enabled will receive a clear 401/403 error.

**Why `esInstance` is empty by default**: most machines have a single default Everything instance, and `es.exe` without `-instance` connects to the default one. You only need to set it when multiple named Everything instances coexist on the same machine (e.g. the official build plus an Everything service bundled with third-party software), and the instance name must exactly match the instance name in the Everything configuration — a wrong name means it won't connect. When in doubt, leave it empty.

**Index latency**: Everything is an index-based search, so newly written files that have not yet been indexed will not appear in HTTP/ES results; recently deleted files are filtered out by a local `fs.statSync` existence check. If you need to see the freshest files immediately, use the native glob semantics via `fallback: "builtin"` (the fallback path does not go through Everything).

**Permissions and workspace restrictions**: with `allowExternalPaths: false` (the default), a `path` that resolves outside the workspace errors out directly, and every candidate returned by any backend must lie within the resolved `path` and the workspace, verified a second time via `realpath` (to prevent junction/symlink escape). Even when set to `true`, the `external_directory` permission assertion must still pass.

**Scope of `excludeDirs`**: applies only to this plugin's filtering paths (the Everything backends and the `fast-walk` fallback), and **does not affect the `builtin` fallback** (the native glob behavior). A directory explicitly named in the pattern is exempt from exclusion — for example, `dist/**/*.js` will not be excluded by `dist`.

**Why the default fallback is `builtin`**: to guarantee behavior identical to native `glob` when Everything is not enabled. The fallback delegates to the original built-in execute captured before replacement (not invoked by name), with `AsyncLocalStorage` re-entrancy protection, so it never recurses.

## Known limitations

- Windows only; local disk paths (remote/virtual filesystems not indexed by Everything are out of scope).
- `respectGitignore` only supports the common rules of the `.gitignore` at the search root; nested `.gitignore`, `.git/info/exclude`, and global gitignore are not supported.
- Everything's full-disk index may return a large number of candidates; the plugin applies a local second-pass filter. With a very large search root and a very strict pattern, a conservative truncation notice may appear (`truncated: true`).
- HTTP response bodies are capped at 32 MiB; `es.exe` output is capped by `maxOutputBytes`.

## How it works (briefly)

1. Validate `pattern` / `path` / `limit`, resolve the search root, and perform the workspace boundary check.
2. Run `ctx.permission.assert({ action: "glob", resources: [pattern], ... })`; additionally assert `external_directory` for paths outside the workspace. Permission failures throw directly.
3. After the Everything backend returns candidate paths, apply a local second-pass filter: scope restriction, `realpath` symlink-escape protection, exact glob matching, `excludeDirs`, optional gitignore, and on-disk existence checks.
4. The entire Everything phase is bounded by `timeoutMs`; on failure, fall back according to `fallback` (`builtin` delegates to the original built-in implementation, `fast-walk` iterates, `error` throws directly). The fallback never recurses and never bypasses permissions.

## Testing

```bash
npm test              # node --test test/*.test.js (unit tests)
npm run test:isolated # integration tests that start a real OpenCode Server in an isolated environment
```

## Related docs

- [AGENT-SETUP.md](./AGENT-SETUP.md) (in Chinese) — prompts and a troubleshooting cheat sheet for having another agent install/verify this plugin
- [CONTRIBUTION.md](./CONTRIBUTION.md) — contribution guide: environment setup, repository layout, non-negotiable ground rules, PR process

## License

[MIT](./LICENSE)
