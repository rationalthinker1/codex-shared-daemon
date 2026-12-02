import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import WebSocket from "ws";
import { DaemonInfo, privateSocket } from "./daemon";
import { supportedBundleVersion, supportedDaemonVersion } from "./launcher";

export const run = promisify(execFile);

export interface HostDaemon {
  codex: string;
  home: string;
  path?: string;
}

export type Connection =
  | { original: string; daemon: HostDaemon }
  | { original: string; socket: string };

const messages = {
  "node-missing": "Node.js 22 or later is unavailable. Choose a Node executable and run setup again.",
  "codex-missing": "Codex CLI is unavailable. Install it on the WSL host or choose its executable.",
  "invalid-home": "Choose an absolute Codex home path on the WSL host.",
  "bundle-missing": "The installed Codex extension executable moved or is unavailable. Run setup again.",
  "incompatible": "This Codex version or launch command has not been validated. Check for an update or restore the previous setting.",
  "daemon-stopped": "The managed Codex daemon is stopped. Start it and retry.",
  "daemon-query": "The selected Codex daemon did not answer. Check the Codex home and daemon status.",
  "daemon-start": "Codex could not start the selected daemon. Check its status and sign-in in WSL.",
  "socket-permissions": "The Codex socket must be private and owned by the current user.",
  "container-socket": "The host relay is unavailable in this container. Check the bind mount and container UID.",
  "connection-lost": "The connection to the shared daemon closed. Check the connection and reopen the chat.",
  "setup-required": "Run Set Up or Repair to refresh this companion launcher.",
};

export type FailureCode = keyof typeof messages;

export class ConnectionError extends Error {
  constructor(public readonly code: FailureCode, detail?: string, public readonly version?: string) {
    super(detail ? `${messages[code]} ${detail}` : messages[code]);
  }
}

