/**
 * reload-handoff.ts — carries the session layer of the config across a `/reload` (ADR-0016).
 *
 * pi loads the extension's modules afresh, but in the same process, so memory is enough. It also sets
 * the limit: nothing is on disk for a later pi to pick up. Keyed by session, because a host such as
 * pi-web runs several in one process.
 */

import type { SessionLayer } from "./config-store.ts";

/** Partial, because a reload can also load another version of this extension, which kept something else. */
type KeptLayer = Partial<SessionLayer>;

const storageKey = Symbol.for("pi-subagents-lite:reload-session-layer");

function getStorage(): Map<string, KeptLayer> {
  const globalState = globalThis as unknown as Record<symbol, Map<string, KeptLayer> | undefined>;
  return (globalState[storageKey] ??= new Map());
}

/** Called when a reload shuts the session down. */
export function keepSessionLayer(sessionId: string, layer: SessionLayer): void {
  getStorage().set(sessionId, layer);
}

/** What the reload kept for this session. Handed out once, so that no later start finds it. */
export function takeSessionLayer(sessionId: string): KeptLayer | undefined {
  const storage = getStorage();
  const layer = storage.get(sessionId);
  storage.delete(sessionId);
  return layer;
}
