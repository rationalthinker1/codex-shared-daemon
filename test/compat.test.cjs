const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');

const dist = resolve(__dirname, '../dist');
const launch = resolve(__dirname, '../bin/launch');
const { daemonProblem, managedLauncherScript, pairProblem } = require(join(dist, 'launcher.js'));
const { checkedBundleVersion, currentBundle } = require(join(dist, 'connection.js'));

test('accepts a bundle on a daemon of the same or a newer minor release', () => {
  for (const [bundle, daemon] of [
    ['0.171.0-alpha.13.2', '0.172.0'],
    ['0.173.0-alpha.4.1', '0.174.0'],
    ['0.174.0-alpha.17', '0.174.0'],
    ['0.174.0-alpha.17', '0.175.2'],
    ['0.174.0', '0.174.0-alpha.3'],
  ]) assert.equal(pairProblem(bundle, daemon), undefined, `${bundle} on ${daemon}`);
  assert.equal(pairProblem('0.174.0-alpha.17'), undefined);
});

test('accepts a pre-release bundle one minor ahead of the daemon', () => {
  for (const [bundle, daemon] of [
    ['0.176.0-alpha.10', '0.175.0'],
    ['0.175.0-alpha.1', '0.174.0'],
    ['0.176.0-alpha.10', '0.175.0-alpha.28'],
  ]) assert.equal(pairProblem(bundle, daemon), undefined, `${bundle} on ${daemon}`);
});

test('rejects older daemons, newer bundle lines, other majors, and unknown versions', () => {
  for (const [bundle, daemon, reason] of [
    ['0.175.0', '0.174.0', /needs a 0\.175 or newer 0\.x daemon, found 0\.174\.0\. Run codex app-server daemon update/],
    ['0.177.0-alpha.1', '0.175.0', /needs a 0\.176 or newer 0\.x daemon, found 0\.175\.0/],
    ['0.174.0-alpha.17', '1.0.0', /needs a 0\.173 or newer 0\.x daemon/],
    ['1.0.0-alpha.1', '0.175.0', /needs a 1\.0 or newer 1\.x daemon/],
    ['0.170.0-alpha.1', '0.174.0', /older than 0\.171\.0/],
    ['0.171.0', '0.171.5', /older than 0\.172\.0/],
    ['codex', '0.174.0', /unrecognized/],
    ['0.174.0', 'Stopped', /unrecognized/],
  ]) assert.match(pairProblem(bundle, daemon) ?? '', reason, `${bundle} on ${daemon}`);
  assert.equal(daemonProblem('0.172.0'), undefined);
  assert.match(daemonProblem('0.171.9') ?? '', /older than 0\.172\.0/);
});

async function extensionsFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'codex-bundle-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const extensions = join(dir, 'extensions');
  async function install(version, cli, extra = []) {
    const folder = `openai.chatgpt-${version}-linux-x64`;
    const codex = join(extensions, folder, 'bin/linux-x86_64/codex');
    await mkdir(resolve(codex, '..'), { recursive: true });
    await writeFile(codex, `#!/bin/sh\nprintf 'codex-cli ${cli}\\n'\n`, { mode: 0o700 });
    await writeFile(join(extensions, 'extensions.json'), JSON.stringify([
      ...extra,
      { identifier: { id: 'openai.chatgpt' }, version, relativeLocation: folder },
    ]));
    return { codex, folder };
  }
  return { dir, extensions, install };
}

test('the launcher follows an update of the official extension into a new folder', async (t) => {
  const { dir, extensions, install } = await extensionsFixture(t);
  const old = await install('26.1123.101703', '0.173.0-alpha.4.1');
  const config = join(dir, 'connection.json');
  await writeFile(config, JSON.stringify({ original: old.codex, daemon: { codex: '/bin/false', home: dir } }));
  const launcher = join(dir, 'codex');
  await writeFile(launcher, managedLauncherScript(launch, join(dist, 'bridge.js'), old.codex, process.execPath, config), { mode: 0o700 });
  const run = () => spawnSync(launcher, ['--version'], { encoding: 'utf8' });
  assert.equal(run().stdout, 'codex-cli 0.173.0-alpha.4.1\n');

  // VS Code installs the update beside the old folder, relists it, and deletes the old one.
  const next = await install('26.1201.41126', '0.174.0-alpha.17', [
    { identifier: { id: 'openai.chatgpt-preview' }, relativeLocation: 'openai.chatgpt-preview-1.0.0' },
    { identifier: { id: 'other.tool' }, relativeLocation: '../escape' },
  ]);
  assert.equal(await currentBundle(old.codex), next.codex, 'the listed folder wins while the old one remains');
  await rm(join(extensions, old.folder), { recursive: true });
  assert.equal(await currentBundle(old.codex), next.codex);
  assert.equal(await checkedBundleVersion(old.codex), '0.174.0-alpha.17');
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'codex-cli 0.174.0-alpha.17\n');

  // An uninstalled extension still fails as before.
  await rm(join(extensions, next.folder), { recursive: true });
  const missing = run();
  assert.equal(missing.status, 127);
  assert.match(missing.stderr, /bundled Codex executable moved/);
  await assert.rejects(currentBundle(old.codex), { code: 'bundle-missing' });
});

test('a bundle without an extensions list keeps its saved path', async (t) => {
  const { extensions, install } = await extensionsFixture(t);
  const { codex } = await install('1.0.0', '0.174.0');
  await rm(join(extensions, 'extensions.json'));
  assert.equal(await currentBundle(codex), codex);
});
