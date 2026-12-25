# Contributing to opencode-everything-glob

**English** | [简体中文](./CONTRIBUTION.zh-CN.md)

Windows-only OpenCode V2 plugin (`"os": ["win32"]` in `package.json`) that replaces the built-in `glob` tool (with an enhanced description) with Everything (`ipc` / `http` / `es`) or local Rust traversal (`native`) and adds an independent `everything_search` tool (fixed Rust `ipc`, no `glob` fallback), leaving native `grep` untouched.

## Submitting Issues

| Item | Description |
|---|---|
| Symptom | Expected vs. actual behavior and sanitized error/log excerpts |
| Runtime | Windows version, Node.js version, OpenCode/OpenChamber version (`serve.mjs --version`) |
| Rust & binary | Rust/Cargo version, MSVC/GNU toolchain, whether `native/target/release/everything-glob.exe` exists |
| Everything | Version (1.4/1.5), GUI vs. `-svc` only, instance name, HTTP plugin / `es.exe` status |
| Config & repro | Relevant `options` (see `src/config.js`), minimal pattern, sanitized workspace layout |

Never paste tokens, passwords, API keys, or personal paths into issues, PRs, or logs.

## Local Setup & Build

- **Prerequisites**: Windows, Node.js **>= 22.18.0**, zero npm runtime/dev dependencies (`package.json` uses only `node:` built-ins; no `npm install` needed).
- **Rust toolchain** (optional, required for `native` and `ipc`): Rust stable **>= 1.85** (edition 2021, `native/Cargo.toml`), Cargo, and a Windows linker (MSVC or GNU). Crate dependencies: `serde`, `serde_json`, and Windows-only `windows-sys`.
- **Build**: `npm run build:native` runs `node scripts/cargo.mjs build`, executing `cargo build --release --locked --target-dir target` inside `native/` (falls back to `<CARGO_HOME>/bin/cargo.exe` or `~/.cargo/bin/cargo.exe` if `cargo` returns `ENOENT`).
  - Produces `native/target/release/everything-glob.exe` (shared by `native` and `ipc`), ignored by `.gitignore`.
  - Keep `native/Cargo.lock` synced when changing `native/Cargo.toml` (`--locked` is enforced).
  - `src/backends/native.js` locates this fixed default path and does not expose a configurable binary path.

## Formatting & Static Checks

No JS/Rust linter or formatter is configured in `package.json`, `.github/workflows/native.yml`, `rustfmt.toml`, or `clippy.toml`. For Rust edits, you can run these checks manually if installed:

```powershell
cargo fmt --manifest-path native/Cargo.toml -- --check
cargo clippy --manifest-path native/Cargo.toml --locked --all-targets
```

## Key Modules

| Path | Role |
|---|---|
| `index.js`, `src/index.js` | OpenCode V2 entry (`{ id, setup }`); replaces `glob` via `editor.update("glob", ...)` and sets `DEFAULT_GLOB_DESCRIPTION` (preserves `input`/`output` schemas; fallback `editor.add`), registers `everything_search` via `editor.add`, wraps both tools with independent `createMeter()` instances, captures original `execute`, returns cleanup |
| `src/config.js` | `DEFAULTS` and `normalizeOptions()` (`options` > `OPENCODE_EVERYTHING_GLOB_*` > defaults); warns and falls back on invalid values |
| `src/executor.js` | `DEFAULT_GLOB_DESCRIPTION`, input/boundary checks, `authorize()` (`ctx.permission.assert`: `glob`, plus `everything_search` for the search tool and `external_directory` with `searchReal` for external paths), backend selection (`auto` / `ipc` / `http` / `es` / `native`), `ipc` paging, `search()` (fixed Rust `ipc`, no `glob` fallback), and `fallback` with `AsyncLocalStorage` guard |
| `src/search-options.js`, `src/metrics.js` | `searchSchema`, `sizeBands()`, and `createSelection()` (strict validation, local filtering, bounded max-heap cross-page top-K sorting, `canStopAt()` early stop, JSON line formatting); `createMeter()` (per-workspace per-tool in-memory stats without keywords/paths) |
| `src/filter.js`, `src/ignore.js`, `src/walk.js` | Dual scope + `realpath` escape filtering (optional `selection` hook for `everything_search`), output formatting, basic root `.gitignore`, and `fast-walk` BFS fallback |
| `src/glob.js`, `src/query.js`, `src/util.js`, `src/selftest.js` | Glob compiler, Everything query builder (`narrow` prefix for `ipc`), path/deadline utilities, optional self-test RPC |
| `src/backends/{http,es,native}.js`, `src/native-queue.js` | HTTP, `es.exe`, and Rust line-protocol backends; shared cross-workspace concurrency gate for `native` and `ipc` |
| `native/src/{main,windows,matcher,ipc}.rs` | Stdin/stdout NDJSON helper dispatching local Win32 traversal (`windows.rs`, `matcher.rs`) and Everything `WM_COPYDATA` IPC (`ipc.rs`) |
| `scripts/` | `cargo.mjs` (Cargo wrapper), `bench-native.mjs`, `bench-ipc.mjs`, `test-isolated-server.mjs` |
| `test/` | Offline/mocked JS tests, `native-bridge.test.js` (mock preload), and `native.test.js` (mixed unconditional and binary-gated tests) |

