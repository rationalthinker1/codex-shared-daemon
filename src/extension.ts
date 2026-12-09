import * as vscode from "vscode";
import { constants } from "node:fs";
import { copyFile, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { getNodeValue, parseTree, type ParseError } from "jsonc-parser";
import {
  checkConnection, checkContainerSocket, checkedBundleVersion, Connection, connectionFile,
  ConnectionError, currentBundle, enableRemoteControl, ensureDaemon, executableVersion, hostDaemon, lastFailure,
  readConnection, resolveExecutable, run, writePrivate,
} from "./connection";
import {
  containerSocketEnv, containerWorkspaceEnv, generatedHeader, ignoreLocalContainer, localContainer,
  localContainerName, prepareLocalContainer,
} from "./container";
import { hostHealthPath, observe, readRecord, type Check, type HostHealth, type Observation, type RemoteState, type Timeline } from "./health";
import { privateDirectory } from "./host";
import { compatibilityRule, managedLauncherScript, pairProblem, testedBundleVersion, testedDaemonVersion } from "./launcher";
import { checkDockerHost, disableStartup, enableStartup, relayDirectory, relaySocket, startupStatus } from "./service";

const namespace = "codexSharedDaemon";
const override = "cliExecutable";
const setting = "chatgpt." + override;
const officialExtension = "openai.chatgpt";
type OverrideValue = string | null | undefined;

function isWsl(): boolean {
  return vscode.env.remoteName === "wsl";
}

function isContainer(): boolean {
  return vscode.env.remoteName === "dev-container";
}

function currentOverride(): OverrideValue {
  const value = vscode.workspace.getConfiguration("chatgpt").inspect<OverrideValue>(override)?.globalValue;
  if (value !== undefined && value !== null && typeof value !== "string") {
    throw new Error("The Codex executable override must be a path or null. Check Application Settings.");
  }
  return value;
}

async function snapshotApplicationSettings(expected: OverrideValue): Promise<string> {
  await vscode.commands.executeCommand("workbench.action.openApplicationSettingsJson");
  const document = vscode.window.activeTextEditor?.document;
  if (!document || document.isDirty || !document.uri.path.endsWith("/User/settings.json")) {
    throw new Error("Save and open the Windows Application Settings JSON, then retry.");
  }
  const text = document.getText();
  const errors: ParseError[] = [];
  const tree = parseTree(text, errors, { allowTrailingComma: true });
  if (tree?.type !== "object" || errors.length > 0) {
    throw new Error("Fix the JSON errors in Application Settings and retry.");
  }
  const keys = tree.children?.filter((entry) => entry.children?.[0]?.value === setting) ?? [];
  const value = keys[0]?.children?.[1];
  const configured = value === undefined ? undefined : getNodeValue(value);
  if (keys.length > 1 || configured !== expected || currentOverride() !== expected) {
    throw new Error("The Codex executable setting changed or belongs to another settings file. Check Application Settings and retry.");
  }
  return text;
}

function bundledCodex(): string {
  const official = vscode.extensions.getExtension(officialExtension);
  if (!official) throw new ConnectionError("bundle-missing", "Install the official Codex extension in this VS Code host.");
  return join(official.extensionPath, "bin", "linux-x86_64", "codex");
}

async function selectedConnection(): Promise<Connection> {
  const original = bundledCodex();
  if (isContainer()) {
    const socket = process.env[containerSocketEnv];
    if (!socket) throw new ConnectionError("container-socket", "Run Prepare Dev Container from WSL, then rebuild the container.");
    const expected = process.env[containerWorkspaceEnv];
    if (!expected || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath !== expected) {
      throw new ConnectionError("container-socket", "Reopen the workspace at its matching WSL path using the prepared Dev Container configuration.");
    }
    return { original, socket };
  }
  const config = vscode.workspace.getConfiguration(namespace);
  return { original, daemon: await hostDaemon(config.get<string>("codexPath"), config.get<string>("codexHome")) };
}

function ownInstallation(root: string, value: OverrideValue): string | undefined {
  if (typeof value !== "string" || basename(value) !== "codex") return;
  const installation = dirname(value);
  if (dirname(installation) === root && /^install-[a-zA-Z0-9]+$/.test(basename(installation))) return installation;
}

async function restoredValue(installation: string): Promise<OverrideValue> {
  try {
    const record = JSON.parse(await readFile(join(installation, "rollback.json"), "utf8")) as { value?: unknown };
    if (record.value === undefined || record.value === null || typeof record.value === "string") return record.value;
  } catch {
    // Use the backup instead if the record is unavailable.
  }
  throw new Error("The rollback record is unavailable. Use the Application Settings backup from the installation directory.");
}

async function backup(root: string, snapshot: string): Promise<string> {
  await privateDirectory(root);
  const directory = await mkdtemp(join(root, "install-"));
  await writeFile(join(directory, "settings-before.jsonc"), snapshot, { mode: 0o600, flag: "wx" });
  return directory;
}

async function updateOverride(expected: OverrideValue, value: OverrideValue): Promise<void> {
  if (currentOverride() !== expected) throw new Error("The Codex executable setting changed. Retry.");
  await vscode.workspace.getConfiguration("chatgpt").update(override, value, vscode.ConfigurationTarget.Global);
  if (currentOverride() !== value && !(value === null && currentOverride() === undefined)) {
    throw new Error("VS Code did not report the expected Application setting. Check Application Settings before reloading.");
  }
}

async function enable(context: vscode.ExtensionContext, root: string): Promise<void> {
  const target = await selectedConnection();
  const node = await resolveExecutable("node", vscode.workspace.getConfiguration(namespace).get<string>("nodePath"));
  let start = false;
  let warning: string | undefined;
  try {
    ({ warning } = await checkConnection(target, false));
  } catch (error) {
    if (!(error instanceof ConnectionError) || error.code !== "daemon-stopped") throw error;
    start = true;
  }
  const existing = currentOverride();
  const prior = ownInstallation(root, existing);
  if (!prior && typeof existing === "string" && /\/launchers\/install-[a-zA-Z0-9]+\/codex$/.test(existing)) {
    throw new Error("This VS Code instance already uses a companion launcher from another host. Open this workspace in an isolated VS Code user-data directory.");
  }
  const label = prior ? "Refresh Launcher" : "Enable Shared Daemon";
  const selection = await vscode.window.showWarningMessage(
    `Use the WSL daemon for Codex${isContainer() ? " in this Dev Container" : " in this VS Code instance"}?`,
    {
      modal: true,
      detail: "This updates the Application setting for every window using these VS Code user-data settings. " +
        (isContainer()
          ? "Use an isolated VS Code instance. Tools will run on the WSL host. "
          : `WSL distro: ${process.env.WSL_DISTRO_NAME || "current"}. `) +
        (existing && !prior ? "Your current executable override will be replaced and saved for rollback. " : "") +
        (start ? "This will start the managed daemon and enable Remote Control. " : "") +
        `\n\nNode: ${node}\nBundled Codex: ${target.original}\n` +
        (`daemon` in target ? `CLI: ${target.daemon.codex}\nCodex home: ${target.daemon.home}\n` : `Relay: ${target.socket}\n`) +
        (warning ? `Version notice: ${warning} Codex will still connect.\n` : "") +
        `Tested range (advisory): ${compatibilityRule}. The launcher follows updates of the official extension. ` +
        "Reload after active Codex work finishes.",
    },
    label,
  );
  if (selection !== label) return;

  const snapshot = await snapshotApplicationSettings(existing);
  const previous = prior ? await restoredValue(prior) : existing;
  if (start && "daemon" in target) await enableRemoteControl(target.daemon);
  const installation = await backup(root, snapshot);
  const launch = join(installation, "launch");
  const bridge = join(installation, "bridge.cjs");
  const launcher = join(installation, "codex");
  const config = join(installation, connectionFile);
  await copyFile(context.asAbsolutePath("bin/launch"), launch, constants.COPYFILE_EXCL);
  await chmod(launch, 0o700);
  await copyFile(context.asAbsolutePath("build/bridge.cjs"), bridge, constants.COPYFILE_EXCL);
  await writeFile(join(installation, "rollback.json"), JSON.stringify({ value: previous }), { mode: 0o600, flag: "wx" });
  await writeFile(config, JSON.stringify(target), { mode: 0o600, flag: "wx" });
  await writeFile(launcher, managedLauncherScript(launch, bridge, target.original, node, config), {
    mode: 0o700, flag: "wx",
  });
  await updateOverride(existing, launcher);
  const next = await vscode.window.showInformationMessage(
    "Shared Daemon for Codex is configured. Reload the window when your active Codex work has finished.",
    "Reload Window", ...(isWsl() ? ["Pair Phone"] : []),
  );
  if (next === "Reload Window") await vscode.commands.executeCommand("workbench.action.reloadWindow");
  if (next === "Pair Phone") await pairPhone(context, target);
}

async function disable(root: string): Promise<void> {
  const existing = currentOverride();
  const prior = ownInstallation(root, existing);
  if (!prior) {
    void vscode.window.showInformationMessage("The Application setting does not use a launcher managed by this extension.");
    return;
  }

  const previous = await restoredValue(prior);
  const snapshot = await snapshotApplicationSettings(existing);
  await backup(root, snapshot);
  await updateOverride(existing, previous);
  void vscode.window.showInformationMessage("The previous Codex executable setting was restored. Reload when active Codex work has finished.");
}

async function installedConnection(installation: string): Promise<Connection> {
  try {
    return await readConnection(join(installation, connectionFile));
  } catch {
    throw new ConnectionError("setup-required");
  }
}

async function pairPhone(context: vscode.ExtensionContext, target: Connection): Promise<void> {
  if (!("daemon" in target)) throw new Error("Pair your phone from the WSL host.");
  await ensureDaemon(target.daemon, true);
  let code: string;
  try {
    const { stdout } = await run(target.daemon.codex, ["remote-control", "pair"], {
      timeout: 30_000, env: { ...process.env, CODEX_HOME: target.daemon.home, PATH: target.daemon.path },
    });
    code = stdout.trim();
    if (!code) throw new Error("Pairing code unavailable");
  } catch {
    throw new Error("Codex could not generate a pairing code. Sign in on the WSL host and check that Remote Control is enabled there.");
  }
  await context.workspaceState.update("pairingRequestedAt", Date.now());
  await vscode.window.showInformationMessage("Pair your phone privately in the ChatGPT app.", { modal: true, detail: code });
}

async function manageStartup(context: vscode.ExtensionContext, root: string): Promise<void> {
  if (!isWsl()) throw new Error("Manage WSL startup from the WSL host window.");
  const status = await startupStatus();
  const start = "Enable or Repair Startup";
  const stop = "Disable at Next Boot";
  const change = "Schedule a Different Codex Home";
  const action = await vscode.window.showQuickPick([
    ...(status.enabled ? [stop] : [start]), ...(status.connection ? [change] : []),
    ...(status.enabled && status.state === "Enabled · service failed" ? [start] : []),
  ], { title: `WSL Startup · ${status.state}`, placeHolder: status.connection?.daemon.home ?? "Select a startup action" });
  if (!action) return;
  if (action === stop) {
    await disableStartup();
    void vscode.window.showInformationMessage("WSL startup is disabled for the next boot. The currently active service can finish its work.");
    return;
  }
  const installation = ownInstallation(root, currentOverride());
  const selected = status.connection ?? (installation ? await installedConnection(installation) : undefined);
  if (!selected || !("daemon" in selected)) throw new ConnectionError("setup-required");
  let target = selected;
  if (action === change) {
    const home = (await vscode.window.showInputBox({ title: "Codex home for the next WSL start", prompt: "Enter an absolute WSL path", value: selected.daemon.home }))?.trim();
    if (!home || home === selected.daemon.home) return;
    target = { ...selected, daemon: await hostDaemon(selected.daemon.codex, home) };
  }
  const node = await resolveExecutable("node", vscode.workspace.getConfiguration(namespace).get<string>("nodePath"));
  const outcome = await enableStartup(node, context.asAbsolutePath("build/bridge.cjs"), target, async (legacy) => {
    const label = action === change || legacy ? "Schedule for Next WSL Start" : "Enable WSL Startup";
    return await vscode.window.showWarningMessage(
      "Start and recover the Codex daemon while this WSL distro is running?",
      {
        modal: true,
        detail: action === change
          ? `Startup home: ${target.daemon.home}. The running service keeps its current home. After WSL restarts, select the new home in VS Code and run Set Up or Repair to switch the editor too.`
          : legacy
          ? "The existing user service will stay running until WSL stops. The companion will take over at the next WSL start."
          : "This installs a systemd user service for the selected Codex home. It also provides a private relay for trusted Dev Containers.",
      }, label,
    ) === label;
  }, action === change);
  if (outcome === "canceled") return;
  void vscode.window.showInformationMessage(outcome === "next-boot"
    ? "Shared Daemon will take over when this WSL distro next opens. Let active work finish before restarting WSL."
    : "Shared Daemon startup is enabled while this WSL distro runs.");
}

function containerWorkspace(): vscode.Uri {
  if (!isWsl()) throw new Error("Open the workspace in WSL before preparing its Dev Container.");
  const folders = vscode.workspace.workspaceFolders;
  if (folders?.length !== 1 || !folders[0]) throw new Error("Open a single WSL workspace containing a Compose devcontainer.json.");
  return folders[0].uri;
}

async function existingLocalProfile(path: string): Promise<string | undefined> {
  const current = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (current !== undefined && !current.startsWith(generatedHeader)) throw new Error("The local Dev Container file belongs to another configuration.");
  return current;
}

async function prepareDevContainer(): Promise<void> {
  const folder = containerWorkspace();
  const uri = vscode.Uri.joinPath(folder, ".devcontainer", "devcontainer.json");
  const document = await vscode.workspace.openTextDocument(uri);
  if (document.isDirty) throw new Error("Save devcontainer.json before preparing the connection.");
  const before = document.getText();
  const localPath = join(folder.fsPath, localContainer);
  const existing = await existingLocalProfile(localPath);
  const after = prepareLocalContainer(before, relayDirectory());
  await checkDockerHost();
  try {
    await checkContainerSocket(relaySocket());
  } catch {
    throw new Error("The WSL relay is unavailable. Use Manage WSL Startup to start the service, then retry.");
  }

  if (after !== existing) {
    const preview = await vscode.workspace.openTextDocument({ language: "jsonc", content: after });
    await vscode.commands.executeCommand("vscode.diff", uri, preview.uri, "Preview Shared Daemon Dev Container changes");
    const action = await vscode.window.showWarningMessage("Allow this Dev Container to use the WSL Codex daemon?", {
      modal: true,
      detail: "This saves a Git-ignored profile. Code in the trusted container can access the WSL daemon. Use separate VS Code user data for the container.",
    }, "Save Local Profile");
    if (action !== "Save Local Profile") return;
    if (document.isDirty || document.getText() !== before) throw new Error("devcontainer.json changed. Review it and run Prepare Dev Container again.");
    if (await existingLocalProfile(localPath) !== existing) throw new Error("The local profile changed. Preview it again before saving.");
    await ignoreLocalContainer(folder.fsPath);
    await mkdir(dirname(localPath), { recursive: true });
    await writePrivate(localPath, after);
  } else await ignoreLocalContainer(folder.fsPath);
  void vscode.window.showInformationMessage(`Open this workspace in isolated VS Code user data and select ${localContainerName} when reopening in a container. Install the companion there and run Set Up or Repair.`);
}

async function removeDevContainer(): Promise<void> {
  const path = join(containerWorkspace().fsPath, localContainer);
  const current = await existingLocalProfile(path);
  if (current === undefined) {
    void vscode.window.showInformationMessage("No local Shared Codex Dev Container profile is installed.");
    return;
  }
  const action = await vscode.window.showWarningMessage("Remove the local Shared Codex Dev Container profile?", {
    modal: true, detail: "Select the original Dev Container configuration the next time you reopen the workspace.",
  }, "Remove Local Profile");
  if (action !== "Remove Local Profile") return;
  if (await existingLocalProfile(path) !== current) throw new Error("The local profile changed. Review it before removing it.");
  await rm(path);
}

async function choosePath(key: "codexPath" | "nodePath" | "codexHome"): Promise<boolean> {
  const config = vscode.workspace.getConfiguration(namespace);
  const value = await vscode.window.showInputBox({
    title: key === "codexHome" ? "Choose Codex Home" : "Choose Executable",
    prompt: `Enter an absolute path on this host for ${key}. Leave blank to use discovery.`,
    value: config.get<string>(key) ?? "",
  });
  if (value === undefined) return false;
  await config.update(key, value.trim(), vscode.ConfigurationTarget.Global);
  return true;
}

function releasesUrl(context: vscode.ExtensionContext): vscode.Uri | undefined {
  const explicit = vscode.workspace.getConfiguration(namespace).get<string>("releasesUrl");
  const repository = context.extension.packageJSON.repository as { url?: string } | undefined;
  const raw = explicit || repository?.url?.replace(/^git\+/, "").replace(/(?:\.git)?\/$|\.git$/, "");
  if (!raw) return;
  try {
    const url = new URL(explicit ? raw : `${raw}/releases`);
    if (url.protocol === "https:" && !url.username && !url.password) return vscode.Uri.parse(url.href);
  } catch {
    // A release URL is optional for local builds.
  }
}

async function showCompatibility(context: vscode.ExtensionContext, root: string): Promise<void> {
  const installation = ownInstallation(root, currentOverride());
  const config = vscode.workspace.getConfiguration(namespace);
  const installed = installation ? await installedConnection(installation).catch(() => undefined) : undefined;
  const detectedBundle = await Promise.resolve().then(() => executableVersion(bundledCodex())).catch(() => "Unavailable");
  const daemon = !isWsl() ? undefined : installed && "daemon" in installed ? installed.daemon
    : await hostDaemon(config.get<string>("codexPath"), config.get<string>("codexHome")).catch(() => undefined);
  const cli = daemon ? await executableVersion(daemon.codex).catch(() => "Unavailable") : "Unavailable in this window";
  let runningVersion = "Unverified";
  if (daemon) {
    try { runningVersion = (await ensureDaemon(daemon, false)).version; }
    catch (error) {
      if (error instanceof ConnectionError) runningVersion = error.version ?? (error.code === "daemon-stopped" ? "Stopped" : "Unreachable");
    }
  } else if (isContainer()) {
    const socket = process.env[containerSocketEnv];
    if (socket && await checkContainerSocket(socket).then(() => true, () => false)) {
      const report = await readRecord<HostHealth>(hostHealthPath(socket));
      if (report?.version && /^[\w.-]+$/.test(report.version)) runningVersion = report.version;
    }
  }
  const supported = pairProblem(detectedBundle, runningVersion) === undefined;
  const updates = releasesUrl(context);
  const action = await vscode.window.showInformationMessage(supported ? "This Codex pair is within the tested range." : "This Codex pair is outside the tested range. Codex still connects; if a feature fails, update the daemon.", {
    modal: true,
    detail: `VS Code bundle: ${detectedBundle}\nStandalone CLI: ${cli}\nRunning daemon: ${runningVersion}\n\nTested bundle: ${testedBundleVersion}\nTested daemon: ${testedDaemonVersion}\nTested range (advisory): ${compatibilityRule}.\n\nThe CLI and running daemon can have different versions. Wait for active work to finish before updating the daemon.`,
  }, ...(updates ? ["Companion Releases"] : []), "Tested Daemon Release", ...(installation ? ["Restore Previous Setting"] : []));
  if (action === "Companion Releases" && updates) await vscode.env.openExternal(updates);
  if (action === "Tested Daemon Release") await vscode.env.openExternal(vscode.Uri.parse(`https://github.com/openai/codex/releases/tag/rust-v${testedDaemonVersion}`));
  if (action === "Restore Previous Setting") await disable(root);
}

const emptyTimeline: Timeline = { latest: {}, lastSuccess: {}, events: [] };
const checkNames: Record<Check, string> = { daemon: "Daemon", bridge: "VS Code bridge", relay: "Dev Container relay", phone: "Phone" };
const phoneMessages: Record<RemoteState, string> = {
  connecting: "Remote Control is connecting. Check the host network if it stays here.",
  connected: "Remote Control relay connected. Confirm the host appears in ChatGPT on your phone.",
  disabled: "Remote Control is disabled. Enable it on the WSL host, then pair from ChatGPT.",
  errored: "Remote Control failed. Check the host network and Codex sign-in, then try Pair Phone.",
};

function timelineText(timeline: Timeline): string {
  const date = (at: number | undefined) => at === undefined ? "unverified" : new Date(at).toLocaleString();
  const checks = (Object.keys(checkNames) as Check[]).map((check) => {
    const entry = timeline.latest[check];
    const pending = check === "phone" ? "Verify from the ChatGPT app" : "Awaiting a check";
    return `${checkNames[check]}\n  ${entry?.result ?? pending}\n  Last success: ${date(timeline.lastSuccess[check])}`;
  });
  const events = [...timeline.events].reverse().map((event) => `${date(event.at)} · ${checkNames[event.check]} · ${event.result}`);
  return `${checks.join("\n\n")}\n\nRecent changes\n${events.join("\n") || "No changes recorded"}\n`;
}

function failureAction(error: ConnectionError): string | undefined {
  switch (error.code) {
    case "daemon-stopped": return "Start and Retry";
    case "invalid-home":
    case "daemon-query":
    case "socket-permissions": return "Choose Codex Home";
    case "daemon-start": return "Show Sign-in Steps";
    case "node-missing":
    case "codex-missing": return "Choose Executable";
    case "incompatible": return "Check Compatibility";
    case "container-socket": return "Show Mount Fix";
    case "bundle-missing":
    case "setup-required": return "Set Up or Repair";
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const root = join(context.globalStorageUri.fsPath, "launchers");
  const bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  bar.command = `${namespace}.status`;
  context.subscriptions.push(bar);
  let running = false;
  let checking = false;
  let lastNotice: string | undefined;
  const chooseAndRepair = guarded(async (key: "codexHome" | "nodePath" | "codexPath") => {
    if (await choosePath(key)) await enable(context, root);
  });
  const timeline = () => context.workspaceState.get<Timeline>("connectionTimeline", emptyTimeline);

  async function showTimeline(): Promise<void> {
    let recorded = timeline();
    const pair = context.workspaceState.get<number>("pairingRequestedAt");
    if (pair) recorded = observe(recorded, { check: "phone", result: "Pairing code issued. Confirm the connection in ChatGPT.", at: pair });
    const document = await vscode.workspace.openTextDocument({ language: "plaintext", content: timelineText(recorded) });
    await vscode.window.showTextDocument(document, { preview: true });
  }

  async function runAction(action: string | undefined, error?: ConnectionError): Promise<void> {
    switch (action) {
      case "Set Up or Repair": await guarded(enable)(context, root); break;
      case "Restore Previous Setting": await guarded(disable)(root); break;
      case "Check Compatibility": await guarded(showCompatibility)(context, root); break;
      case "Choose Codex Home": await chooseAndRepair("codexHome"); break;
      case "Choose Executable": await chooseAndRepair(error?.code === "node-missing" ? "nodePath" : "codexPath"); break;
      case "Show Sign-in Steps": {
        const help = await vscode.window.showInformationMessage(
          "In the selected WSL distro, sign in with Codex CLI using the same Codex home. Then run Set Up or Repair.",
          "Open Codex Sign-in Guide",
        );
        if (help) await vscode.env.openExternal(vscode.Uri.parse("https://learn.chatgpt.com/docs/auth?surface=cli"));
        break;
      }
      case "Show Mount Fix": void vscode.window.showInformationMessage(
        "From WSL, run Manage WSL Startup and Prepare Dev Container. Rebuild the local Shared Codex profile in an isolated VS Code instance and check that the container UID matches the relay owner.",
      ); break;
      case "Diagnose Connection": await diagnose(true); break;
      case "Start and Retry": await guarded(async () => {
        const installation = ownInstallation(root, currentOverride());
        if (!installation) return enable(context, root);
        await checkConnection(await installedConnection(installation), true);
        void vscode.window.showInformationMessage("The daemon is ready. Reopen your chat or reload VS Code if Codex is disconnected.");
      })(); break;
    }
  }

  async function diagnose(manual: boolean): Promise<void> {
    if (checking || running || (!isWsl() && !isContainer()) || !vscode.workspace.isTrusted) return;
    checking = true;
    let text: string;
    let error: ConnectionError | undefined;
    let installation: string | undefined;
    let daemonVersion: string | undefined;
    let notice: string | undefined;
    const previewedContainer = isContainer() && Boolean(process.env[containerSocketEnv]);
    let stage: Check = "bridge";
    const observations: Observation[] = [];
    try {
      installation = ownInstallation(root, currentOverride());
      if (!installation && !previewedContainer) {
        bar.hide();
        lastNotice = undefined;
        if (!manual) return;
      }
      const target = installation ? await installedConnection(installation) : await selectedConnection();
      if (await currentBundle(target.original) !== bundledCodex()) throw new ConnectionError("bundle-missing");
      const bundleVersion = await checkedBundleVersion(target.original);
      if ("daemon" in target) {
        stage = "daemon";
        ({ version: daemonVersion } = await ensureDaemon(target.daemon, false));
        notice = pairProblem(bundleVersion, daemonVersion);
        observations.push({ check: stage, result: notice ? `Ready · version notice: ${notice}` : "Ready", passed: true, at: Date.now() });
        const relay = await readRecord<HostHealth>(hostHealthPath(relaySocket()));
        if (manual && relay) {
          try {
            await checkContainerSocket(relaySocket());
            observations.push({ check: "relay", result: "Reachable from WSL", passed: true, at: Date.now() });
          } catch {
            observations.push({ check: "relay", result: "Unreachable from WSL. Open Manage WSL Startup.", at: Date.now() });
          }
        }
      } else {
        stage = "relay";
        notice = pairProblem(bundleVersion);
        const relay = await readRecord<HostHealth>(hostHealthPath(target.socket));
        if (relay?.result === "ready") {
          observations.push({ check: "daemon", result: "Host reported ready", passed: true, at: relay.at });
        } else if (relay) {
          observations.push({ check: "daemon", result: "Host daemon check failed. Run Diagnose Connection from WSL.", at: relay.at });
        }
        await checkContainerSocket(target.socket);
        observations.push({ check: stage, result: "Reachable from the container", passed: true, at: Date.now() });
      }
      if (installation) error = await lastFailure(installation);
      if (error) observations.push({ check: "bridge", result: error.message, at: Date.now() });
      text = error?.message ?? (installation ? "Shared Daemon is ready." : "The daemon is ready. Run Set Up or Repair to connect VS Code.");
      if (!error && notice) text += ` Version notice: ${notice}`;
    } catch (failure) {
      error = failure instanceof ConnectionError ? failure : new ConnectionError("setup-required");
      if (error.code === "container-socket") stage = "relay";
      observations.push({ check: stage, result: error.message, at: Date.now() });
      text = error.message;
    } finally {
      checking = false;
    }

    if (installation) {
      const ready = await readRecord<{ at: number }>(join(installation, "bridge-ready.json"));
      if (ready) observations.unshift({ check: "bridge", result: "Connected", passed: true, at: ready.at });
      const remoteReady = await readRecord<{ at: number }>(join(installation, "phone-ready.json"));
      if (remoteReady) observations.push({ check: "phone", result: phoneMessages.connected, passed: true, at: remoteReady.at });
      const phone = await readRecord<{ status: RemoteState; at: number }>(join(installation, "phone-health.json"));
      if (phone && Object.hasOwn(phoneMessages, phone.status)) {
        observations.push({ check: "phone", result: phoneMessages[phone.status], passed: phone.status === "connected", at: phone.at });
      }
    }
    if (observations.length) await context.workspaceState.update("connectionTimeline", observations.reduce(observe, timeline()));

    if (installation ? join(installation, "codex") === currentOverride() : previewedContainer) {
      bar.text = error ? "$(warning) Shared Daemon" : !installation ? "$(plug) Set Up Shared Codex"
        : notice ? "$(info) Shared Daemon" : isContainer() ? "$(plug) Codex tools run on WSL" : "$(plug) Shared Daemon";
      bar.tooltip = text;
      bar.show();
    }
    const action = error ? failureAction(error) : !installation ? "Set Up or Repair" : notice ? "Check Compatibility" : undefined;
    if (manual) {
      const selected = await vscode.window.showInformationMessage(text, ...(action ? [action] : []), "View Connection Timeline", "Copy Diagnostic Report");
      if (selected === "Copy Diagnostic Report") {
        await vscode.env.clipboard.writeText(JSON.stringify({
          host: isWsl() ? "wsl" : "dev-container", configured: Boolean(installation),
          testedBundle: testedBundleVersion, testedDaemon: testedDaemonVersion, supported: compatibilityRule,
          daemonVersion, status: error?.code ?? "ready", versionNotice: notice, lastSuccessfulChecks: timeline().lastSuccess,
        }, null, 2));
      } else if (selected === "View Connection Timeline") await showTimeline();
      else if (selected !== "Diagnose Connection") await runAction(selected, error);
    } else if (!error) {
      lastNotice = undefined;
    } else if (lastNotice !== error.code) {
      lastNotice = error.code;
      void vscode.window.showWarningMessage(text, ...(action ? [action] : []), "Diagnose Connection")
        .then((selected) => runAction(selected, error)).then(undefined, () => undefined);
    }
  }

  function guarded<Args extends unknown[]>(action: (...args: Args) => Promise<void>) {
    return async (...args: Args) => {
      if (running) return;
      running = true;
      try {
        await action(...args);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unexpected error.";
        const option = error instanceof ConnectionError ? failureAction(error) : undefined;
        const picked = await vscode.window.showErrorMessage(`Shared Daemon for Codex: ${message}`, ...(option ? [option] : []));
        running = false;
        if (picked) await runAction(picked, error instanceof ConnectionError ? error : undefined);
      } finally {
        running = false;
        void diagnose(false).catch(() => undefined);
      }
    };
  }

  const commands = {
    enable: () => enable(context, root),
    disable: () => disable(root),
    status: () => diagnose(true),
    startup: () => manageStartup(context, root),
    compatibility: () => showCompatibility(context, root),
    prepareContainer: prepareDevContainer,
    removeContainer: removeDevContainer,
    pair: async () => {
      const installation = ownInstallation(root, currentOverride());
      await pairPhone(context, installation ? await installedConnection(installation) : await selectedConnection());
    },
  };
  for (const [name, run] of Object.entries(commands)) {
    context.subscriptions.push(vscode.commands.registerCommand(`${namespace}.${name}`, async () => {
      if ((!isWsl() && !isContainer()) || process.platform !== "linux" || process.arch !== "x64") {
        void vscode.window.showErrorMessage("Shared Daemon for Codex requires a VS Code WSL window or prepared Dev Container on Linux x64.");
        return;
      }
      if (!vscode.workspace.isTrusted) {
        void vscode.window.showErrorMessage("Open a trusted WSL workspace to manage the shared daemon.");
        return;
      }
      if (name === "status") await diagnose(true);
      else await guarded(run)();
    }));
  }

  if ((isWsl() || isContainer()) && process.platform === "linux" && process.arch === "x64") {
    const check = () => void diagnose(false).catch(() => undefined);
    const timer = setInterval(check, 30_000);
    context.subscriptions.push(
      { dispose: () => clearInterval(timer) },
      vscode.window.onDidChangeWindowState(({ focused }) => { if (focused) check(); }),
      vscode.workspace.onDidChangeConfiguration((event) => { if (event.affectsConfiguration(setting)) check(); }),
    );
    check();
  }
}
