import { once } from "node:events";
import { rm } from "node:fs/promises";
import { connect } from "node:net";
import { dirname, isAbsolute, join } from "node:path";
import { stdin, stdout, stderr } from "node:process";
import { type Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket, { createWebSocketStream } from "ws";
import { privateSocket } from "./daemon";
import {
  checkConnection, checkContainerSocket, ConnectionError, currentBundle, ensureDaemon, readConnection, reportFailure, writePrivate,
} from "./connection";
import { Session } from "./session";
import { serveHost } from "./host";
import { recordBridgeReady, remoteState, type RemoteState } from "./health";

// These are the size limits advertised by the tested Codex Unix transport.
const maxFrameBytes = 16 * 1024 * 1024;
const maxMessageBytes = 64 * 1024 * 1024;

async function* stdioLines(): AsyncGenerator<Buffer> {
  let parts: Buffer[] = [];
  let length = 0;
  for await (const chunk of stdin as AsyncIterable<Buffer>) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      const part = chunk.subarray(start, end);
      length += part.length;
      if (length > maxMessageBytes + 1) throw new Error("stdio message exceeds transport limit");
      if (part.length > 0) parts.push(part);
      if (newline === -1) break;
      const line = Buffer.concat(parts, length);
      if (line.length > 0) yield line;
      parts = [];
      length = 0;
      start = newline + 1;
    }
  }
  if (length > 0) yield Buffer.concat(parts, length);
}

function write(output: Writable, data: string): Promise<void> {
  return new Promise((resolve, reject) => {
    output.write(data, (error) => error ? reject(error) : resolve());
  });
}

async function openSocket(socketPath: string): Promise<WebSocket> {
  const socket = new WebSocket("ws://localhost/rpc", {
    createConnection: () => connect({ path: socketPath }),
    handshakeTimeout: 5000,
    perMessageDeflate: false,
    allowSynchronousEvents: false,
    maxPayload: maxMessageBytes,
  });
  await once(socket, "open");
  return socket;
}

async function sendLine(socket: WebSocket, line: Buffer): Promise<void> {
  for (let offset = 0; offset < line.length; offset += maxFrameBytes) {
    const end = Math.min(offset + maxFrameBytes, line.length);
    await new Promise<void>((resolve, reject) => {
      socket.send(line.subarray(offset, end), { binary: false, fin: end === line.length },
        (error) => error ? reject(error) : resolve());
    });
  }
}

function within<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

type Reopen = () => Promise<WebSocket>;

// The daemon updater waits up to 60 seconds for connections to close before it restarts.
const rejoinWindowMs = 120_000;
const rejoinReplyMs = 30_000;
// Stop rejoining a daemon that keeps dropping the connection.
const rejoinLimit = 3;
const rejoinLimitWindowMs = 10 * 60_000;

async function bridge(
  first: WebSocket, ready?: () => Promise<void>, remote?: (status: RemoteState) => void, reopen?: Reopen,
): Promise<void> {
  const session = new Session();
  let socket = first;
  // Set only while client lines may be sent: cleared the moment the connection drops.
  let connected: WebSocket | undefined = first;
  let usable: Promise<WebSocket> = Promise.resolve(first);
  const rejoins: number[] = [];
  let closing = false;
  let closeDeadline: NodeJS.Timeout | undefined;

  function close(): void {
    if (closing) return;
    closing = true;
    socket.close();
    closeDeadline = setTimeout(() => {
      socket.terminate();
      if (process.exitCode) process.exit();
    }, 2000);
  }

  function onInterrupt(): void {
    process.exitCode = 130;
    close();
  }

  function onTerminate(): void {
    process.exitCode = 143;
    close();
  }

  // Resolves when the daemon side ends; rejects only for faults a new connection cannot fix.
  async function receive(peer: WebSocket): Promise<void> {
    const frames = createWebSocketStream(peer, { readableObjectMode: true, highWaterMark: 1 });
    let fault: unknown;
    try {
      for await (const message of frames as AsyncIterable<unknown>) {
        if (typeof message !== "string" || message.includes("\n")) {
          fault = new Error("unexpected app-server message framing");
          break;
        }
        if (remote) {
          const status = remoteState(message);
          if (status) remote(status);
        }
        if (!session.fromServer(message)) continue;
        try {
          await write(stdout, message + "\n");
        } catch (error) {
          fault = error;
          break;
        }
      }
    } catch {
      // The daemon closed the connection without a clean WebSocket close.
    }
    if (fault) throw fault;
  }

  async function send(): Promise<"stdin"> {
    await ready?.();
    for await (const incoming of stdioLines()) {
      const line = incoming.at(-1) === 13 ? incoming.subarray(0, -1) : incoming;
      if (line.length === 0) continue;
      if (line.length > maxMessageBytes) throw new Error("stdio message exceeds transport limit");
      while (!connected) await usable;
      const peer = connected;
      if (!session.fromClient(line.toString())) continue;
      // A line lost with a dropped connection is accounted for: an unanswered request gets an error reply.
      await sendLine(peer, line).catch((error: unknown) => {
        if (peer === connected && peer.readyState === WebSocket.OPEN) throw error;
      });
    }
    return "stdin";
  }

  async function rejoin(): Promise<{ receiving: Promise<void> }> {
    connected = undefined;
    let open!: (peer: WebSocket) => void;
    usable = new Promise((resolve) => { open = resolve; });
    const now = Date.now();
    rejoins.push(now);
    while ((rejoins[0] ?? now) < now - rejoinLimitWindowMs) rejoins.shift();
    if (!reopen || rejoins.length > rejoinLimit) throw new Error("app-server disconnected");
    for (const line of session.disconnected()) await write(stdout, line + "\n");

    const deadline = now + rejoinWindowMs;
    let delay = 250;
    let peer: WebSocket;
    for (;;) {
      try {
        peer = await reopen();
        break;
      } catch (error) {
        if (closing || Date.now() + delay > deadline) throw error;
        await sleep(delay);
        delay = Math.min(delay * 2, 2000);
      }
    }
    if (closing) {
      peer.terminate();
      throw new Error("closing");
    }
    socket = peer;
    const receiving = receive(peer);
    const lost = receiving.then(() => { throw new Error("app-server disconnected"); });
    lost.catch(() => undefined);
    const call = async (method: string, params: unknown) => {
      const { line, reply } = session.request(method, params);
      await sendLine(peer, Buffer.from(line));
      return within(Promise.race([reply, lost]), rejoinReplyMs, `${method} timed out`);
    };
    await session.rejoin(call, (line) => sendLine(peer, Buffer.from(line)),
      (line) => write(stdout, line + "\n"));
    connected = peer;
    open(peer);
    return { receiving };
  }

  // A failed stdout write is also delivered as a stream event by Node.
  const onOutputError = (): void => socket.terminate();
  stdout.on("error", onOutputError);
  process.once("SIGINT", onInterrupt);
  process.once("SIGTERM", onTerminate);
  const sending = send();
  sending.catch(() => undefined);
  try {
    let receiving = receive(first);
    for (;;) {
      const ended = await Promise.race([receiving.then(() => "socket" as const), sending]);
      if (ended === "stdin") {
        close();
        await receiving;
        return;
      }
      if (closing) return;
      const attempt = rejoin();
      // Stdin can end mid-rejoin; the abandoned attempt then fails when its socket is terminated.
      attempt.catch(() => undefined);
      const next = await Promise.race([attempt, sending]);
      if (next === "stdin") {
        close();
        return;
      }
      receiving = next.receiving;
    }
  } catch (error) {
    if (!closing) throw error;
  } finally {
    clearTimeout(closeDeadline);
    stdin.destroy();
    socket.terminate();
    process.removeListener("SIGINT", onInterrupt);
    process.removeListener("SIGTERM", onTerminate);
  }
}