Note on `auto` backend detection in `src/executor.js`: it checks **normalized** values (`esPath !== "es.exe"`, `esArgsPrefix.length > 0`, `esInstance`, `httpUrl !== "http://127.0.0.1:8080"`). Explicitly passing `esPath: "es.exe"` does **not** disable `ipc`, while explicitly passing the default `httpUrl: "http://127.0.0.1:8080"` is normalized with a trailing `/` and therefore skips `ipc`.

## Testing & Benchmarks

| Command | Requires binary | Requires Everything | Scope & conditions |
|---|---|---|---|
| `npm test` | No | No | Runs `test/*.test.js` (including `search-bands.test.js`, `search-options.test.js`, `search-tool.test.js`). `test/native-bridge.test.js` runs offline via `NODE_OPTIONS` preload mock. In `test/native.test.js`, 3 tests always run and **8 tests skip** when `nativeAvailable()` is `false` (none require live Everything) |
| `npm run test:native` | Yes (builds first) | No | Builds release binary, runs `cargo test --locked` (`main.rs`, `matcher.rs`, `ipc.rs`), then `test/native*.test.js` only (skips other JS test files) |
| `npm run test:isolated` | Optional | No (`--live-ipc`: yes) | Runs 4 mock/fallback scenarios; adds `rust-native` if `nativeAvailable()`, and `rust-ipc` only with `--live-ipc` (needs running default Everything GUI indexing temp workspace; enables `checkSearch` to verify `everything_search` plus external-path deny/allow). Script hardcodes a local OpenChamber OpenCode Server path — review/adjust before running elsewhere. Logs redact server password as `[REDACTED]` |
| `npm run bench:native [dirs]` | Yes (no auto-build) | No | Compares Rust `native` vs. JS `searchFastWalk` on a temp tree (`dirs * 100` empty files, default `dirs=100`); verifies match sets and deletes temp files |
| `npm run bench:ipc [esPath]` | Yes (no auto-build) | Yes (default GUI) | Compares Rust `ipc` vs. `es.exe` on existing `native/src` (`*.rs`) to avoid new-file index latency; verifies results against `fs.readdirSync` |

Run `npm run build:native` before either benchmark script.

Additional `everything_search` test coverage (all JS tests below run offline without the Rust binary or live Everything):

