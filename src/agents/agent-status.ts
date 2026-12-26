/**
 * agent-status.ts — AgentStatus tool implementation.
 *
 * A lightweight informational tool that lists agents from the manager and
 * returns a clear message about not polling for status. Output is
 * limit-bounded: every in-progress agent (running, queued, awaiting input, interrupted) always appears,
 * then settled agents (all other statuses) most-recently-settled first,
 * capped at the configured agentStatusLimit. Hidden settled agents are
 * summarized in one line.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SubagentAgentManager } from "./subagent-context.ts";
import { isLiveRecord, type AgentRecord } from "../types.ts";
import { notedRow } from "../ui/format.ts";
import { getManager, getStore } from "../shell.ts";

/** Why an agent in this state is not safe to treat as done (ADR-0015). */
const AWAITING_INPUT_HINT =
  "in chat mode with the user, its turn ended, may hold a question or interim output; NOT finished: do not treat it as done, merge its branch or remove its worktree";

const INTERRUPTED_HINT =
  "pi was closed or crashed while it was working, paused; NOT finished: do not treat it as done, merge its branch or remove its worktree, and leave resuming it to the user";

/** What the listing adds after a subagent's status: its one-line description and its worktree. A
 * Workflow run's description is its endpoint address, and its row is the status then the note. */
function rowExtras(record: AgentRecord): string {
  const description = record.workflow ? "" : record.display.description?.replace(/\s+/g, " ").trim();
  const parts: string[] = [];
  if (record.lifecycle.status === "awaiting_input") {
    parts.push(AWAITING_INPUT_HINT);
  } else if (record.lifecycle.status === "interrupted") {
    parts.push(INTERRUPTED_HINT);
  } else if (record.lifecycle.status === "running" && record.lifecycle.resumedBy === "user") {
    // An awaiting or interrupted agent never reported "completed"; one that finished and was restarted did.
    const { resumedFromAwaiting, resumedFromInterrupted } = record.lifecycle;
    if (resumedFromAwaiting) parts.push("answered by the user after it stopped for input");
    else if (resumedFromInterrupted) parts.push("resumed by the user after it was interrupted");
    else parts.push("resumed by the user (earlier completed report is stale)");
  }
  if (description) parts.push(`description: ${description}`);
  if (record.display.worktreePath) parts.push(`worktree_path: ${record.display.worktreePath}`);
  // A workflow run stores its branch in worktreeLabel; a subagent's label names the worktree path.
  if (record.workflow && record.display.worktreeLabel) parts.push(`branch: ${record.display.worktreeLabel}`);
  return parts.map((part) => `, ${part}`).join("");
}

/** Most recently settled first. completedAt is stamped on every terminal path
 * (settlement chain, stop, queued failure, dispose) and cleared on continue, so
 * the startedAt fallback is defensive only.
 */
function bySettledDesc(a: AgentRecord, b: AgentRecord): number {
  return (b.lifecycle.completedAt ?? b.lifecycle.startedAt) - (a.lifecycle.completedAt ?? a.lifecycle.startedAt);
}

/**
 * List text for non-empty agents: every in-progress agent in manager order, then
 * at most `limit` settled agents most-recently-settled first, with a summary line
 * when settled agents are hidden. Shared with MessageAgent's not-found report.
 */
export function formatAgentStatusList(agents: AgentRecord[], limit: number): string {
  const active: AgentRecord[] = [];
  const settled: AgentRecord[] = [];
  for (const record of agents) {
    if (isLiveRecord(record)) active.push(record);
    else settled.push(record);
  }

  // Recency is settlement time, never start time (issue constraint).
  settled.sort(bySettledDesc);

  const shownSettled = settled.slice(0, limit);
  const hidden = settled.length - shownSettled.length;

  const lines = [...active, ...shownSettled]
    .map((record) => notedRow(record, { extras: rowExtras(record) }))
    .join("\n");
  return hidden > 0 ? `${lines}\nand ${hidden} more settled agents` : lines;
}

/** List active agents plus at most `limit` settled agents, with a summary line when settled are hidden. */
export async function executeAgentStatusTool(
  _toolCallId: string,
  _params: Record<string, unknown>,
  _signal: AbortSignal | undefined,
  _onUpdate: ((update: any) => void) | undefined,
  _ctx: ExtensionContext,
  receivesCompletionNotifications = true,
  managerOverride?: Pick<SubagentAgentManager, "listAgents">,
  agentStatusLimit?: number,
): Promise<any> {
  const manager = managerOverride ?? getManager();
  if (!manager) throw new Error("Agent manager is unavailable");
  const agents = manager.listAgents();

  const nudge = notificationLine(receivesCompletionNotifications);

  if (agents.length === 0) {
    return {
      content: [{ type: "text", text: `No agents running or completed.\n\n${nudge}` }],
    };
  }

  const listText = formatAgentStatusList(agents, agentStatusLimit ?? getStore().agent.agentStatusLimit);
  return {
    content: [{ type: "text", text: `${listText}\n\n${nudge}` }],
  };
}

/**
 * How this session delivers outcomes, stated as a rule and never as a promise about one record: no
 * kind is named, because which of the two answers a record gives is its own posture, not its kind.
 */
function notificationLine(receivesCompletionNotifications: boolean): string {
  return receivesCompletionNotifications
    ? "Don't poll \u2014 a run answers inside the call that started it, or as a notification when it ends."
    : "Don't poll \u2014 completion notifications are delivered to the parent agent.";
}
