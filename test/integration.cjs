const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { test } = require('node:test');
const { delimiter, dirname, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { mkdtemp, writeFile, rm, stat, mkdir } = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const { once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const { createInterface } = require('node:readline');
const WebSocket = require('ws');
const codex =
  process.env.CODEX_TEST_BIN ??
  execFileSync('which', ['codex'], { encoding: 'utf8' }).trim();
const launch = resolve(__dirname, '../bin/launch');
const bridge = resolve(__dirname, '../build/bridge.cjs');
const disposable = [];
let home;
let httpServer;
let upstreamCalls = 0;
let responseHold;
let nextCommand;
function proc(args, options = {}, executable = codex) {
  const p = spawn(executable, args, {
    env: {
      HOME: home,
      CODEX_HOME: home + '/codex',
      PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
      LANG: 'C.UTF-8',
    },
    cwd: home,
    ...options,
  });
  p.stderr.resume();
  p.on('error', console.error);
  disposable.push(p);
  return p;
}
function peer(send, on) {
  let messages = [];
  let id = 0;
  on((message) => messages.push(JSON.parse(message)));
  async function find(p) {
    for (let attempt = 0; attempt < 150; attempt++) {
      const index = messages.findIndex(p);
      if (index >= 0) return messages.splice(index, 1)[0];
      await sleep(60);
    }
    throw Error(
      'timed out waiting for RPC; methods: ' +
        messages.map((x) => x.method || x.id).join(', '),
    );
  }
  return {
    request(method, params = {}) {
      const localId = ++id;
      send(JSON.stringify({ id: localId, method, params }));
      return find(
        (message) =>
          message.id === localId && ('result' in message || 'error' in message),
      );
    },
    reply(id, result) {
      send(JSON.stringify({ id, result }));
    },
    waitForMethod(method) {
      return find((message) => message.method === method);
    },
    notify(method) {
      send(JSON.stringify({ method }));
    },
    event(method, p = () => true) {
      return find((message) => message.method === method && p(message.params));
    },
  };
}
function ok(response) {
  assert.ok(!response.error, response.error && response.error.message);
  return response.result;
}
async function init(peer, name = 'disposable-terminal-client') {
  const result = ok(
    await peer.request('initialize', {
      clientInfo: {
        name,
        title: 'Disposable integration client',
        version: '26.51120.50957',
      },
      capabilities: {
        experimentalApi: true,
        extensions: { 'openai/elicitation': { form: {} } },
        mcpServerOpenaiFormElicitation: true,
        requestAttestation: false,
      },
    }),
  );
  peer.notify('initialized');
  return result;
}
async function openWs(sock, name) {
  const ws = new WebSocket('ws://localhost/rpc', {
    createConnection: () => net.connect(sock),
    perMessageDeflate: false,
    handshakeTimeout: 3000,
  });
  const client = peer(
    (x) => ws.send(x),
    (fn) => ws.on('message', fn),
  );
  await once(ws, 'open');
  await init(client, name);
  return {
    client,
    async close() {
      const closed = once(ws, 'close');
      ws.close();
      await closed;
    },
  };
}
function openStdio(p) {
  const input = createInterface({ input: p.stdout });
  return peer(
    (x) => p.stdin.write(x + '\n'),
    (fn) => input.on('line', fn),
  );
}
async function openBridge(socket) {
  const child = proc(
    [
      process.execPath,
      bridge,
      socket,
      codex,
      '-c',
      'features.code_mode_host=true',
      '-c',
      'features.windows_sandbox_service=true',
      'app-server',
      '--analytics-default-enabled',
    ],
    { stdio: 'pipe' },
    launch,
  );
  const client = openStdio(child);
  await init(client, 'VS Code');
  return {
    client,
    async close() {
      const closed = once(child, 'close');
      child.kill('SIGTERM');
      const [code, signal] = await closed;
      assert.equal(signal, null);
      assert.equal(code, 143);
    },
  };
}
const turn = (client, threadId, text) =>
  client.request('turn/start', {
    threadId,
    input: [{ type: 'text', text, text_elements: [] }],
  });
function sse(out, data) {
  out.write('data: ' + JSON.stringify(data) + '\n\n');
}
async function main(t) {
  home = await mkdtemp(resolve(tmpdir(), 'codex-bridge-test-'));
  await mkdir(home + '/codex');
  httpServer = http
    .createServer(async (req, res) => {
      for await (const _ of req) {
      }
      if (req.method !== 'POST' || req.url !== '/v1/responses') {
        res.writeHead(404).end();
        return;
      }
      const n = ++upstreamCalls;
      const id = 'r' + n;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      sse(res, { type: 'response.created', response: { id } });
      if (nextCommand) {
        const argumentsForCommand = nextCommand;
        nextCommand = undefined;
        sse(res, {
          type: 'response.output_item.done',
          item: {
            type: 'function_call',
            call_id: 'command-' + n,
            name: 'exec_command',
            arguments: JSON.stringify({
              workdir: home,
              yield_time_ms: 5000,
              ...argumentsForCommand,
            }),
          },
        });
        sse(res, {
          type: 'response.completed',
          response: {
            id,
            usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
          },
        });
        res.end();
        return;
      }
      const item = {
        type: 'message',
        role: 'assistant',
        id: 'm' + n,
        content: [{ type: 'output_text', text: '' }],
      };
      sse(res, { type: 'response.output_item.added', item });
      sse(res, { type: 'response.output_text.delta', delta: 'fixture' });
      if (responseHold) await responseHold;
      sse(res, {
        type: 'response.output_item.done',
        item: { ...item, content: [{ type: 'output_text', text: 'fixture' }] },
      });
      sse(res, {
        type: 'response.completed',
        response: {
          id,
          usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        },
      });
      res.end();
    })
    .listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  const port = httpServer.address().port;
  await writeFile(
    home + '/codex/config.toml',
    `model = "mock-model"
model_provider = "mock_provider"
approval_policy = "on-request"
sandbox_mode = "read-only"
[analytics]
enabled = false
[model_providers.mock_provider]
name = "Disposable local fixture"
base_url = "http://127.0.0.1:${port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
`,
  );
  const socket = home + '/m.sock';
  const server = proc(['app-server', '--listen', 'unix://' + socket], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  for (let i = 0; i < 100; i++) {
    if (
      await stat(socket).then(
        (p) => p.isSocket(),
        () => false,
      )
    )
      break;
    await sleep(60);
  }
  const raw = proc(['app-server', 'proxy', '--sock', socket], {
    stdio: 'pipe',
  });
  let rawBytes = 0;
  raw.stdout.on('data', (c) => (rawBytes += c.length));
  raw.stdin.end(
    JSON.stringify({
      method: 'initialize',
      id: 1,
      params: { clientInfo: { name: 'fixture', version: '1' } },
    }) + '\n',
  );
  await once(raw, 'close');
  assert.equal(rawBytes, 0);
  t.diagnostic(
    'PASS native proxy relayed raw JSONL but daemon returned no initialize response',
  );
  const a = await openBridge(socket);
  const b = await openWs(socket, 'codex_chatgpt_android_remote');
  t.diagnostic(
    'PASS two independently initialized IDE-shaped bridge and Android-shaped WebSocket client',
  );
  const id = ok(
    await a.client.request('thread/start', {
      cwd: home,
      model: 'mock-model',
      historyMode: 'paginated',
    }),
  ).thread.id;
  ok(await turn(a.client, id, 'disposable first turn'));
  await a.client.event('turn/completed');
  const other = proc(['app-server'], { stdio: 'pipe' });
  const conflicting = openStdio(other);
  await init(conflicting);
  const read = ok(
    await conflicting.request('thread/read', {
      threadId: id,
      includeTurns: true,
    }),
  );
  assert.equal(read.thread.id, id);
  const resumeConflict = await conflicting.request('thread/resume', {
    threadId: id,
    excludeTurns: true,
  });
  assert.equal(resumeConflict.error.code, -32600);
  assert.match(resumeConflict.error.message, /already has an active writer/);
  t.diagnostic(
    'PASS second process can read saved thread but resume returns the writer conflict',
  );
  const resumed = ok(
    await b.client.request('thread/resume', {
      threadId: id,
      excludeTurns: true,
    }),
  );
  assert.equal(resumed.thread.id, id);
  assert.ok(resumed.thread.status);
  const history = ok(
    await b.client.request('thread/turns/list', {
      threadId: id,
      itemsView: 'full',
    }),
  );
  assert.ok(
    history.data.some(({ items }) =>
      items.some(
        (item) =>
          item.type === 'userMessage' &&
          item.content.some(
            (part) =>
              part.type === 'text' && part.text === 'disposable first turn',
          ),
      ),
    ),
  );
  t.diagnostic(
    'PASS second client resumes the live thread and reads the original message',
  );
  let releaseResponse;
  responseHold = new Promise((resolve) => (releaseResponse = resolve));
  const turnB = ok(await turn(b.client, id, 'second client starts turn')).turn
    .id;
  await Promise.all([
    a.client.event('item/agentMessage/delta', (p) => p.turnId === turnB),
    b.client.event('item/agentMessage/delta', (p) => p.turnId === turnB),
  ]);
  const turnA = ok(
    await turn(a.client, id, 'first client submits while the turn is active'),
  ).turn.id;
  assert.equal(turnA, turnB);
  t.diagnostic(
    'PASS both clients receive streaming deltas; active second submission steers the same turn',
  );
  await a.close();
  releaseResponse();
  responseHold = undefined;
  await b.client.event('turn/completed', (p) => p.turn.id === turnB);
  assert.equal(server.exitCode, null);
  const c = await openBridge(socket);
  ok(
    await c.client.request('thread/resume', {
      threadId: id,
      excludeTurns: true,
    }),
  );
  ok(await turn(c.client, id, 'reconnected client starts another turn'));
  const reconnectedTurn = (await c.client.event('turn/completed')).params.turn
    .id;
  await b.client.event('turn/completed', (p) => p.turn.id === reconnectedTurn);
  t.diagnostic(
    'PASS disconnect leaves active work and server running; reconnected client can continue the same thread',
  );
  nextCommand = {
    cmd: 'printf fixture',
    sandbox_permissions: 'require_escalated',
    justification: 'Disposable approval fixture',
  };
  const approvalTurn = ok(
    await turn(c.client, id, 'request the disposable approval fixture'),
  ).turn.id;
  const requestMethod = 'item/commandExecution/requestApproval';
  const requests = await Promise.all([
    b.client.waitForMethod(requestMethod),
    c.client.waitForMethod(requestMethod),
  ]);
  assert.equal(requests[0].id, requests[1].id);
  b.client.reply(requests[0].id, { decision: 'decline' });
  await b.client.event('turn/completed', (p) => p.turn.id === approvalTurn);
  await c.client.event('turn/completed', (p) => p.turn.id === approvalTurn);
  t.diagnostic(
    'PASS both subscribers receive server-initiated command approval with the same ID; other subscriber declines and both see completion',
  );
  responseHold = new Promise((resolve) => (releaseResponse = resolve));
  const interruptTurn = ok(
    await turn(c.client, id, 'start then interrupt this fixture'),
  ).turn.id;
  await b.client.event(
    'item/agentMessage/delta',
    (p) => p.turnId === interruptTurn,
  );
  ok(
    await b.client.request('turn/interrupt', {
      threadId: id,
      turnId: interruptTurn,
    }),
  );
  const interrupted = await c.client.event(
    'turn/completed',
    (p) => p.turn.id === interruptTurn,
  );
  assert.equal(interrupted.params.turn.status, 'interrupted');
  releaseResponse();
  responseHold = undefined;
  t.diagnostic('PASS one subscriber interrupts a turn started by the other');
  nextCommand = { cmd: "printf 'fixture command started'; sleep 10" };
  const commandTurn = ok(
    await turn(c.client, id, 'run the disposable sandboxed command'),
  ).turn.id;
  const execution = await b.client.event(
    'item/started',
    (params) =>
      params.turnId === commandTurn && params.item.type === 'commandExecution',
  );
  assert.equal(execution.params.item.status, 'inProgress');
  assert.ok(execution.params.item.processId);
  ok(
    await b.client.request('turn/interrupt', {
      threadId: id,
      turnId: commandTurn,
    }),
  );
  const commandInterrupted = await c.client.event(
    'turn/completed',
    (params) => params.turn.id === commandTurn,
  );
  assert.equal(commandInterrupted.params.turn.status, 'interrupted');
  t.diagnostic(
    'PASS the other client sees the sandboxed command in progress and interrupts the active turn',
  );

  const anotherProject = resolve(home, 'second-project');
  await mkdir(anotherProject);
  const d = await openBridge(socket);
  const secondThread = ok(
    await d.client.request('thread/start', {
      cwd: anotherProject,
      model: 'mock-model',
      historyMode: 'paginated',
    }),
  ).thread;
  assert.notEqual(secondThread.id, id);
  assert.equal(secondThread.cwd, anotherProject);
  assert.equal(
    ok(await c.client.request('thread/read', { threadId: id })).thread.id,
    id,
  );
  const isolatedTurn = ok(
    await turn(d.client, secondThread.id, 'second project fixture'),
  ).turn.id;
  await d.client.event('turn/completed', (p) => p.turn.id === isolatedTurn);
  t.diagnostic(
    'PASS two IDE bridge processes use independent project threads in one server',
  );
  responseHold = new Promise((resolve) => (releaseResponse = resolve));
  const lastTurn = ok(
    await turn(c.client, id, 'disconnect other client mid-turn'),
  ).turn.id;
  await b.client.event('item/agentMessage/delta', (p) => p.turnId === lastTurn);
  await b.close();
  releaseResponse();
  responseHold = undefined;
  await c.client.event('turn/completed', (p) => p.turn.id === lastTurn);
  t.diagnostic(
    'PASS disconnect of the Android-shaped client leaves the IDE turn running',
  );
  await Promise.all([c.close(), d.close()]);
  assert.equal(server.exitCode, null);

  const e = await openBridge(socket);
  const kept = ok(
    await e.client.request('thread/start', {
      cwd: home,
      model: 'mock-model',
      historyMode: 'paginated',
    }),
  ).thread.id;
  ok(await turn(e.client, kept, 'before the restart'));
  await e.client.event('turn/completed');
  let release;
  responseHold = new Promise((done) => (release = done));
  const held = ok(await turn(e.client, kept, 'cut off by the restart')).turn.id;
  await e.client.event('item/agentMessage/delta', (p) => p.turnId === held);
  server.kill('SIGKILL');
  await once(server, 'close');
  release();
  responseHold = undefined;
  await rm(socket, { force: true });
  proc(['app-server', '--listen', 'unix://' + socket], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const { params: stopped } = await e.client.event(
    'turn/completed',
    (p) => p.turn.id === held,
  );
  assert.equal(stopped.turn.status, 'failed');
  assert.match(stopped.turn.error.message, /daemon restarted/);
  // Events for a new turn reach this client only if the bridge resumed the thread for it.
  const after = ok(await turn(e.client, kept, 'after the restart')).turn.id;
  const { params: finished } = await e.client.event(
    'turn/completed',
    (p) => p.turn.id === after,
  );
  assert.equal(finished.turn.status, 'completed');
  t.diagnostic(
    'PASS the bridge rejoins a restarted server: the cut-off turn fails and the same thread keeps streaming',
  );
  await e.close();
}
test(
  'installed app-server with IDE bridge and Android-shaped client',
  { timeout: 45000 },
  async (t) => {
    t.after(async () => {
      if (httpServer) {
        httpServer.closeAllConnections();
        httpServer.close();
      }
      for (const p of disposable) {
        if (p.exitCode === null && p.signalCode === null) {
          p.kill();
          await once(p, 'close');
        }
      }
      if (home) await rm(home, { recursive: true, force: true });
    });
    await main(t);
  },
);
