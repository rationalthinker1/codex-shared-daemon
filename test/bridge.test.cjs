const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { chmod, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { parse } = require('jsonc-parser');
const { WebSocketServer } = require('ws');

const dist = resolve(__dirname, '../dist');
const launch = resolve(__dirname, '../bin/launch');
const launchArgs = [
  '-c',
  'features.code_mode_host=true',
  '-c',
  'features.windows_sandbox_service=true',
  'app-server',
  '--analytics-default-enabled',
];

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'codex-bridge-unit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const socket = join(dir, 'control.sock');
  const server = new WebSocketServer({ path: '/rpc', noServer: true });
  const http = require('node:http').createServer();
  http.on('upgrade', (request, net, head) => {
    server.handleUpgrade(request, net, head, (peer) =>
      server.emit('connection', peer, request),
    );
  });
  const listening = once(http, 'listening');
  http.listen(socket);
  await listening;
  await chmod(socket, 0o600);
  t.after(() => {
    for (const peer of server.clients) peer.terminate();
    server.close();
    http.close();
  });

  function start(args = launchArgs, original = '/bin/echo') {
    const child = spawn(launch, [
      process.execPath,
      join(dist, 'bridge.js'),
      socket,
      original,
      ...args,
    ], { env: { ...process.env, CODEX_HOME: dir } });
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL');
    });
    return child;
  }
  return { dir, socket, server, start };
}

test(
  'preserves JSONL payload bytes, request IDs and approval responses',
  { timeout: 6000 },
  async (t) => {
    const { server, start } = await fixture(t);
    const connected = once(server, 'connection');
    const child = start();
    const [peer] = await connected;
    const input = nextLines(child.stdout);
    const request = '{"id":"abc","method":"initialize","params":{"test":"é"}}';
    const approval =
      '{"id":13,"method":"item/commandExecution/requestApproval","params":{}}';
    const reply = '{"id":13,"result":{"decision":"decline"}}';
    const toSocket = [];
    peer.on('message', (data, binary) =>
      toSocket.push([data.toString(), binary]),
    );
    const twoMessages = new Promise((done) =>
      peer.on('message', () => {
        if (toSocket.length === 2) done();
      }),
    );

    const bytes = Buffer.from(request + '\r\n\n' + reply + '\n');
    const split = bytes.indexOf(0xc3) + 1;
    child.stdin.write(bytes.subarray(0, split));
    child.stdin.write(bytes.subarray(split));
    peer.send(approval);
    peer.send('{"id":"abc","result":{}}');
    assert.equal(await input.next().then(({ value }) => value), approval);
    assert.equal(
      await input.next().then(({ value }) => value),
      '{"id":"abc","result":{}}',
    );
    await twoMessages;
    assert.deepEqual(toSocket, [
      [request, false],
      [reply, false],
    ]);

    const closed = once(child, 'close');
    child.stdin.end();
    assert.deepEqual(await closed, [0, null]);
  },
);

function nextLines(stream) {
  return require('node:readline')
    .createInterface({ input: stream })
    [Symbol.asyncIterator]();
}

test(
  'sends a large JSONL message as one fragmented WebSocket text message',
  { timeout: 6000 },
  async (t) => {
    const { server, start } = await fixture(t);
    const connected = once(server, 'connection');
    const child = start();
    const [peer] = await connected;
    const payload = Buffer.from(
      '{"id":1,"params":"' + 'a'.repeat(16 * 1024 * 1024) + '"}',
    );
    const received = once(peer, 'message');
    child.stdin.write(payload);
    child.stdin.write('\n');
    const [data, binary] = await received;
    assert.equal(binary, false);
    assert.ok(payload.equals(data));
    const closed = once(child, 'close');
    child.stdin.end();
    assert.deepEqual(await closed, [0, null]);
  },
);

