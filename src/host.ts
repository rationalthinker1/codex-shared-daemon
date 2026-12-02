import { once } from "node:events";
import { chmod, lstat, mkdir, rm } from "node:fs/promises";
import { connect, createServer, Socket } from "node:net";
import { dirname } from "node:path";
import { ConnectionError, ensureDaemon, readConnection, writePrivate } from "./connection";
import { privateSocket } from "./daemon";
import { hostHealthPath, profileId, type HostHealth } from "./health";

export async function privateDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new Error("Choose a private directory owned by the current WSL user.");
  }
}

export async function clearStaleSocket(path: string): Promise<void> {
  const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!existing) return;
  if (!existing.isSocket() || !privateSocket(path)) throw new Error("The relay path is already occupied.");
  const errorCode = await new Promise<string | undefined>((resolve) => {
    const socket = connect(path);
    socket.setTimeout(1000, () => { socket.destroy(); resolve(undefined); });
    socket.once("connect", () => { socket.destroy(); resolve(undefined); });
    socket.once("error", (error: NodeJS.ErrnoException) => resolve(error.code));
  });
  if (errorCode !== "ECONNREFUSED" && errorCode !== "ENOENT") throw new Error("The host relay is already running.");
  // Another service may already have replaced a stale inode.
  const current = await lstat(path).catch(() => undefined);
  if (current?.ino === existing.ino && current.dev === existing.dev) await rm(path);
}

export async function serveHost(config: string, endpoint: string): Promise<void> {
  const connection = await readConnection(config);
  if (!("daemon" in connection)) throw new Error("The host service requires a WSL daemon configuration.");
  const { daemon } = connection;
  if (Buffer.byteLength(endpoint) >= 108) throw new Error("The relay socket path is too long. Choose a shorter state directory.");
  process.umask(0o077);
  await privateDirectory(dirname(endpoint));
  await clearStaleSocket(endpoint);

  let pending: ReturnType<typeof ensureDaemon> | undefined;
  function refresh() {
    pending ??= ensureDaemon(daemon, true).finally(() => { pending = undefined; });
    return pending;
  }

  const peers = new Set<Socket>();
  const server = createServer({ pauseOnConnect: true }, (client) => {
    peers.add(client);
    client.once("close", () => peers.delete(client));
    client.on("error", () => client.destroy());
    void refresh().then(({ socket }) => {
      if (client.destroyed) return;
      const upstream = connect(socket);
      const timeout = setTimeout(() => upstream.destroy(), 5000);
      upstream.once("connect", () => clearTimeout(timeout));
      upstream.on("error", () => upstream.destroy());
      upstream.once("close", () => {
        clearTimeout(timeout);
        if (!upstream.readableEnded) client.destroy();
      });
      client.once("close", () => upstream.destroy());
      // Each client keeps an independent transport connection to the same daemon.
      client.pipe(upstream).pipe(client);
    }).catch(() => client.destroy());
  });
  server.maxConnections = 32;
  const listening = once(server, "listening");
  server.listen(endpoint);
  await listening;
  await chmod(endpoint, 0o600).catch((error) => { server.close(); throw error; });

  let lastFailure = "";
  const health = async () => {
    let observation: HostHealth;
    try {
      const { version } = await refresh();
      lastFailure = "";
      observation = { profile: profileId(daemon), version, result: "ready", at: Date.now() };
    } catch (error) {
      const code = error instanceof ConnectionError ? error.code : "daemon-query";
      if (code !== lastFailure) process.stderr.write(`codex-shared-daemon: ${code}\n`);
      lastFailure = code;
      observation = { profile: profileId(daemon), version: error instanceof ConnectionError ? error.version : undefined, result: code, at: Date.now() };
    }
    await writePrivate(hostHealthPath(endpoint), JSON.stringify(observation)).catch(() => undefined);
  };
  const timer = setInterval(() => void health(), 30_000);
  void health();
  const stop = () => {
    clearInterval(timer);
    for (const client of peers) client.destroy();
    server.close();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    await once(server, "close");
  } finally {
    clearInterval(timer);
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
  }
}
