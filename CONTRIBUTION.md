# Contributing to opencode-everything-glob

**English** | [简体中文](./CONTRIBUTION.zh-CN.md)

Thank you for your interest in `opencode-everything-glob`. This project is a thin OpenCode V2 plugin: it replaces the built-in `glob` tool with **Everything** (HTTP Server or `es.exe`) and **never touches the native `grep`**. Issues and PRs are welcome.

## Submitting Issues

Please provide the following information up front whenever possible; issues missing key details may be impossible to reproduce:

| Item | Description |
|---|---|
| Symptom | Expected behavior vs. actual behavior, full error messages / log excerpts |
| OpenCode version | For example, the output of `serve.mjs --version` (e.g. `2.6.6`), plus the OpenChamber / OpenCode desktop version |
| Everything version and installation form | Everything 1.4 / 1.5a, whether it runs as a `-svc` service, whether the HTTP Server plugin is installed, whether `es.exe` is on PATH |
| backend configuration | `backend` (`auto` / `http` / `es`), `httpUrl` or `esPath`, `fallback`, `maxResults`, `timeoutMs`, etc. (see `DEFAULTS` in `src/config.js`) |
| Reproduction steps | Minimal steps, the triggering pattern, and the working directory layout (sanitized) |

**Security reminder: do not paste tokens, passwords, API keys, or other sensitive information into Issues, PRs, or logs.** If you need to attach logs, sanitize them first (the plugin's own isolated-test logs redact passwords as `[REDACTED]`; please follow the same practice).

## Local Setup

1. Fork and clone this repository.
2. Node.js **>= 22.18.0** (see `engines.node` in `package.json`).
3. **No runtime third-party dependencies**: rely on `package.json` — this project declares no `dependencies` and uses only Node's built-in `node:` modules, so it runs without `npm install` (adding runtime dependencies is discouraged; see "Code Style" below).
4. Run the tests:

   ```powershell
   npm test              # node --test test/*.test.js (unit/integration tests, see the test/ directory)
   npm run test:isolated # node scripts/test-isolated-server.mjs
   ```

   Note that `test:isolated` is not a purely offline test: `scripts/test-isolated-server.mjs` hardcodes the path to a locally installed OpenChamber built-in OpenCode Server (`serve.mjs` / `OpenCode.exe`) and requires a Windows environment. Before running it on another machine, read the script to confirm the paths, or rely on `npm test` alone. The isolated test uses a mock Everything (both HTTP and `es` are simulated locally), but it really launches an isolated OpenCode Server instance and verifies plugin registration, that grep is untouched, and that paths outside the workspace are rejected.

## Repository Layout & `src/` Modules

The root `index.js` is the OpenCode V2 default export (`{ id, setup }`, re-exporting several APIs). Under `src/`, modules are split by responsibility:

| File | Responsibility |
|---|---|
| `src/index.js` | Plugin entry `setup()`: merges config, replaces `execute` in place via `editor.update("glob", ...)` from `ctx.tool.transform`, captures the built-in glob as the `builtin` fallback reference, registers the self-test RPC, and returns a cleanup function; also exports the `createPlugin()` factory |
| `src/config.js` | Configuration normalization: priority options > environment variables (`OPENCODE_EVERYTHING_GLOB_*`) > defaults (`DEFAULTS`); invalid values fall back to defaults and are recorded in `warnings` instead of throwing |
| `src/glob.js` | Zero-dependency glob matcher: `*`, `**`, `?`, `{a,b}` (including nesting), `[abc]` / `[!abc]`; `dot: false` by default; limits expansion counts and pattern length to avoid ReDoS |
| `src/query.js` | Builds Everything search expressions (coarse superset pre-filtering, character-entity escaping) and computes the backend fetch count; exact matching is done by a second local glob-regex filter pass |
| `src/backends/http.js` | Everything HTTP Server backend: constructs the search URL (`search`/`count`/`json`/`path_column=1`, etc.) and issues the request; rejects URLs containing credentials |
| `src/backends/es.js` | `es.exe` backend: strict array argument passing, never through a shell; forces UTF-8 output and `-txt` full-path columns, etc., to avoid es.ini pollution |
| `src/executor.js` | Core glob execution: input validation, `ctx.permission.assert` permission assertion, backend selection and fallback (`builtin` / `fast-walk` / `error`), `AsyncLocalStorage` re-entrancy guard, timeout and cache |
| `src/filter.js` | Unified candidate-path filtering: dual scope checks against the workspace and the given `path`, realpath-based symlink/junction escape prevention, excluded directories, gitignore, on-disk existence verification, output formatting |
| `src/ignore.js` | `.gitignore` basic rule parsing (not full gitignore semantics; see the file header comment) |
| `src/walk.js` | Local fallback traversal (`fallback: "fast-walk"`): directory walk + excluded-directory detection |
| `src/util.js` | Path utilities: `isPathInsideOrEqual`, safe `realpath`, deadline creation, error summaries |
| `src/selftest.js` | Server-side self-test: takes the registered glob from the real tool registry and calls it directly (bypassing model inference) |

Tests live in `test/` (e.g. `glob.test.js`, `http-backend.test.js`, `es-backend.test.js`, `query-config.test.js`, `walk-ignore.test.js`, `plugin.test.js`).

## Code Style

- **Pure ESM** (`"type": "module"` in `package.json`); only Node built-in `node:*` modules are used.
- **No runtime third-party dependencies**; `package.json` is the source of truth (no `dependencies` field). If you believe a new dependency is genuinely necessary, explain the reasoning separately in your PR — by default it will be rejected.
- Comment language matches the existing code: comments are written in Chinese and identifiers in English; see existing files for the JSDoc style.
- Keep behavior aligned with the built-in tool's semantics (input/output schema, output text format); do not sneak in unrelated behavior changes.

## Non-Negotiable Rules

The following constraints are the reason this plugin exists; a PR violating any of them will not be merged:

1. **Only `glob` is covered; never touch `grep`**: do not register, override, or wrap `grep`.
2. **Keep the native permission check**: every call must first execute `ctx.permission.assert(...)` exactly as the native tool does; **permission denial, rejection of an out-of-workspace `path`, etc. must never trigger a fallback**, and no fallback path may bypass permissions.
3. **Workspace path restriction + symlink escape prevention**: by default only paths inside the workspace may be searched; candidate paths must lie within both the resolved `path` directory and the workspace, and be re-validated via `realpath`. External paths are allowed only when `allowExternalPaths` is explicitly enabled.
4. **Timeout and fallback safeguards must be preserved**: the `timeoutMs` timeout and the `fallback` mechanism (`builtin` / `fast-walk` / `error`) must not be removed or weakened; `fallback: "builtin"` may only delegate through the original built-in execute reference captured before replacement, never through recursive invocation by tool name.
5. Everything results are only a **superset**; they must pass local exact glob filtering before being returned.

## Pull Request Process

1. Fork this repository and create a feature branch from `main` (or the default branch), e.g. `fix/xxx` or `feat/xxx`.
2. Make sure `npm test` passes after your changes; if you touched registration logic, backend interaction, or filtering logic and the environment allows it, also run `npm run test:isolated` and include a summary of the results.
3. In the PR description, please explain:
   - What the change is and why;
   - How you verified it (which tests you ran and their results; note the reason if you did not run the isolated test);
   - Whether it touches any of the "Non-Negotiable Rules" above (it should not).
4. **Documentation sync**: when changing user-visible behavior, configuration options, or the directory layout, update `README.md` as applicable; if the change touches the Agent quick-install prompt or default configuration, also sync `AGENT-SETUP.md`. When Chinese and English README / CONTRIBUTION docs cover the affected content, sync the counterpart language versions as well. Pure internal refactoring does not require doc changes, but please say so in the PR.
5. One PR does one thing; do not bundle unrelated formatting or renaming.
6. The PR description and commit messages must likewise contain **no** tokens, passwords, or other sensitive information.

## Code of Conduct

Be kind and stay factual. Safety-related hardening (such as escape prevention and permission checks) always takes priority over feature convenience.
