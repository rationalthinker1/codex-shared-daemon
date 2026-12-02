import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";

const { name, version } = JSON.parse(readFileSync("package.json", "utf8"));
mkdirSync("release", { recursive: true });
const result = spawnSync("vsce", [
  "package", "--pre-release", "--target", "linux-x64", "--no-dependencies",
  "--allow-missing-repository", "--out", `release/${name}-${version}.vsix`,
], { stdio: "inherit", shell: process.platform === "win32" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
