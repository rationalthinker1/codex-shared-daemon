import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative } from "node:path";
import { promisify } from "node:util";
import WebSocket from "ws";
import { DaemonInfo, privateSocket } from "./daemon";
import { pairProblem } from "./launcher";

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
  "incompatible": "The official Codex extension started Codex in an unfamiliar way, so the shared daemon refused it. Check for a companion update or restore the previous setting.",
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

async function executable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

// VS Code lists each installed extension's current folder here and drops the old one on update.
async function listedFolder(extensions: string, saved: string): Promise<string | undefined> {
  const entries = JSON.parse(await readFile(join(extensions, "extensions.json"), "utf8")) as unknown;
  if (!Array.isArray(entries)) return;
  let found: { id: string; folder: string } | undefined;
  for (const entry of entries as { identifier?: { id?: unknown }; relativeLocation?: unknown }[]) {
    const id = entry?.identifier?.id;
    const folder = entry?.relativeLocation;
    if (typeof id !== "string" || typeof folder !== "string" || !folder || basename(folder) !== folder) continue;
    const prefix = `${id.toLowerCase()}-`;
    if (!saved.toLowerCase().startsWith(prefix) || !folder.toLowerCase().startsWith(prefix)) continue;
    if (!found || id.length > found.id.length) found = { id, folder };
  }
  return found?.folder;
}

/**
 * The official extension's current Codex executable. Extension updates install into a new
 * versioned folder and delete the old one, so the saved path is only a starting point.
 */
export async function currentBundle(original: string): Promise<string> {
  // The saved path is <extensions>/<id>-<version>[-<platform>]/bin/<platform>/codex.
  const folder = dirname(dirname(dirname(original)));
  const extensions = dirname(folder);
  const listed = await listedFolder(extensions, basename(folder)).catch(() => undefined);
  const candidates = listed ? [join(extensions, listed, relative(folder, original)), original] : [original];
  for (const candidate of candidates) if (await executable(candidate)) return candidate;
  throw new ConnectionError("bundle-missing");
}

/** The current bundle's version. Fails only when the bundle cannot be found or run. */
export async function checkedBundleVersion(original: string): Promise<string> {
  try {
    return await executableVersion(await currentBundle(original));
  } catch {
    throw new ConnectionError("bundle-missing");
  }
}

// The saved CLI can disappear when Codex is reinstalled elsewhere (npm prefix, version manager).
// Fall back to codex on the saved PATH, then to the daemon's own managed package.
async function daemonCodex(daemon: HostDaemon): Promise<string> {
  const candidates = [
    daemon.codex,
    ...(daemon.path ?? process.env.PATH ?? "").split(delimiter).filter(absolutePath).map((directory) => join(directory, "codex")),
    join(daemon.home, "packages", "app-server-daemon", "current", "bin", "codex"),
  ];
  for (const path of candidates) {
    try {
      await access(path, constants.X_OK);
      if ((await stat(path)).isFile()) return path;
    } catch {
      // Try the next candidate.
    }
  }
  return daemon.codex;
}

async function daemonCommand(daemon: HostDaemon, args: string[], timeout: number) {
  return run(await daemonCodex(daemon), args, {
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
  const version = info.appServerVersion ?? "";
  return { socket: info.socketPath, version: /^[\w.-]+$/.test(version) ? version : "unknown" };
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

/**
 * Confirms Codex can run and reach the daemon. A version pair outside the tested range is
 * returned as an advisory warning rather than thrown: the pair usually works, and blocking it
 * turned every extension update into an outage.
 */
export async function checkConnection(
  connection: Connection, start: boolean,
): Promise<{ socket: string; version?: string; warning?: string }> {
  const bundle = await checkedBundleVersion(connection.original);
  if ("daemon" in connection) {
    const daemon = await ensureDaemon(connection.daemon, start);
    return { ...daemon, warning: pairProblem(bundle, daemon.version) };
  }
  await checkContainerSocket(connection.socket);
  return { socket: connection.socket, warning: pairProblem(bundle) };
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