export async function writePrivate(path: string, contents: string | Buffer): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, contents, { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

function absolutePath(value: unknown): value is string {
  return typeof value === "string" && isAbsolute(value) && !/[\r\n\0]/.test(value);
}

export async function resolveExecutable(name: "node" | "codex", configured?: string): Promise<string> {
  const candidates = configured ? [configured] : (process.env.PATH ?? "").split(delimiter)
    .filter(absolutePath).map((directory) => join(directory, name));
  for (const path of candidates.filter(absolutePath)) {
    try {
      await access(path, constants.X_OK);
      if (!(await stat(path)).isFile()) continue;
      if (name === "node") {
        const { stdout } = await run(path, ["--version"], { timeout: 5000 });
        if (Number(/^v(\d+)\./.exec(stdout)?.[1] ?? 0) < 22) continue;
      }
      return path;
    } catch {
      // Continue looking for a usable executable on PATH.
    }
  }
  throw new ConnectionError(name === "node" ? "node-missing" : "codex-missing");
}

export async function hostDaemon(codex?: string, home?: string): Promise<HostDaemon> {
  const selectedHome = home || process.env.CODEX_HOME || join(homedir(), ".codex");
  if (!absolutePath(selectedHome)) throw new ConnectionError("invalid-home");
  return { codex: await resolveExecutable("codex", codex), home: selectedHome, path: process.env.PATH };
}

function validDaemon(value: unknown): value is HostDaemon {
  if (!value || typeof value !== "object") return false;
  const daemon = value as Partial<HostDaemon>;
  return absolutePath(daemon.codex) && absolutePath(daemon.home)
    && (daemon.path === undefined || typeof daemon.path === "string");
}

export async function readConnection(path: string): Promise<Connection> {
  const value = JSON.parse(await readFile(path, "utf8")) as { original?: unknown; daemon?: unknown; socket?: unknown };
  if (absolutePath(value?.original)) {
    if (validDaemon(value.daemon)) return { original: value.original, daemon: value.daemon };
    if (absolutePath(value.socket)) return { original: value.original, socket: value.socket };
  }
  throw new ConnectionError("setup-required");
}

export async function executableVersion(path: string): Promise<string> {
  const { stdout } = await run(path, ["--version"], { timeout: 5000 });
  return /^codex-cli ([\w.-]+)\s*$/.exec(stdout)?.[1] ?? "unknown";
}

export async function checkedBundleVersion(original: string): Promise<string> {
  let version: string;
  try {
    version = await executableVersion(original);
  } catch {
    throw new ConnectionError("bundle-missing");
  }
  if (version !== supportedBundleVersion) {
    throw new ConnectionError("incompatible", `Bundled Codex ${version}. Expected ${supportedBundleVersion}.`, version);
  }
  return version;
}

function daemonCommand(daemon: HostDaemon, args: string[], timeout: number) {
  return run(daemon.codex, args, {
    timeout,
    env: { ...process.env, PATH: daemon.path ?? process.env.PATH, CODEX_HOME: daemon.home },
  });
}

async function stopped(error: unknown): Promise<boolean> {
  const stderr = (error as { stderr?: string }).stderr ?? "";
  const socket = /^Error: failed to connect to (\/[^\r\n]+)$/m.exec(stderr)?.[1];
  if (!socket || !/\(os error (?:2|111)\)/.test(stderr)) return false;
  try {
    const info = await stat(socket);
    return info.isSocket() && privateSocket(socket) && stderr.includes("(os error 111)");
  } catch (failure) {
    return (failure as NodeJS.ErrnoException).code === "ENOENT";
  }
}

export async function probeDaemon(daemon: HostDaemon): Promise<{ socket: string; version: string }> {
  let info: DaemonInfo;
  try {
    const { stdout } = await daemonCommand(daemon, ["app-server", "daemon", "version"], 5000);
    info = JSON.parse(stdout) as DaemonInfo;
  } catch (error) {
    if (await stopped(error)) throw new ConnectionError("daemon-stopped");
    throw new ConnectionError("daemon-query");
  }
  if (info?.status !== "running" || info.backend !== "pid") throw new ConnectionError("daemon-query");
  if (!absolutePath(info.socketPath) || !privateSocket(info.socketPath)) throw new ConnectionError("socket-permissions");
  if (info.appServerVersion !== supportedDaemonVersion) {
    const found = /^[\w.-]+$/.test(info.appServerVersion ?? "") ? info.appServerVersion : "unknown";
    throw new ConnectionError("incompatible", `Daemon ${found}. Expected ${supportedDaemonVersion}.`, found);
  }
  return { socket: info.socketPath, version: info.appServerVersion };
}

export async function ensureDaemon(daemon: HostDaemon, start: boolean): Promise<{ socket: string; version: string }> {
  try {
    return await probeDaemon(daemon);
  } catch (error) {
    if (!start || !(error instanceof ConnectionError) || error.code !== "daemon-stopped") throw error;
  }
  try {
    // Codex serializes managed starts for the same home and verifies readiness before returning.
    await daemonCommand(daemon, ["app-server", "daemon", "start"], 30_000);
  } catch {
    throw new ConnectionError("daemon-start");
  }
  return probeDaemon(daemon);
}

export async function enableRemoteControl(daemon: HostDaemon): Promise<void> {
  try {
    await daemonCommand(daemon, ["remote-control", "start"], 60_000);
  } catch {
    throw new ConnectionError("daemon-start");
  }
  await probeDaemon(daemon);
}

export async function checkContainerSocket(path: string): Promise<void> {
  if (!absolutePath(path) || !privateSocket(path)) {
    const info = await stat(path).catch(() => stat(dirname(path)).catch(() => undefined));
    const detail = !info ? "The relay directory is missing. Rebuild with the prepared local Dev Container profile."
      : info.uid !== process.getuid?.() ? `Relay owner UID ${info.uid}, current UID ${process.getuid?.()}. Configure a matching container user.`
        : "Check Manage WSL Startup on the host for a missing or inaccessible private socket.";
    throw new ConnectionError("container-socket", detail);
  }
  // Require an upstream handshake. A stale inode or an idle local relay is insufficient.
  await new Promise<void>((resolve, reject) => {
    const socket = new WebSocket("ws://localhost/rpc", {
      createConnection: () => connect(path), handshakeTimeout: 5000, perMessageDeflate: false,
    });
    socket.on("error", () => reject(new ConnectionError("container-socket")));
    socket.once("open", () => {
      socket.terminate();
      resolve();
    });
  });
}

export async function checkConnection(connection: Connection, start: boolean): Promise<{ socket: string; version?: string }> {
  await checkedBundleVersion(connection.original);
  if ("daemon" in connection) return ensureDaemon(connection.daemon, start);
  await checkContainerSocket(connection.socket);
  return { socket: connection.socket };
}

export function reportFailure(config: string, code: FailureCode): Promise<void> {
  // Last failure only. Keep local paths, command output and protocol data out of this file.
  return writePrivate(join(dirname(config), "failure.json"), JSON.stringify({ code, at: Date.now() }));
}

export async function lastFailure(installation: string): Promise<ConnectionError | undefined> {
  try {
    const launch = await readFile(join(installation, "launch-failure"), "utf8").catch(() => "");
    if (Object.hasOwn(messages, launch.trim())) return new ConnectionError(launch.trim() as FailureCode);
    const value = JSON.parse(await readFile(join(installation, "failure.json"), "utf8")) as { code: string };
    if (Object.hasOwn(messages, value.code)) return new ConnectionError(value.code as FailureCode);
  } catch {
    // A missing or stale diagnostic record is optional.
  }
}

export const connectionFile = "connection.json";
