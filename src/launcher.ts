import { dirname, relative } from "node:path";

// The newest pair exercised end to end. Later releases are accepted under pairProblem.
export const testedBundleVersion = "0.173.0-alpha.4.1";
export const testedDaemonVersion = "0.174.0";
// The oldest versions validated with this bridge.
export const minimumBundleVersion = "0.171.0";
export const minimumDaemonVersion = "0.172.0";
export const compatibilityRule =
  `Bundled Codex ${minimumBundleVersion} or later with a daemon of ${minimumDaemonVersion} or later ` +
  "on the same or a newer minor release, or one minor behind a pre-release bundle";

type Release = [number, number, number];

function release(version: string): Release | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-[\w.]+)?$/.exec(version);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

function compare(a: Release, b: Release, parts: number): number {
  for (let index = 0; index < parts; index++) if (a[index] !== b[index]) return a[index]! - b[index]!;
  return 0;
}

const updateDaemon = "Run codex app-server daemon update when Codex is idle.";

/** Why this daemon cannot serve the companion, or undefined when it can. */
export function daemonProblem(daemon: string): string | undefined {
  const server = release(daemon);
  if (!server) return `Daemon version ${daemon} is unrecognized.`;
  if (compare(server, release(minimumDaemonVersion)!, 3) < 0) {
    return `Daemon ${daemon} is older than ${minimumDaemonVersion}. ${updateDaemon}`;
  }
}

/**
 * Why the extension's bundled Codex cannot use this daemon, or undefined when it can.
 * The daemon must be on the bundle's major release and at least its minor release:
 * a 0.174.0 bundle runs on 0.174.x or 0.175.x, but not on 0.173.x.
 * The official extension ships alphas of the next minor before that minor has a stable
 * release, so a pre-release bundle may also run on the stable minor just before it:
 * a 0.176.0-alpha bundle runs on 0.175.x, but not on 0.174.x.
 */
export function pairProblem(bundle: string, daemon?: string): string | undefined {
  const client = release(bundle);
  if (!client) return `Bundled Codex version ${bundle} is unrecognized.`;
  if (compare(client, release(minimumBundleVersion)!, 2) < 0) {
    return `Bundled Codex ${bundle} is older than ${minimumBundleVersion}. Update the official Codex extension.`;
  }
  if (daemon === undefined) return;
  const server = release(daemon);
  if (!server) return daemonProblem(daemon);
  const ahead = client[0] === server[0] ? client[1] - server[1] : Infinity;
  const prerelease = bundle.includes("-");
  if (ahead > (prerelease ? 1 : 0)) {
    const needed = Math.max(client[1] - (prerelease ? 1 : 0), 0);
    return `Bundled Codex ${bundle} needs a ${client[0]}.${needed} or newer ${client[0]}.x daemon, found ${daemon}. ${updateDaemon}`;
  }
  return daemonProblem(daemon);
}

function shellScript(args: string[]): string {
  const quoted = args.map((value) => "'" + value.replaceAll("'", "'\\''") + "'");
  return "#!/bin/sh\nexec " + quoted.join(" ") + ' "$@"\n';
}

export function managedLauncherScript(
  launch: string, bridge: string, original: string, node: string, config: string,
): string {
  return shellScript([launch, "--managed", relative(dirname(launch), bridge), original, node, config]);
}
