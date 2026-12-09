import { once } from "node:events";
import { rm } from "node:fs/promises";
import { connect } from "node:net";
import { dirname, isAbsolute, join } from "node:path";
import { stdin, stdout, stderr } from "node:process";
import { type Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket, { createWebSocketStream } from "ws";
import { privateSocket } from "./daemon";
import { checkConnection, ConnectionError, currentBundle, readConnection, reportFailure, writePrivate } from "./connection";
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

async function bridge(socket: WebSocket, ready?: () => Promise<void>, remote?: (status: RemoteState) => void): Promise<void> {
  const frames = createWebSocketStream(socket, { readableObjectMode: true, highWaterMark: 1 });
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

  async function receive(): Promise<"socket"> {
    for await (const message of frames as AsyncIterable<unknown>) {
      if (typeof message !== "string" || message.includes("\n")) {
        throw new Error("unexpected app-server message framing");
      }
      if (remote) {
        const status = remoteState(message);
        if (status) remote(status);
      }
      await write(stdout, message + "\n");
    }
    return "socket";
  }

  async function send(): Promise<"stdin"> {
    await ready?.();
    for await (const incoming of stdioLines()) {
      const line = incoming.at(-1) === 13 ? incoming.subarray(0, -1) : incoming;
      if (line.length === 0) continue;
      if (line.length > maxMessageBytes) throw new Error("stdio message exceeds transport limit");
      for (let offset = 0; offset < line.length; offset += maxFrameBytes) {
        const end = Math.min(offset + maxFrameBytes, line.length);
        await new Promise<void>((resolve, reject) => {
          socket.send(line.subarray(offset, end), { binary: false, fin: end === line.length },
            (error) => error ? reject(error) : resolve());
        });
      }
    }
    return "stdin";
  }

  // A failed stdout write is also delivered as a stream event by Node.
  const onOutputError = (): void => socket.terminate();
  stdout.on("error", onOutputError);
  process.once("SIGINT", onInterrupt);
  process.once("SIGTERM", onTerminate);
  try {
    const receiving = receive();
    const first = await Promise.race([receiving, send()]);
    if (first === "stdin") {
      close();
      await receiving;
    } else if (!closing) {
      throw new Error("app-server disconnected");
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
      // Retry before any stdin is consumed. A connected session is never replayed.
      await sleep(200);
      return connect();
    });
    await bridge(socket, async () => {
      await rm(join(dirname(config), "failure.json"), { force: true }).catch(() => undefined);
      await recordBridgeReady(dirname(config)).catch(() => undefined);
    }, (status) => {
      const record = JSON.stringify({ status, at: Date.now() });
      phoneRecords = phoneRecords.then(async () => {
        await writePrivate(join(dirname(config), "phone-health.json"), record);
        if (status === "connected") await writePrivate(join(dirname(config), "phone-ready.json"), record);
      }).catch(() => undefined);
    });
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
  await bridge(await openSocket(socket));
}

void main().catch((error: unknown) => {
  const message = error instanceof ConnectionError || (process.argv[2] === "--serve" && error instanceof Error)
    ? error.message : "App-server connection or framing failed. Check the selected daemon.";
  stderr.write(`codex-shared-daemon: ${message}\n`);
  process.exitCode = 1;
});
