import { access, mkdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { Connection, readConnection, run, writePrivate } from "./connection";
import { privateDirectory } from "./host";
import { hostHealthPath, profileId, readRecord, type HostHealth } from "./health";

const unit = "codex-shared-daemon.service";
const legacyUnit = "codex-daemon.service";
const home = homedir();
const stateRoot = () => join(process.env.XDG_STATE_HOME || join(home, ".local", "state"), "codex-shared-daemon");
export const relayDirectory = () => join(stateRoot(), "relay");
export const relaySocket = () => join(relayDirectory(), "control.sock");

type StartupConnection = Extract<Connection, { daemon: unknown }>;

async function systemctl(...args: string[]): Promise<string> {
  const { stdout } = await run("systemctl", ["--user", ...args], { timeout: 12_000 });
  return stdout.trim();
}

function quoteArgument(value: string): string {
  if (!isAbsolute(value) || /[\r\n\0]/.test(value)) throw new Error("Choose valid absolute paths for WSL startup.");
  return '"' + value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%") + '"';
}

export async function startupStatus(): Promise<{ state: string; enabled: boolean; connection?: StartupConnection }> {
  await systemctl("show", "--property=Version", "--value").catch(() => {
    throw new Error("The WSL user systemd manager is unavailable. Start on demand works when VS Code opens.");
  });
  const [enabledState, activeState, saved, activeProfile] = await Promise.all([
    systemctl("is-enabled", unit).catch(() => ""),
    systemctl("show", unit, "--property=ActiveState", "--value").catch(() => ""),
    readConnection(join(stateRoot(), "daemon.json")).catch(() => undefined),
    readRecord<HostHealth>(hostHealthPath(relaySocket())),
  ]);
  const enabled = enabledState === "enabled";
  const active = activeState === "active";
  const connection = saved && "daemon" in saved ? saved : undefined;
  const pendingHome = connection && activeProfile && activeProfile.profile !== profileId(connection.daemon);
  const state = !enabled ? (active ? "Running until the next WSL stop · startup disabled" : "Disabled")
    : activeState === "failed" ? "Enabled · service failed"
    : active && !pendingHome ? "Running" : "Scheduled for next WSL start";
  return { state, enabled, connection };
}

export async function disableStartup(): Promise<void> {
  await systemctl("disable", unit);
}

export function userUnit(node: string, runtime: string, config: string, socket: string): string {
  const command = [node, runtime].map(quoteArgument).join(" ");
  return `[Unit]\nDescription=Shared Daemon for Codex\n\n[Service]\nType=exec\nExecStart=:${command} --serve ${quoteArgument(config)} ${quoteArgument(socket)}\nRestart=on-failure\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n`;
}

export async function enableStartup(
  node: string, bundle: string, connection: StartupConnection,
  confirm: (legacyActive: boolean) => Promise<boolean>,
  nextBoot = false,
): Promise<"started" | "next-boot" | "canceled"> {
  const state = stateRoot();
  const socket = relaySocket();
  const config = join(state, "daemon.json");
  const runtime = join(state, "service.cjs");
  const unitPath = join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "systemd", "user", unit);
  if (!isAbsolute(unitPath) || Buffer.byteLength(socket) >= 108) {
    throw new Error("Choose absolute XDG directories and a shorter XDG_STATE_HOME for the private relay.");
  }

  let legacyState: string;
  let legacyEnabled: boolean;
  try {
    await systemctl("show", "--property=Version", "--value");
    legacyState = await systemctl("show", legacyUnit, "--property=ActiveState", "--value").catch(() => "");
    legacyEnabled = (await systemctl("is-enabled", legacyUnit).catch(() => "")) === "enabled";
  } catch {
    throw new Error("The WSL user systemd manager is unavailable. Start on demand works when VS Code opens.");
  }
  const legacyActive = ["active", "activating", "reloading", "deactivating"].includes(legacyState);
  if (!await confirm(legacyActive)) return "canceled";

  await privateDirectory(state);
  await privateDirectory(relayDirectory());
  await mkdir(dirname(unitPath), { recursive: true, mode: 0o700 });
  const lock = join(state, "configuring");
  await mkdir(lock, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") throw new Error("WSL startup is already being configured. Wait for the other window and retry.");
    throw error;
  });
  try {
    const contents = userUnit(node, runtime, config, socket);
    const existingUnit = await readFile(unitPath, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    const existing = await readConnection(config).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if ((existingUnit !== undefined && existingUnit !== contents) || (!nextBoot && existing && (!("daemon" in existing) ||
        existing.daemon.home !== connection.daemon.home || existing.daemon.codex !== connection.daemon.codex))) {
      throw new Error("Startup uses a different Codex or Node executable. Remove the companion startup configuration when Codex is idle, then retry.");
    }

    try {
      await writePrivate(runtime, await readFile(bundle));
      await writePrivate(config, JSON.stringify(connection));
      if (existingUnit === undefined) await writePrivate(unitPath, contents);
      await systemctl("daemon-reload");
      await systemctl("enable", unit);
      if (legacyEnabled) await systemctl("disable", legacyUnit);
      if (!legacyActive && !nextBoot) await systemctl("start", unit);
    } catch {
      if (existingUnit === undefined) {
        await systemctl("disable", unit).catch(() => undefined);
        await rm(unitPath, { force: true });
        await systemctl("daemon-reload").catch(() => undefined);
      }
      if (!existing) {
        await rm(config, { force: true });
        await rm(runtime, { force: true });
      } else {
        await writePrivate(config, JSON.stringify(existing));
      }
      if (legacyEnabled) await systemctl("enable", legacyUnit).catch(() => undefined);
      throw new Error("WSL startup could not be configured. Check the user systemd journal for codex-shared-daemon.service and retry.");
    }
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
  return legacyActive || nextBoot ? "next-boot" : "started";
}

export async function checkDockerHost(): Promise<void> {
  try {
    const endpoint = process.env.DOCKER_HOST || (await run("docker", [
      "context", "inspect", "--format", "{{.Endpoints.docker.Host}}",
    ], { timeout: 5000 })).stdout.trim();
    if (!endpoint.startsWith("unix://")) throw new Error("A local Unix Docker context is required.");
    await access(endpoint.slice("unix://".length));
    const { stdout } = await run("docker", ["info", "--format", "{{.OSType}}"], { timeout: 5000 });
    if (stdout.trim() !== "linux") throw new Error("A Linux Docker host is required.");
  } catch {
    throw new Error("Open the workspace in WSL with its local Linux Docker context, then run Prepare Dev Container again.");
  }
}
