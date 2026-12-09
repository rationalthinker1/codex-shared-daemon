const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} = require('node:fs/promises');
const { createServer } = require('node:http');
const Module = require('node:module');
const { tmpdir } = require('node:os');
const { dirname, join, resolve } = require('node:path');
const { test } = require('node:test');
const { applyEdits, modify, parse } = require('jsonc-parser');
const { WebSocketServer } = require('ws');

const project = resolve(__dirname, '..');
const namespace = 'codexSharedDaemon';
const setting = 'chatgpt.cliExecutable';
const launchArgs = [
  '-c',
  'features.code_mode_host=true',
  '-c',
  'features.windows_sandbox_service=true',
  'app-server',
  '--analytics-default-enabled',
];

async function fixture(t, options = {}) {
  const temporary = await mkdtemp(join(tmpdir(), 'codex-vsix-test-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));

  const http = createServer();
  const socket = join(temporary, 'daemon.sock');
  const server = new WebSocketServer({ server: http, path: '/rpc' });
  if (!options.offline) {
    http.listen(socket);
    await once(http, 'listening');
    await chmod(socket, 0o600);
  }
  const codexHome = join(temporary, 'codex-home');
  await mkdir(codexHome);
  t.after(() => {
    for (const client of server.clients) client.terminate();
    server.close();
    if (http.listening) http.close();
  });

  const standalone = join(temporary, 'standalone-codex');
  const official = join(temporary, 'official codex extension');
  const original = join(official, 'bin/linux-x86_64/codex');
  await mkdir(dirname(original), { recursive: true });
  await writeFile(
    original,
    "#!/bin/sh\nprintf 'codex-cli 0.173.0-alpha.4.1\\n'\n",
    { mode: 0o700 },
  );
  const version = JSON.stringify({
    status: 'running',
    backend: 'pid',
    socketPath: socket,
    appServerVersion: options.daemon ?? '0.174.0',
  });
  const daemonOutput = options.offline
    ? `printf 'Error: failed to connect to %s/daemon.sock\\nCaused by: No such file or directory (os error 2)\\n' "$CODEX_HOME" >&2\nexit 1`
    : `printf '%s\\n' '${version}'`;
  await writeFile(standalone, `#!/bin/sh\nif [ "$1" = --version ]; then printf 'codex-cli 0.173.0\\n'; exit; fi\n[ "$CODEX_HOME" = '${codexHome}' ] || exit 1\n${daemonOutput}\n`, {
    mode: 0o700,
  });

  const storage = join(temporary, 'storage');
  const commands = new Map();
  const writes = [];
  const errors = [];
  const info = [];
  const warnings = [];
  let settings =
    options.settings ??
    '{\n  // existing configuration\n  "editor.fontSize": 17,\n}\n';
  const window = {
    async showWarningMessage(message, options_, confirmation) {
      warnings.push([message, options_]);
      return options.cancel ? undefined : confirmation;
    },
    showInformationMessage(...args) { info.push(args); },
    showErrorMessage(error) {
      errors.push(error);
    },
    createStatusBarItem() {
      return { show() {}, hide() {}, dispose() {} };
    },
    onDidChangeWindowState() { return { dispose() {} }; },
  };
  const mock = {
    window,
    env: { remoteName: options.remote ?? 'wsl' },
    workspace: {
      isTrusted: options.trusted ?? true,
      onDidChangeConfiguration() { return { dispose() {} }; },
      getConfiguration(section) {
        if (section === namespace) return { get: (key) => ({
          codexPath: standalone, codexHome, nodePath: process.execPath,
        })[key] };
        assert.equal(section, 'chatgpt');
        return {
          inspect(key) {
            assert.equal(key, 'cliExecutable');
            return { globalValue: parse(settings)[setting] };
          },
          async update(key, value, target) {
            assert.equal(key, 'cliExecutable');
            assert.equal(target, mock.ConfigurationTarget.Global);
            writes.push(value);
            settings = applyEdits(
              settings,
              modify(settings, [setting], value, {}),
            );
          },
        };
      },
    },
    extensions: {
      getExtension(id) {
        assert.equal(id, 'openai.chatgpt');
        return { extensionPath: official };
      },
    },
    commands: {
      registerCommand(command, fn) {
        commands.set(command, fn);
        return { dispose() {} };
      },
      async executeCommand(command) {
        assert.equal(command, 'workbench.action.openApplicationSettingsJson');
        window.activeTextEditor = {
          document: {
            uri: {
              path: options.settingsPath ?? '/c:/isolated/User/settings.json',
            },
            isDirty: options.dirty ?? false,
            getText: () => settings,
          },
        };
      },
    },
    ConfigurationTarget: { Global: 1 },
    StatusBarAlignment: { Left: 1 },
  };

  const bundle = require.resolve('../build/extension.cjs');
  const load = Module._load;
  let extension;
  try {
    Module._load = function (name, ...args) {
      return name === 'vscode' ? mock : load.call(this, name, ...args);
    };
    delete require.cache[bundle];
    extension = require(bundle);
  } finally {
    Module._load = load;
  }
  const subscriptions = [];
  const state = new Map();
  extension.activate({
    globalStorageUri: { fsPath: storage },
    asAbsolutePath: (name) => join(project, name),
    subscriptions,
    extension: { packageJSON: {} },
    workspaceState: {
      get: (key, fallback) => state.has(key) ? state.get(key) : fallback,
      async update(key, value) { state.set(key, value); },
    },
  });
  t.after(() => subscriptions.forEach((subscription) => subscription.dispose()));

  return {
    run: (action) => commands.get(namespace + '.' + action)(),
    settings: () => settings,
    storage,
    server,
    codexHome,
    socket,
    writes,
    errors,
    info,
    warnings,
  };
}

test(
  'the packaged commands back up settings, deploy a self-contained bridge, and restore the previous override',
  { timeout: 8000 },
  async (t) => {
    const oldOverride = '/original path/manual override';
    const settings =
      '{\n  // keep this\n  "editor.fontSize": 17,\n  "chatgpt.cliExecutable": "' +
      oldOverride +
      '",\n}\n';
    const app = await fixture(t, { settings });
    await app.run('enable');
    assert.deepEqual(app.errors, []);
    const launcher = app.writes[0];
    assert.equal(
      await readFile(join(dirname(launcher), 'settings-before.jsonc'), 'utf8'),
      settings,
    );
    assert.equal((await stat(launcher)).mode & 0o777, 0o700);
    assert.equal(
      (await stat(join(dirname(launcher), 'settings-before.jsonc'))).mode &
        0o777,
      0o600,
    );
    assert.equal(parse(app.settings())['editor.fontSize'], 17);
    const launcherText = await readFile(launcher, 'utf8');
    assert.match(launcherText, /--managed/);
    assert.doesNotMatch(launcherText, /daemon\.sock/);
    const connection = JSON.parse(await readFile(join(dirname(launcher), 'connection.json'), 'utf8'));
    assert.equal(connection.daemon.home, app.codexHome);

    const connected = once(app.server, 'connection');
    const child = spawn(launcher, launchArgs, {
      env: { ...process.env, CODEX_HOME: '/incorrect codex home', PATH: '/missing-node' },
    });
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    });
    const [peer] = await connected;
    const packet = '{"id":57,"method":"initialize"}';
    const received = once(peer, 'message');
    child.stdin.write(packet + '\n');
    assert.equal((await received)[0].toString(), packet);
    const closed = once(child, 'close');
    child.stdin.end();
    assert.deepEqual(await closed, [0, null]);

    await app.run('enable');
    assert.deepEqual(app.errors, []);
    assert.notEqual(app.writes[1], launcher);
    const rollback = JSON.parse(
      await readFile(join(dirname(app.writes[1]), 'rollback.json'), 'utf8'),
    );
    assert.equal(rollback.value, oldOverride);

    await app.run('disable');
    assert.deepEqual(app.errors, []);
    assert.equal(app.writes[2], oldOverride);
    assert.deepEqual(parse(app.settings()), {
      'editor.fontSize': 17,
      [setting]: oldOverride,
    });
    assert.equal((await readdir(join(app.storage, 'launchers'))).length, 3);
    assert.match(app.settings(), /keep this/);
  },
);