- `test/search-bands.test.js` (2 tests): `sizeBands()` contiguous non-overlapping byte bands with no gaps across edge ranges; top-50 largest-file scan stops before reading small files while preserving path-ascending tie-breaks and `metadata.truncated`; `canStopAt()` stays `false` when exact-full or when the heap top is below the band floor (stale index) and turns `true` once `overflowed` and covered.
- `test/search-options.test.js` (17 tests): `createSelection()` strict parameter validation (unknown keys, invalid bounds/dates/missing timezone, non-clamping `limit`), Everything coarse-query `pattern` generation without injecting unsafe keywords, literal basename `query`, `extensions`, `type`, inclusive `minSize`/`maxSize` and ISO `modifiedAfter`/`modifiedBefore` bounds, `caseSensitive`, `sortBy` × `sortOrder` with path-ascending tie-break, global top-K and deduplication, `includeMetadata` JSON lines (truncation marked only in `metadata.truncated`), `maxOutputBytes` error, empty results, passed `fs.Stats` reuse, and combined filters.
- `test/search-tool.test.js` (4 tests): sub-millisecond `mtimeMs` rounding alignment, default out-of-workspace / Windows UNC / missing-permission rejection and registry cleanup on dispose, junction `realpath` authorization order (`everything_search` → `glob` → `external_directory`) with no fallback on any denial and no path/keyword leak in stats, and per-tool isolated `metadata.stats` (no `output` field on `everything_search`).
- `--live-ipc` (`rust-ipc` scenario in `scripts/test-isolated-server.mjs` + `src/selftest.js`): startup self-test checks `globDescriptionUpdated` and `searchPresent`; RPC `selftest` runs with `checkSearch: true` and `allowExternalPaths: true` (via `backend: "auto"`, `fallback: "error"`), verifies workspace `everything_search` (`count: 2`, `backend: "ipc"`, `stats.hits: 2`, descending name order `beta.ts` before `alpha.ts`), confirms the first session (`external_directory: "deny"`) fails with an `external_directory` error and no `externalCount`, and creates a second session (`external_directory: "allow"`) verifying `authorizedCount === 1`. Note: `callSelfTest` retries only `rpc.unavailable` (up to 5 times, 200 ms apart) after session creation.

## CI Scope

`.github/workflows/native.yml` (`Native search`) runs on `push` and `pull_request` on `windows-latest` with Node `22.x` and `rustup default stable`: it executes `npm run test:native` (builds binary, so `nativeAvailable()`-gated tests run) followed by `npm test`.

CI does **not** run `test:isolated` (or `--live-ipc`), live Everything tests, benchmarks, formatting/static checks, non-Windows jobs, or binary publishing.

## Code Style & Safety Constraints

- Pure ESM (`node:*` only, no npm deps); keep Rust deps minimal and `native/src/matcher.rs` pure `std`.
- Match existing conventions: Chinese comments, English identifiers, and built-in `glob` schema/output semantics.
- **Only `glob` and `everything_search`, never `grep`**: do not register, override, or wrap `grep`.
- **Permissions and boundaries**: keep `ctx.permission.assert` (and `external_directory` with `searchReal` for external paths) before backend calls; both tools require `allowExternalPaths: true`, `sessionID`, and host permission checks for external paths, and `everything_search` always requires `sessionID` + `everything_search`/`glob` permissions and runs fixed Rust `ipc` without `glob` fallback. Denial, out-of-workspace rejection, and abort must never trigger fallback. Keep dual scope + `realpath` validation in `src/filter.js` and reparse-point skipping in `native/src/windows.rs`.
- **Metrics privacy**: `src/metrics.js` accumulates numeric counters per workspace and per tool in memory only; never record keywords, paths, errors, or results.
- **Timeouts, fallback, and filtering**: keep `timeoutMs` and `fallback` (`builtin` delegates only via captured original `execute` with `AsyncLocalStorage` re-entrancy guard). Everything results are a superset requiring local exact matching in `src/filter.js`; `native` results are still re-validated for scope, type, and `realpath`.

## Pull Request Process

1. Branch from `main`, keep each PR focused, and avoid unrelated edits.
2. Run relevant checks (`npm test`, `npm run test:native` for Rust/bridge changes, and `test:isolated` / benchmarks where applicable).
3. Report exact commands, actual outcomes, and any skipped or unrun checks with reasons — never claim unverified results.
4. Sync counterpart docs (`README*.md`, `CONTRIBUTION*.md`, `AGENT-SETUP.md`) when behavior, layout, scripts, or CI scope changes.
5. Exclude tokens, passwords, and personal paths from PRs, commits, and logs.
