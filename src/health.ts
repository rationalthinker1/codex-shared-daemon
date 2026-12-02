import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { HostDaemon, writePrivate } from "./connection";

export type Check = "daemon" | "bridge" | "relay" | "phone";
export interface Observation { check: Check; result: string; at: number; passed?: boolean }
export interface Timeline { latest: Partial<Record<Check, Observation>>; lastSuccess: Partial<Record<Check, number>>; events: Observation[] }

export function observe(timeline: Timeline, entry: Observation): Timeline {
  const previous = timeline.latest[entry.check];
  const lastSuccess = entry.passed && entry.at > (timeline.lastSuccess[entry.check] ?? -1)
    ? { ...timeline.lastSuccess, [entry.check]: entry.at } : timeline.lastSuccess;
  if (previous && entry.at < previous.at) return { ...timeline, lastSuccess };
  return {
    latest: { ...timeline.latest, [entry.check]: entry },
    lastSuccess,
    events: previous?.result === entry.result ? timeline.events : [...timeline.events, entry].slice(-24),
  };
}

export async function readRecord<T>(path: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(path, "utf8")) as T; } catch { return undefined; }
}

export interface HostHealth { profile: string; version?: string; result: string; at: number }

export const profileId = (daemon: HostDaemon) => createHash("sha256").update(JSON.stringify([daemon.codex, daemon.home])).digest("hex");
export const hostHealthPath = (socket: string) => join(dirname(socket), "health.json");

const remoteStates = ["disabled", "connecting", "connected", "errored"] as const;
export type RemoteState = typeof remoteStates[number];

export function remoteState(frame: string): RemoteState | undefined {
  if (!frame.includes('"remoteControl/status/changed"')) return;
  try {
    const message = JSON.parse(frame) as { method?: string; params?: { status?: RemoteState } };
    const status = message.params?.status;
    if (message.method === "remoteControl/status/changed" && status && remoteStates.includes(status)) return status;
  } catch {
    // The bridge forwards the frame unchanged.
  }
}

export function recordBridgeReady(installation: string): Promise<void> {
  return writePrivate(join(installation, "bridge-ready.json"), JSON.stringify({ at: Date.now() }));
}
