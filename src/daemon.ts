import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";

export interface DaemonInfo {
  status: string;
  backend?: string;
  managedCodexPath?: string;
  managedCodexVersion?: string;
  socketPath?: string;
  cliVersion?: string;
  appServerVersion?: string;
}

export function privateSocket(path: string): boolean {
  try {
    const info = statSync(path);
    return info.isSocket() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

export function binaryVersion(executable: string): string {
  const output = execFileSync(executable, ["--version"], {
    encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"],
  });
  return /^codex-cli ([\w.-]+)\s*$/.exec(output)?.[1] ?? "unknown";
}