test(
  'the companion leaves settings alone when canceled, untrusted, or given the wrong settings file',
  { timeout: 8000 },
  async (t) => {
    for (const [options, error] of [
      [{ cancel: true }, undefined],
      [{ trusted: false }, /trusted WSL/],
      [{ remote: 'ssh-remote' }, /WSL window/],
      [
        { settingsPath: '/workspace/.vscode/settings.json' },
        /Windows Application Settings/,
      ],
      [{ dirty: true }, /Windows Application Settings/],
    ]) {
      const app = await fixture(t, options);
      await app.run('enable');
      assert.deepEqual(app.writes, []);
      await assert.rejects(access(app.storage), { code: 'ENOENT' });
      if (error) assert.match(app.errors[0], error);
      else assert.deepEqual(app.errors, []);
    }
  },
);

test(
  'a version pair outside the tested range is advisory: setup proceeds and shows the notice',
  { timeout: 8000 },
  async (t) => {
    for (const [daemon, notice] of [
      ['1.0.0', /Version notice: .*needs a 0\.172 or newer 0\.x daemon, found 1\.0\.0\. .*Codex will still connect\./],
      ['0.170.0', /Version notice: .*needs a 0\.172 or newer 0\.x daemon, found 0\.170\.0\. .*Codex will still connect\./],
    ]) {
      const app = await fixture(t, { daemon });
      await app.run('enable');
      assert.deepEqual(app.errors, [], `daemon ${daemon}`);
      assert.equal(app.writes.length, 1, `daemon ${daemon} should still install the launcher`);
      assert.match(app.warnings[0][1].detail, notice);
    }
  },
);

test('restore removes a previously absent override', async (t) => {
  const app = await fixture(t);
  await app.run('enable');
  assert.deepEqual(app.errors, []);
  for (const client of app.server.clients) client.terminate();
  await rm(app.socket, { force: true });
  await app.run('disable');
  assert.deepEqual(app.errors, []);
  assert.equal(Object.hasOwn(parse(app.settings()), setting), false);
});

test('reports compatibility for a running CLI when the daemon is stopped', async (t) => {
  const app = await fixture(t, { offline: true });
  await app.run('compatibility');
  assert.deepEqual(app.errors, []);
  assert.match(app.info[0][1].detail, /VS Code bundle: 0\.173\.0-alpha\.4\.1/);
  assert.match(app.info[0][1].detail, /Standalone CLI: 0\.173\.0/);
  assert.match(app.info[0][1].detail, /Running daemon: Stopped/);
  assert.match(app.info[0][1].detail, /Tested daemon: 0\.174\.0/);
  assert.deepEqual(app.writes, []);
});