test(
  'forwards unrelated commands and rejects an unrecognized app-server launch',
  { timeout: 6000 },
  async (t) => {
    const { start } = await fixture(t);
    const probe = start(['exec', 'app-server']);
    const output = nextLines(probe.stdout);
    assert.equal((await output.next()).value, 'exec app-server');
    const result = start(['app-server', '--listen', 'unix://']);
    const errors = nextLines(result.stderr);
    const exit = once(result, 'close');
    assert.match((await errors.next()).value, /unsupported app-server launch/);
    assert.deepEqual(await exit, [64, null]);
  },
);

test(
  'rejects an unavailable or group-accessible socket with clean stdout',
  { timeout: 6000 },
  async (t) => {
    const { start, socket } = await fixture(t);
    for (const mode of [0o660, null]) {
      if (mode === null) await rm(socket);
      else await chmod(socket, mode);
      const result = start();
      const errors = nextLines(result.stderr);
      const output = nextLines(result.stdout);
      const exit = once(result, 'close');
      assert.match(
        (await errors.next()).value,
        /private app-server socket is unavailable/,
      );
      assert.equal((await output.next()).done, true);
      assert.deepEqual(await exit, [1, null]);
    }
  },
);

test(
  'bounds SIGTERM shutdown when the IDE has stopped reading stdout',
  { timeout: 6000 },
  async (t) => {
    const { start, server } = await fixture(t);
    const connection = once(server, 'connection');
    const child = start();
    const [peer] = await connection;
    peer.send('{"result":"' + 'a'.repeat(3 * 1024 * 1024) + '"}');
    await new Promise((done) => setTimeout(done, 150));
    const closed = once(child, 'exit');
    child.kill('SIGTERM');
    assert.deepEqual(await closed, [143, null]);
    assert.equal(server.clients.size, 0);
  },
);

test(
  'installation is idempotent and rollback keeps unrelated settings edits',
  { timeout: 6000 },
  async (t) => {
    const { dir, socket } = await fixture(t);
    const settings = join(dir, 'settings.json');
    const fakeCodex = join(dir, 'version-provider');
    const original = join(dir, "bundle's codex");
    const base =
      '{\n  // Existing settings comment\n  "unrelated": true,\n  "chatgpt.cliExecutable": null,\n}\n';
    await writeFile(settings, base);
    const daemon = JSON.stringify({
      status: 'running',
      backend: 'pid',
      appServerVersion: '0.172.0',
      socketPath: socket,
    });
    await writeFile(fakeCodex, "#!/bin/sh\nprintf '%s\\n' '" + daemon + "'\n", {
      mode: 0o700,
    });
    await writeFile(
      original,
      "#!/bin/sh\nprintf 'codex-cli 0.171.0-alpha.13.2\\n'\n",
      { mode: 0o700 },
    );
    function settingsCommand(action, args = []) {
      const result = spawnSync(
        process.execPath,
        [
          join(dist, 'settings.js'),
          action,
          '--settings',
          settings,
          '--codex',
          fakeCodex,
          '--original',
          original,
          ...args,
        ],
        { encoding: 'utf8' },
      );
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    }
    settingsCommand('install', ['--dry-run']);
    assert.equal(await readFile(settings, 'utf8'), base);
    const first = settingsCommand('install');
    const backup = /Backup saved at (.+)\n/.exec(first)[1];
    assert.equal(await readFile(backup, 'utf8'), base);
    const edited = await readFile(settings, 'utf8');
    assert.match(edited, /Existing settings comment/);
    const wrapper = parse(edited)['chatgpt.cliExecutable'];
    assert.equal(
      spawnSync(wrapper, ['--version'], { encoding: 'utf8' }).stdout,
      'codex-cli 0.171.0-alpha.13.2\n',
    );
    t.after(() => rm(resolve(wrapper, '..'), { recursive: true, force: true }));
    assert.doesNotMatch(settingsCommand('install'), /Backup saved/);
    assert.equal(await readFile(settings, 'utf8'), edited);
    await writeFile(
      settings,
      edited.replace('"unrelated": true', '"unrelated": false'),
    );
    settingsCommand('uninstall');
    assert.deepEqual(parse(await readFile(settings, 'utf8')), {
      unrelated: false,
      'chatgpt.cliExecutable': null,
    });
  },
);
