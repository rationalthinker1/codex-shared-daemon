import { dirname, relative } from "node:path";

export const supportedBundleVersion = "0.171.0-alpha.13.2";
export const supportedDaemonVersion = "0.172.0";

function shellScript(args: string[]): string {
  const quoted = args.map((value) => "'" + value.replaceAll("'", "'\\''") + "'");
  return "#!/bin/sh\nexec " + quoted.join(" ") + ' "$@"\n';
}

export function managedLauncherScript(
  launch: string, bridge: string, original: string, node: string, config: string,
): string {
  return shellScript([launch, "--managed", relative(dirname(launch), bridge), original, node, config]);
}
