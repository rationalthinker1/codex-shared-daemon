const assert = require('node:assert/strict');
const { chmod, copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { dirname, join, resolve } = require('node:path');
const { test } = require('node:test');
const { parse } = require('jsonc-parser');
const { ensureDaemon, hostDaemon, lastFailure, resolveExecutable, run } = require('../dist/connection.js');
const { generatedHeader, ignoreLocalContainer, localContainer, prepareContainer, prepareLocalContainer, containerSocket, containerSocketEnv } = require('../dist/container.js');
const { disableStartup, enableStartup, relaySocket, startupStatus, userUnit } = require('../dist/service.js');
const { hostHealthPath, observe, profileId, remoteState } = require('../dist/health.js');

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'shared-daemon-recovery-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cli = join(directory, 'selected codex');
  await writeFile(cli, `#!/bin/sh
case "$3" in
  version)
    printf 'Error: failed to connect to %s/nonstandard.sock\n\nCaused by:\n    ' "$CODEX_HOME" >&2
    cat "$CODEX_HOME/cause" >&2
    exit 1
    ;;
  start) printf 'start\n' >> "$CODEX_HOME/starts" ;;
esac`, { mode: 0o700 });
  return { directory, cli, daemon: await hostDaemon(cli, directory) };
}

test('starts only a daemon confirmed stopped and returns an error if it stays down', async (t) => {
  const { directory, daemon } = await fixture(t);
  const cause = join(directory, 'cause');
  const starts = join(directory, 'starts');
  await writeFile(cause, 'Permission denied (os error 13)\n');
  await assert.rejects(ensureDaemon(daemon, true), { code: 'daemon-query' });
  await assert.rejects(readFile(starts), { code: 'ENOENT' });

  await writeFile(cause, 'No such file or directory (os error 2)\n');
  await assert.rejects(ensureDaemon(daemon, false), { code: 'daemon-stopped' });
  await assert.rejects(readFile(starts), { code: 'ENOENT' });
  await assert.rejects(ensureDaemon(daemon, true), { code: 'daemon-stopped' });
  assert.equal(await readFile(starts, 'utf8'), 'start\n');
});

test('resolves explicit Node and Codex paths and rejects a relative Codex home', async (t) => {
  const { directory, cli, daemon } = await fixture(t);
  assert.equal(await resolveExecutable('node', process.execPath), process.execPath);
  assert.equal(daemon.codex, cli);
  assert.equal(daemon.home, directory);
  await assert.rejects(hostDaemon(cli, 'elsewhere'), { code: 'invalid-home' });
  await assert.rejects(resolveExecutable('node', cli), { code: 'node-missing' });
});

const serverLaunch = [
  '-c', 'features.code_mode_host=true', '-c', 'features.windows_sandbox_service=true',
  'app-server', '--analytics-default-enabled',
];

test('a broken launcher writes a stable diagnostic without sending protocol output', async (t) => {
  const { directory } = await fixture(t);
  const launcher = resolve(__dirname, '../bin/launch');
  const commands = ['--managed', 'bridge.cjs', '/bin/echo', join(directory, 'node'), join(directory, 'connection.json')];
  // No Node anywhere: not saved, not on PATH, no VS Code server.
  const env = { HOME: directory, PATH: '/usr/sbin:/sbin' };
  await assert.rejects(run(launcher, [...commands, ...serverLaunch], { env }),
    (error) => error.code === 127 && error.stdout === '');
  assert.equal((await lastFailure(directory)).code, 'node-missing');
  await assert.rejects(run(launcher, [...commands, 'app-server', '--listen', 'unix://'], { env }),
    (error) => error.code === 64 && error.stdout === '');
  assert.equal((await lastFailure(directory)).code, 'incompatible');
});

