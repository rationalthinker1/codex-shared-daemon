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

test(
  'rejoins a restarted daemon: fails open requests, replays the handshake and resumes threads',
  { timeout: 10000 },
  async (t) => {
    const { server, start } = await fixture(t);
    let connection = once(server, 'connection');
    const child = start();
    let [peer] = await connection;
    const output = nextLines(child.stdout);
    const read = async () => JSON.parse((await output.next()).value);
    const inbox = (socket) => {
      const queue = [];
      const waiting = [];
      socket.on('message', (data) => {
        const message = JSON.parse(data.toString());
        if (waiting.length) waiting.shift()(message);
        else queue.push(message);
      });
      return () => queue.length ? Promise.resolve(queue.shift()) : new Promise((done) => waiting.push(done));
    };
    let received = inbox(peer);

    const initialize = { id: 1, method: 'initialize', params: { clientInfo: { name: 'test' }, capabilities: null } };
    const initialized = '{"method":"initialized"}';
    const start_ = { id: 2, method: 'thread/start', params: { cwd: '/work', approvalPolicy: 'never', ephemeral: false } };
    child.stdin.write(JSON.stringify(initialize) + '\n' + initialized + '\n' + JSON.stringify(start_) + '\n');
    assert.equal((await received()).method, 'initialize');
    peer.send('{"id":1,"result":{}}');
    assert.deepEqual(await read(), { id: 1, result: {} });
    assert.equal((await received()).method, 'initialized');
    assert.equal((await received()).method, 'thread/start');
    peer.send('{"id":2,"result":{"thread":{"id":"t1","status":{"type":"idle"}}}}');
    assert.equal((await read()).id, 2);
    peer.send('{"method":"turn/started","params":{"threadId":"t1","turn":{"id":"u1","status":"inProgress"}}}');
    peer.send('{"id":7,"method":"item/commandExecution/requestApproval","params":{"threadId":"t1"}}');
    assert.equal((await read()).method, 'turn/started');
    assert.equal((await read()).id, 7);
    child.stdin.write('{"id":3,"method":"thread/read","params":{"threadId":"t1"}}\n');
    assert.equal((await received()).method, 'thread/read');

    // The daemon restarts: its connection drops without a close frame.
    connection = once(server, 'connection');
    peer.terminate();
    assert.deepEqual(await read(), {
      id: 3,
      error: { code: -32603, message: 'The shared Codex daemon restarted, usually to install an update. Retry thread/read.' },
    });
    assert.deepEqual(await read(), { method: 'serverRequest/resolved', params: { threadId: 't1', requestId: 7 } });

    [peer] = await connection;
    received = inbox(peer);
    const handshake = await received();
    assert.equal(handshake.method, 'initialize');
    assert.deepEqual(handshake.params, initialize.params);
    assert.match(handshake.id, /^codex-shared-daemon:/);
    peer.send(JSON.stringify({ id: handshake.id, result: {} }));
    assert.equal(JSON.stringify(await received()), initialized);
    const resume = await received();
    assert.equal(resume.method, 'thread/resume');
    assert.deepEqual(resume.params, { cwd: '/work', approvalPolicy: 'never', threadId: 't1', excludeTurns: true });
    // An answer to the old daemon's approval prompt has nowhere to go; a new request waits for the rejoin.
    child.stdin.write('{"id":7,"result":{"decision":"accept"}}\n{"id":4,"method":"thread/list","params":{}}\n');
    peer.send(JSON.stringify({ id: resume.id, result: { thread: { id: 't1', status: { type: 'idle' } } } }));

    const stopped = await read();
    assert.equal(stopped.method, 'turn/completed');
    assert.equal(stopped.params.turn.id, 'u1');
    assert.equal(stopped.params.turn.status, 'failed');
    assert.deepEqual(await read(), { method: 'thread/status/changed', params: { threadId: 't1', status: { type: 'idle' } } });
    assert.deepEqual(await received(), { id: 4, method: 'thread/list', params: {} });
    peer.send('{"id":4,"result":{"data":[]}}');
    assert.deepEqual(await read(), { id: 4, result: { data: [] } });

    const closed = once(child, 'close');
    child.stdin.end();
    assert.deepEqual(await closed, [0, null]);
  },
);

test(
  'exits promptly when the IDE closes while the daemon is still restarting',
  { timeout: 8000 },
  async (t) => {
    const { server, start, socket } = await fixture(t);
    const connection = once(server, 'connection');
    const child = start();
    const [peer] = await connection;
    await rm(socket);
    peer.terminate();
    await new Promise((done) => setTimeout(done, 600));
    assert.equal(child.exitCode, null, 'the bridge should wait for the daemon');
    const closed = once(child, 'close');
    const began = Date.now();
    child.stdin.end();
    assert.deepEqual(await closed, [0, null]);
    assert.ok(Date.now() - began < 4000);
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
      appServerVersion: '0.174.0',
      socketPath: socket,
    });
    await writeFile(fakeCodex, "#!/bin/sh\nprintf '%s\\n' '" + daemon + "'\n", {
      mode: 0o700,
    });
    await writeFile(
      original,
      "#!/bin/sh\nprintf 'codex-cli 0.173.0-alpha.4.1\\n'\n",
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
      'codex-cli 0.173.0-alpha.4.1\n',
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
