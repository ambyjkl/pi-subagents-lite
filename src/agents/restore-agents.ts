/**
 * restore-agents.ts — bringing a session's agents back after a reload or a restart (ADR-0016).
 *
 * Two steps, because a resumed agent needs its model, and another extension may only register it in its
 * own `session_start`: the records are restored in ours, and run again once every extension had its turn.
 *
 * A reload is something the user does to a working session, so the agents it cut off carry on by
 * themselves. After a crash or a quit nobody knows how long ago that was, so the user is asked.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getDisplayName, recordDisplayName } from "../ui/format.ts";
import type { SpawnCoordinator } from "../spawn/spawn-coordinator.ts";
import { SHORT_ID_LENGTH, type AgentRecord } from "../types.ts";
import type { AgentManager } from "./agent-manager.ts";
import { AgentPersistence } from "./agent-persistence.ts";
import { hasConversation } from "./conversation.ts";

const PREFIX = "[pi-subagents-lite]";

/** Second step of a restore: resume the interrupted agents, or ask about them. */
export type ContinueRestored = () => void;

/** Save this session's agents from now on, and bring back the ones saved earlier. */
export function restoreAgents(
  ctx: ExtensionContext,
  manager: AgentManager,
  coordinator: SpawnCoordinator,
  reload: boolean,
): ContinueRestored | undefined {
  const persistence = AgentPersistence.forSession(ctx.sessionManager.getSessionFile());
  if (!persistence) return undefined;
  const hasSaved = persistence.hasSaved();
  if (hasSaved && !persistence.claim()) {
    if (ctx.hasUI) {
      ctx.ui.notify(
        `${PREFIX} This session's subagents are not restored, and new ones are not saved: another running pi has them, or their directory is not writable (${persistence.dir})`,
        "warning",
      );
    }
    return undefined;
  }
  manager.setPersistence(persistence);
  if (!hasSaved) return undefined;

  const saved = persistence.load();
  const pausedBefore = new Set(saved.filter((a) => a.lifecycle.status === "interrupted").map((a) => a.id));
  const records = manager.restore(saved, reload);
  coordinator.adoptRestored(ctx, records, reload);

  const interrupted = records.filter((r) => r.lifecycle.status === "interrupted");
  const cutOff = interrupted.filter((r) => !pausedBefore.has(r.id));
  // Paused in an earlier process: reported to the main agent once the user left it that way.
  const undecided = interrupted.filter((r) => pausedBefore.has(r.id) && !r.execution.reportedToParent);
  const leftPaused = interrupted.length - cutOff.length - undecided.length;
  if (interrupted.length === 0) return undefined;

  return () => {
    if (reload && cutOff.length > 0) resumeInterruptedAgents(ctx, manager, cutOff);
    const open = reload ? undecided : [...cutOff, ...undecided];
    if (open.length > 0) void askToResume(ctx, manager, coordinator, open);
    if (!reload && leftPaused > 0 && ctx.hasUI) {
      ctx.ui.notify(
        `${PREFIX} ${leftPaused} interrupted agent(s) still paused; resume or clear them in /agents`,
        "info",
      );
    }
  };
}

/** Resume the given agents, and name those that cannot run now; they stay paused. */
export function resumeInterruptedAgents(
  ctx: Pick<ExtensionContext, "ui" | "hasUI">,
  manager: Pick<AgentManager, "resumeInterrupted">,
  records: AgentRecord[],
): void {
  // One with a conversation needs a free slot now; one that starts over can wait in the queue for it.
  const ordered = [...records.filter(hasConversation), ...records.filter((r) => !hasConversation(r))];
  const stuck = ordered.filter((record) => !manager.resumeInterrupted(record.id));
  if (!ctx.hasUI) return;
  const resumed = ordered.length - stuck.length;
  if (resumed > 0) ctx.ui.notify(`${PREFIX} Resumed ${resumed} interrupted agent(s)`, "info");
  if (stuck.length > 0) {
    ctx.ui.notify(
      `${PREFIX} Still paused, because the model is gone or has no free slot: ${stuck.map(nameOf).join(", ")}. Resume them in /agents`,
      "warning",
    );
  }
}

/** Never awaited by the caller: pi waits for its event handlers, and must start while the question is open. */
async function askToResume(
  ctx: ExtensionContext,
  manager: AgentManager,
  coordinator: SpawnCoordinator,
  records: AgentRecord[],
): Promise<void> {
  let resume = false;
  if (ctx.hasUI) {
    const list = records.map((r) => `${nameOf(r)}  ${r.display.description}`.trimEnd()).join("\n");
    try {
      resume = await ctx.ui.confirm(
        `Resume ${records.length} interrupted subagent(s)?`,
        `pi was closed or crashed while they were working. If not now, they stay paused in /agents.\n\n${list}`,
      );
    } catch {
      return; // The session went away with the question open; the next start asks again.
    }
  }
  // Meanwhile the user may have resumed, stopped or cleared some of them, or left the session.
  const open = records.filter((r) => manager.getRecord(r.id) === r && r.lifecycle.status === "interrupted");
  if (resume) resumeInterruptedAgents(ctx, manager, open);
  else for (const record of open) coordinator.noteInterrupted(record);
}

function nameOf(record: AgentRecord): string {
  return `${recordDisplayName(record, getDisplayName(record.display.type))}#${record.id.slice(0, SHORT_ID_LENGTH)}`;
}