async function launchManaged(config: string): Promise<void> {
  let phoneRecords = Promise.resolve();
  try {
    if (Number(process.versions.node.split(".")[0]) < 22) throw new ConnectionError("node-missing");
    const connection = await readConnection(config).catch(() => { throw new ConnectionError("setup-required"); });
    // A version notice is advisory: Diagnose shows it, and the connection proceeds either way.
    const connect = async () => openSocket((await checkConnection(connection, true)).socket);
    const socket = await connect().catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "ECONNREFUSED" && error.code !== "ENOENT") throw error;
      // Retry before any stdin is consumed.
      await sleep(200);
      return connect();
    });
    // After a daemon restart the bridge rejoins with the saved session state (see session.ts).
    // The bundle was checked at launch and may since have been replaced by an extension update.
    const reopen = async () => openSocket("daemon" in connection
      ? (await ensureDaemon(connection.daemon, true)).socket
      : (await checkContainerSocket(connection.socket), connection.socket));
    await bridge(socket, async () => {
      await rm(join(dirname(config), "failure.json"), { force: true }).catch(() => undefined);
      await recordBridgeReady(dirname(config)).catch(() => undefined);
    }, (status) => {
      const record = JSON.stringify({ status, at: Date.now() });
      phoneRecords = phoneRecords.then(async () => {
        await writePrivate(join(dirname(config), "phone-health.json"), record);
        if (status === "connected") await writePrivate(join(dirname(config), "phone-ready.json"), record);
      }).catch(() => undefined);
    }, reopen);
  } catch (error) {
    const failure = error instanceof ConnectionError ? error : new ConnectionError("connection-lost");
    await reportFailure(config, failure.code).catch(() => undefined);
    throw failure;
  }
}

async function main(): Promise<void> {
  const [socket, config, endpoint] = process.argv.slice(2);
  if (socket === "--serve" && config && endpoint) return serveHost(config, endpoint);
  if (socket === "--managed" && config) return launchManaged(config);
  if (socket === "--bundle" && config) {
    stdout.write(`${await currentBundle((await readConnection(config)).original)}\n`);
    return;
  }
  if (!socket || !isAbsolute(socket)) {
    stderr.write("codex-shared-daemon: an absolute Unix socket path is required.\n");
    process.exitCode = 64;
    return;
  }
  if (!privateSocket(socket)) {
    stderr.write("codex-shared-daemon: a private app-server socket is unavailable. Check codex app-server daemon version.\n");
    process.exitCode = 1;
    return;
  }
  await bridge(await openSocket(socket), undefined, undefined, async () => {
    if (!privateSocket(socket)) throw new Error("private app-server socket is unavailable");
    return openSocket(socket);
  });
}

void main().catch((error: unknown) => {
  const message = error instanceof ConnectionError || (process.argv[2] === "--serve" && error instanceof Error)
    ? error.message : "App-server connection or framing failed. Check the selected daemon.";
  stderr.write(`codex-shared-daemon: ${message}\n`);
  process.exitCode = 1;
});
