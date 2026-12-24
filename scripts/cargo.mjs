import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { nativeAvailable } from "../src/backends/native.js";

// GUI 宿主可能尚未继承 rustup 的 PATH，仅在找不到 cargo 时尝试标准安装目录。
const cwd = fileURLToPath(new URL("../native/", import.meta.url));
const cargoHome = process.env.CARGO_HOME || path.join(os.homedir(), ".cargo");
if (process.platform !== "win32") throw new Error("Everything requires Windows");
const fallback = path.join(cargoHome, "bin", "cargo.exe");
const build = process.argv[2] === "build";
const args = build ? ["build", "--release"] : ["test"];
args.push("--locked", "--target-dir", "target");
const options = { cwd, stdio: "inherit", windowsHide: true };
let result = spawnSync("cargo", args, options);
if (result.error?.code === "ENOENT") result = spawnSync(fallback, args, options);
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
if (build && !nativeAvailable()) throw new Error("Missing host binary. Check the Cargo build target.");
