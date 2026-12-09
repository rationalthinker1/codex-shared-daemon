import { createHash, randomUUID } from "node:crypto";
import {
  accessSync, constants, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { parseArgs } from "node:util";
import { applyEdits, getNodeValue, modify, parseTree, type ParseError } from "jsonc-parser";
import { checkConnection, Connection, connectionFile, hostDaemon, resolveExecutable } from "./connection";
import { managedLauncherScript } from "./launcher";

const setting = "chatgpt.cliExecutable";
const project = resolve(__dirname, "..");

function readOptional(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function atomicWrite(path: string, content: string, mode: number, expected: string | undefined): void {
  const temporary = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temporary, content, { mode, flag: "wx" });
    if (readOptional(path) !== expected) throw new Error("File changed during the update. Retry.");
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function inspectSettings(text: string): unknown {
  const errors: ParseError[] = [];
  const tree = parseTree(text, errors, { allowTrailingComma: true });
  if (errors.length || tree?.type !== "object") throw new Error("Expected a valid VS Code JSONC object.");
  const overrides = tree.children?.filter((property) => property.children?.[0]?.value === setting) ?? [];
  if (overrides.length > 1) throw new Error("The executable setting appears more than once.");
  const value = overrides[0]?.children?.[1];
  return value && getNodeValue(value);
}

function updateSettings(text: string, value: string | null | undefined): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const indent = /\r?\n([ \t]+)"/.exec(text)?.[1] ?? "  ";
  return applyEdits(text, modify(text, [setting], value, {
    formattingOptions: { insertSpaces: !indent.includes("\t"), tabSize: indent.length, eol },
  }));
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  const { values } = parseArgs({
    args,
    options: {
      settings: { type: "string" },
      original: { type: "string" },
      codex: { type: "string" },
      "codex-home": { type: "string" },
      node: { type: "string" },
      "dry-run": { type: "boolean" },
    },
  });
  if ((command !== "install" && command !== "uninstall") || !values.settings) {
    throw new Error("Pass install or uninstall and --settings /path/to/User/settings.json.");
  }

  const requestedPath = resolve(values.settings);
  if (basename(requestedPath) !== "settings.json") throw new Error("Expected a settings.json path.");
  let settingsPath: string;
  try {
    settingsPath = realpathSync(requestedPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    settingsPath = resolve(realpathSync(dirname(requestedPath)), "settings.json");
  }
  const hash = createHash("sha256").update(settingsPath).digest("hex").slice(0, 24);
  const stateDir = resolve(project, ".local", hash);
  const launcher = resolve(stateDir, "codex");
  const configFile = resolve(stateDir, connectionFile);
  const stateFile = resolve(stateDir, "previous.json");

  const previousText = readOptional(settingsPath);
  const text = previousText ?? "{}\n";
  const current = inspectSettings(text);
  const priorState = readOptional(stateFile);
  let updated: string;
  let launcherText: string | undefined;
  let connection: Connection | undefined;
  let previousValue: unknown = current;
  if (command === "install") {
    if (!values.original || !isAbsolute(values.original)) {
      throw new Error("Pass --original with the absolute path to the extension-bundled Codex binary.");
    }
    const original = realpathSync(values.original);
    connection = { original, daemon: await hostDaemon(values.codex, values["codex-home"]) };
    const node = await resolveExecutable("node", values.node);
    const { warning } = await checkConnection(connection, false);
    if (warning) console.warn(`Version notice (setup continues): ${warning}`);
    if (current === launcher) {
      if (priorState === undefined) throw new Error("The override exists but rollback state is missing.");
      previousValue = JSON.parse(priorState).value;
    } else if (current !== null && current !== undefined) {
      throw new Error("The file already has a different executable override. Pick isolated VS Code user data.");
    }
    const launch = resolve(project, "bin/launch");
    const bridge = resolve(project, "dist/bridge.js");
    accessSync(launch, constants.X_OK);
    accessSync(bridge, constants.R_OK);
    launcherText = managedLauncherScript(launch, bridge, original, node, configFile);
    updated = current === launcher ? text : updateSettings(text, launcher);
  } else {
    if (current !== launcher) {
      console.log("This project's executable override is absent. Settings are unchanged.");
      return;
    }
    if (priorState === undefined) throw new Error("Rollback state is missing. Use the recorded settings backup.");
    const previous = JSON.parse(priorState).value as unknown;
    if (previous !== null && previous !== undefined) throw new Error("Invalid rollback state.");
    updated = updateSettings(text, previous);
  }

  console.log(`${command === "install" ? "Install into" : "Roll back"} ${settingsPath}`);
  if (values["dry-run"]) {
    console.log("Dry run completed.");
    return;
  }

  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const lock = resolve(stateDir, "updating");
  mkdirSync(lock, { mode: 0o700 });
  try {
    if (readOptional(settingsPath) !== previousText || readOptional(stateFile) !== priorState) {
      throw new Error("Settings or installer state changed. Retry.");
    }
    if (updated !== text && previousText !== undefined) {
      const backup = resolve(stateDir, `settings-${randomUUID()}.jsonc`);
      writeFileSync(backup, previousText, { mode: 0o600, flag: "wx" });
      console.log(`Backup saved at ${backup}`);
    }
    if (connection) {
      const contents = JSON.stringify(connection);
      const previousConfig = readOptional(configFile);
      if (contents !== previousConfig) atomicWrite(configFile, contents, 0o600, previousConfig);
    }
    if (launcherText !== undefined) {
      const oldLauncher = readOptional(launcher);
      if (oldLauncher !== launcherText) atomicWrite(launcher, launcherText, 0o700, oldLauncher);
      if (current !== launcher) atomicWrite(stateFile, JSON.stringify({ value: previousValue }), 0o600, priorState);
    }
    if (updated !== text) {
      const mode = previousText === undefined ? 0o600 : lstatSync(settingsPath).mode & 0o777;
      atomicWrite(settingsPath, updated, mode, previousText);
    }
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Unexpected error";
  console.error(`codex-shared-daemon: ${message}`);
  process.exitCode = 1;
});
