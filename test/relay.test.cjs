const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { chmod, mkdtemp, rm, stat, writeFile } = require('node:fs/promises');
const { connect, createServer } = require('node:net');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { setTimeout: sleep } = require('node:timers/promises');

async function listener(directory, name) {
  const path = join(directory, name);
  const server = createServer((peer) => {
    peer.on('error', () => peer.destroy());
    peer.once('data', (data) => peer.end(name + ':' + data));
  });
  const ready = once(server, 'listening');
  server.listen(path);
  await ready;
  await chmod(path, 0o600);
  return { path, server };
}

async function exchange(path, message) {
  const chunks = [];
  const socket = connect(path);
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => chunks.push(chunk));
  socket.once('connect', () => socket.write(message));
  await once(socket, 'close');
  return chunks.join('');
}

test('the stable host relay discovers the current daemon socket on each new connection', { timeout: 10_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-relay-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const first = await listener(directory, 'first.sock');
  const second = await listener(directory, 'second.sock');
  t.after(() => { first.server.close(); second.server.close(); });
  const cli = join(directory, 'codex');
  const config = join(directory, 'connection.json');
  const relay = join(directory, 'mount', 'control.sock');
  const version = (socketPath) => JSON.stringify({ status: 'running', backend: 'pid', appServerVersion: '0.172.0', socketPath });
  await writeFile(cli, '#!/bin/sh\ncat "$CODEX_HOME/version.json"\n', { mode: 0o700 });
  await writeFile(config, JSON.stringify({ original: cli, daemon: { codex: cli, home: directory } }));
  await writeFile(join(directory, 'version.json'), version(first.path));
  const child = spawn(process.execPath, [resolve(__dirname, '../build/bridge.cjs'), '--serve', config, relay], { stdio: 'ignore' });
  const exit = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null) { child.kill(); await exit; } });

  let relayInfo;
  for (let attempt = 0; attempt < 100; attempt++) {
    relayInfo = await stat(relay).catch(() => undefined);
    if (relayInfo?.isSocket()) break;
    await sleep(25);
  }
  assert.ok(relayInfo?.isSocket(), 'host relay should listen');
  assert.equal(relayInfo.mode & 0o777, 0o600);
  assert.equal(await exchange(relay, 'first client'), 'first.sock:first client');
  await writeFile(join(directory, 'version.json'), version(second.path));
  assert.equal(await exchange(relay, 'second client'), 'second.sock:second client');
  assert.equal((await stat(relay)).ino, relayInfo.ino);
});