test('a launcher whose saved Node was removed falls back to PATH, then to the VS Code server Node', async (t) => {
  const { directory } = await fixture(t);
  const launcher = resolve(__dirname, '../bin/launch');
  // A missing connection file makes the bridge report setup-required, which proves Node ran it.
  const commands = ['--managed', '../dist/bridge.js', '/bin/echo',
    join(directory, 'mise/installs/node/24.21.0/bin/node'), join(directory, 'connection.json')];
  const viaPath = { HOME: directory, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` };
  await assert.rejects(run(launcher, [...commands, ...serverLaunch], { env: viaPath }),
    (error) => error.code === 1 && error.stdout === '');
  assert.equal((await lastFailure(directory)).code, 'setup-required');

  const server = join(directory, '.vscode-server/bin/c1c08d4/node');
  await mkdir(dirname(server), { recursive: true });
  await symlink(process.execPath, server);
  await rm(join(directory, 'failure.json'));
  await assert.rejects(run(launcher, [...commands, ...serverLaunch], { env: { HOME: directory, PATH: '/usr/bin:/bin' } }),
    (error) => error.code === 1 && error.stdout === '');
  assert.equal((await lastFailure(directory)).code, 'setup-required');
});

test('a daemon CLI that was removed falls back to codex on the saved PATH, then the managed package', async (t) => {
  const { directory, cli } = await fixture(t);
  const starts = join(directory, 'starts');
  await writeFile(join(directory, 'cause'), 'No such file or directory (os error 2)\n');
  const onPath = join(directory, 'mise/shims');
  await mkdir(onPath, { recursive: true });
  await copyFile(cli, join(onPath, 'codex'));
  await chmod(join(onPath, 'codex'), 0o700);
  const gone = { codex: join(directory, 'npm/bin/codex'), home: directory, path: `${onPath}:/usr/bin:/bin` };
  await assert.rejects(ensureDaemon(gone, true), { code: 'daemon-stopped' });
  assert.equal(await readFile(starts, 'utf8'), 'start\n');

  await rm(starts);
  const managed = join(directory, 'packages/app-server-daemon/current/bin');
  await mkdir(managed, { recursive: true });
  await copyFile(cli, join(managed, 'codex'));
  await chmod(join(managed, 'codex'), 0o700);
  await assert.rejects(ensureDaemon({ ...gone, path: '/usr/bin:/bin' }, true), { code: 'daemon-stopped' });
  assert.equal(await readFile(starts, 'utf8'), 'start\n');
});

test('previews a portable Compose container config and preserves unrelated settings', () => {
  const original = `{
  // Keep the application config
  "dockerComposeFile": "../docker-compose.yml",
  "service": "php",
  "workspaceFolder": "/var/www/html",
  "mounts": [
    { "type": "bind", "source": "\${localEnv:HOME}/.config/codex", "target": "/var/www/.config/codex" },
    { "type": "bind", "source": "\${localEnv:HOME}/Projects/codex-shared-daemon", "target": "\${localEnv:HOME}/Projects/codex-shared-daemon" },
    { "type": "bind", "source": "/tmp/codex-daemon-1000", "target": "/tmp/codex-daemon-1000" }
  ],
  "remoteEnv": { "EXAMPLE": "keep" }
}`;
  const relay = '/custom state/relay';
  const changed = prepareContainer(original, relay);
  const config = parse(changed);
  assert.match(changed, /Keep the application config/);
  assert.equal(config.workspaceFolder, '${localWorkspaceFolder}');
  assert.equal(config.service, 'php');
  assert.equal(config.mounts.length, 3);
  assert.equal(config.mounts[0].target, '/var/www/.config/codex');
  assert.match(config.mounts[1], /source=\/custom state\/relay,.*readonly$/);
  assert.deepEqual(config.mounts[2], { type: 'bind', source: '${localWorkspaceFolder}', target: '${localWorkspaceFolder}' });
  assert.equal(config.remoteEnv.EXAMPLE, 'keep');
  assert.equal(config.remoteEnv[containerSocketEnv], containerSocket);
  assert.equal(prepareContainer(changed, relay), changed);
  assert.throws(() => prepareContainer(changed, '/other/relay'), /different mount/);
});

test('keeps the generated container profile Git-local and rebases Compose paths', async (t) => {
  const { directory, cli } = await fixture(t);
  const base = JSON.stringify({ name: 'Portal', service: 'php', dockerComposeFile: ['../docker-compose.yml', 'local.yml'], features: { './feature': {} } });
  const generated = prepareLocalContainer(base, '/local/relay');
  const selected = parse(generated);
  assert.ok(generated.startsWith(generatedHeader));
  assert.equal(selected.name, 'Portal · Shared Codex (local)');
  assert.deepEqual(selected.dockerComposeFile, ['../../docker-compose.yml', '../local.yml']);
  assert.deepEqual(selected.features, { '.././feature': {} });
  await run('git', ['init', '-q'], { cwd: directory });
  await ignoreLocalContainer(directory);
  const check = await run('git', ['check-ignore', '--', localContainer], { cwd: directory });
  assert.equal(check.stdout.trim(), localContainer);
  assert.equal(await readFile(join(directory, '.git/info/exclude'), 'utf8').then((contents) => contents.includes(`/${localContainer}`)), true);
  const oid = (await run('git', ['hash-object', '-w', '--', cli], { cwd: directory })).stdout.trim();
  await run('git', ['update-index', '--add', '--cacheinfo', `100644,${oid},${localContainer}`], { cwd: directory });
  await assert.rejects(ignoreLocalContainer(directory), /already tracked/);
});

test('records state changes and keeps the last success even after a failure', () => {
  let history = { latest: {}, lastSuccess: {}, events: [] };
  history = observe(history, { check: 'bridge', result: 'unreachable', at: 20 });
  history = observe(history, { check: 'bridge', result: 'connected', at: 10, passed: true });
  assert.equal(history.latest.bridge.result, 'unreachable');
  assert.equal(history.lastSuccess.bridge, 10);
  history = observe(history, { check: 'bridge', result: 'unreachable', at: 21 });
  assert.equal(history.events.length, 1);
  for (let step = 0; step < 50; step++) history = observe(history, { check: 'daemon', result: `probe ${step}`, at: 30 + step });
  assert.equal(history.events.length, 24);
  assert.equal(remoteState('{"method":"remoteControl/status/changed","params":{"status":"connected","environmentId":"ignored"}}'), 'connected');
  assert.equal(remoteState('{"method":"remoteControl/status/changed","params":{"status":"unknown"}}'), undefined);
});

test('quotes paths in the systemd command and enables supervision', () => {
  const config = userUnit('/custom Node/$bin%/node', '/state/runtime.cjs', '/state/settings.json', '/state/control.sock');
  assert.match(config, /ExecStart=:"\/custom Node\/\$bin%%\/node" /);
  assert.match(config, /Type=exec\n/);
  assert.match(config, /Restart=on-failure\n/);
  assert.throws(() => userUnit('/node\nExecStop=oops', '/runtime', '/config', '/relay'));
});

test('migrates an active legacy service for next boot without stopping the current daemon', async (t) => {
  const { directory, cli, daemon } = await fixture(t);
  const keys = ['PATH', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME'];
  const previous = keys.map((key) => process.env[key]);
  t.after(() => keys.forEach((key, index) => {
    if (previous[index] === undefined) delete process.env[key];
    else process.env[key] = previous[index];
  }));
  process.env.PATH = `${directory}:${process.env.PATH}`;
  process.env.XDG_STATE_HOME = join(directory, 'state');
  process.env.XDG_CONFIG_HOME = join(directory, 'config');
  const journal = join(directory, 'systemctl-calls');
  await writeFile(join(directory, 'systemctl'), `#!/bin/sh
printf '%s\\n' "$*" >> '${journal}'
case "$2" in
  show) printf 'active\\n' ;;
  is-enabled) printf 'enabled\\n' ;;
esac`, { mode: 0o700 });

  const verdict = await enableStartup(process.execPath, cli, { original: cli, daemon }, async (legacy) => {
    assert.equal(legacy, true);
    return true;
  });
  assert.equal(verdict, 'next-boot');
  const calls = await readFile(journal, 'utf8');
  assert.match(calls, /--user enable codex-shared-daemon\.service/);
  assert.match(calls, /--user disable codex-daemon\.service/);
  assert.doesNotMatch(calls, /--user (?:start|stop|restart) /);
  const unit = await readFile(join(process.env.XDG_CONFIG_HOME, 'systemd/user/codex-shared-daemon.service'), 'utf8');
  assert.match(unit, / --serve /);
  const statusPath = hostHealthPath(relaySocket());
  await writeFile(statusPath, JSON.stringify({ profile: profileId(daemon) }));
  assert.equal((await startupStatus()).state, 'Running');
  const replacement = { ...daemon, home: join(directory, 'second-home') };
  assert.equal(await enableStartup(process.execPath, cli, { original: cli, daemon: replacement }, async () => true, true), 'next-boot');
  assert.equal((await startupStatus()).state, 'Scheduled for next WSL start');
  await disableStartup();
  const finalCalls = await readFile(journal, 'utf8');
  assert.match(finalCalls, /--user disable codex-shared-daemon\.service/);
  assert.doesNotMatch(finalCalls, /--user (?:stop|restart|start) /);
});
