import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { hostDaemon, probeDaemon } from "./connection";
import { binaryVersion } from "./daemon";

function lockCounts(): Map<string, number> {
  try {
    const raw = execFileSync("lslocks", ["--json", "--output", "PID,TYPE,MODE,PATH"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000,
    });
    const { locks } = JSON.parse(raw) as {
      locks: Array<{ pid: number; type: string; mode: string; path?: string }>;
    };
    const counts = new Map<string, number>();
    for (const lock of locks) {
      if (lock.type !== "FLOCK" || lock.mode !== "WRITE" || !lock.path?.includes("/thread-writer-locks/")) continue;
      const pid = String(lock.pid);
      counts.set(pid, (counts.get(pid) ?? 0) + 1);
    }
    return counts;
  } catch {
    console.log("Writer lock counts unavailable.");
    return new Map();
  }
}

function reportProcesses(): void {
  const counts = lockCounts();
  for (const pid of readdirSync("/proc").filter((entry) => /^\d+$/.test(entry))) {
    const directory = join("/proc", pid);
    try {
      const executable = readlinkSync(join(directory, "exe"));
      const args = readFileSync(join(directory, "cmdline"), "utf8").split("\0");
      const kind = basename(executable) === "codex"
        ? args.includes("app-server")
          ? args.includes("daemon")
            ? "daemon helper"
            : args.includes("--managed-daemon")
              ? "managed app-server"
              : "app-server"
          : "CLI"
        : args.some((arg) => arg.endsWith("/dist/bridge.js") || /\/launchers\/install-[a-zA-Z0-9]+\/bridge\.cjs$/.test(arg)) ? "IDE bridge" : undefined;
      if (!kind) continue;
      const stat = readFileSync(join(directory, "stat"), "utf8");
      const ppid = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1];
      const home = readFileSync(join(directory, "environ"), "utf8").split("\0")
        .find((entry) => entry.startsWith("CODEX_HOME="))?.slice("CODEX_HOME=".length);
      const parent = ppid ? readFileSync(join("/proc", ppid, "comm"), "utf8").trim() : "unknown";
      console.log(JSON.stringify({
        pid, ppid, parent, kind, executable, codexHome: home ?? "(unset)",
        writerLocks: counts.get(pid) ?? 0,
      }));
    } catch {
      // Processes can exit during the scan or belong to another user.
    }
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    codex: { type: "string" }, "codex-home": { type: "string" }, original: { type: "string" },
  } });
  const daemon = await hostDaemon(values.codex, values["codex-home"]);
  console.log("CODEX_HOME =", daemon.home);
  console.log("CLI version =", binaryVersion(daemon.codex));
  if (values.original) console.log("Extension-bundled version =", binaryVersion(values.original));
  try {
    const info = await probeDaemon(daemon);
    console.log("Validated daemon version =", info.version);
    console.log("Private socket target =", realpathSync(info.socket));
  } finally {
    if (process.platform === "linux") {
      try { reportProcesses(); } catch { console.log("Process inspection unavailable."); }
    }
  }
}

void main().catch((error: unknown) => {
  console.error(`codex-shared-daemon: ${error instanceof Error ? error.message : "Diagnostics failed."}`);
  process.exitCode = 1;
});
