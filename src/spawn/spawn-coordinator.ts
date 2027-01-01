import { getPiInstance, getSessionCtx, getWidget } from "../shell.ts";
import { isLiveRecord, SHORT_ID_LENGTH, statusLabel } from "../types.ts";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentRecord, AgentStatus, LiveView, SpawnConfig, ToolActivity } from "../types.ts";
import type { AgentManager, ResumeInitiator, SpawnOptions } from "../agents/agent-manager.ts";
import { buildAgentDetails, formatResultContent } from "../record-result.ts";
import { frameAutomatedMessage, NOT_WRITTEN_BY_USER } from "../agents/message-provenance.ts";

/**
 * spawn-coordinator.ts — Spawn-and-track coordination for subagents.
 *
 * Single entry point for both LLM tool and menu spawn paths.
 * Owns: Nudge system (build/batch/emit), background agent tracking. Live-view
 * state rides on the record (attached here at spawn) so continuations re-feed it.
 * The batch owns the message it delivers: it is built while the record is alive.
 * Delegates concurrency and record lifecycle to AgentManager (peers, not ownership).
 *
 * Decision refs: D3 (forward events to live-view), D4 (stats on record only),
 * D6 (Nudge owned here), D2 (peers with AgentManager).
 */

// --- Types ---

/** Input for spawn(). Built by each caller from its own validation. */
export interface SpawnIntent extends SpawnConfig {
  type: string;
  prompt: string;
  runInBackground: boolean;
  /**
   * Parent run's interrupt signal. The coordinator detaches it if the child
   * later promotes itself to background through MessageAgent.
   */
  signal?: AbortSignal;
  /** Narrowed to required — all callers resolve this before spawn. */
  graceTurns: number;
}

export interface SpawnResult {
  agentId: string;
  record: AgentRecord;
  isBackground: boolean;
}

/**
 * One settlement's delivery, composed while the record is still there to read. The flush sends
 * this and reads no record, so a Clear inside the batch window cannot retract a promised outcome.
 */
interface NudgeMessage {
  agentId: string;
  /** The card's box label and the message header's word; never a rendering mode. */
  kind: "agent" | "workflow";
  /** The agent type or workflow name the header and the notify fallback name. */
  label: string;
  status: AgentStatus;
  content: string;
  details: Record<string, unknown>;
  /** Captured at settlement: the UI-notify fallback needs a live context, not the gone session. */
  spawnCtx?: ExtensionContext;
  /** Only put it in the transcript: the parent reads it when it next runs, and is not woken for it. */
  quiet?: boolean;
}

// --- Constants ---

/** Batch delay for nudges — only emit one update per batch window (ms). */
const NUDGE_DELAY_MS = 200;

/** The word each kind wears: the message header's, the card's box label, the notify fallback's. */
const KIND_LABEL = { agent: "Subagent", workflow: "Workflow" } as const;

/** Body of the notice that a completed agent is running again because the user steered it directly. */
const RESUME_NOTICE =
  'The user answered or steered this subagent directly, so it is running again. Its earlier "completed" report is not final: do not act on it. A new completion notification will arrive when it truly finishes.';

/**
 * Body of the quiet record that a background agent stopped for the user's input. It informs, it
 * does not instruct: the message is delivered without a turn, and what it says is what NOT to do.
 */
const AWAITING_INPUT_NOTICE =
  "The user is in a conversation with this subagent (chat mode) and its turn ended, so it is waiting on the user. It may hold a question or interim output. It is NOT done: do not treat it as complete, merge its branch or remove its worktree. Nothing is needed from you now; a completion notification will arrive when it finishes.";

/**
 * Body of the quiet record that an agent was cut off and stays paused. The user was asked about it, so
 * the main agent must neither resume it nor redo its work without being told to.
 */
const INTERRUPTED_NOTICE =
  "pi was closed or crashed while this subagent was working. It is paused, and it is NOT done: do not treat it as complete, merge its branch or remove its worktree. The user decides whether it continues, so do not resume it or redo its task unless the user asks. A completion notification will arrive if it is resumed and finishes.";

/** Opens the completion nudge of a run the user restarted, so it reads as replacing the earlier report. */
const RESUMED_RUN_NOTE = "(Resumed by the user after an earlier report; this report supersedes it.)";

// --- SpawnCoordinator ---

export class SpawnCoordinator {
  /** Agent IDs spawned as background — the one-shot first-settlement nudge gate; also backs isBackground(). */
  private backgroundAgentIds = new Set<string>();

  /** Pending settlement deliveries, one per agent (the latest wins), batched within the delay window. */
  private pendingNudges = new Map<string, NudgeMessage>();

  private nudgeTimer: ReturnType<typeof setTimeout> | null = null;
  private stopWaitingForTurn?: () => void;

  /** Set during dispose to prevent nudge emission after session replacement. */
  private disposed = false;

  constructor(private manager: AgentManager) {}

  /**
   * Spawn + wire tracking; await completion unless background was requested
   * or the child's active tools enable parent communication.
   */
  async spawn(pi: ExtensionAPI, ctx: ExtensionContext, intent: SpawnIntent): Promise<SpawnResult> {
    // Create live view BEFORE spawn so callbacks can close over it
    const liveView: LiveView = { activeTools: new Map(), responseText: "" };
    const liveViewCallbacks = this.createLiveViewCallbacks(liveView);

    // SpawnConfig fields pass through unchanged; only the intent-only fields
    // (type/prompt/runInBackground/signal) are forwarded explicitly.
    const { type, prompt, runInBackground, signal, ...config } = intent;
    let agentId: string | undefined;
    let isBackground = runInBackground;
    let promotionPending = false;
    let unsubscribeAgentStart: (() => void) | undefined;
    let resolveBackgroundReady!: () => void;
    const backgroundReady = new Promise<void>((resolve) => {
      resolveBackgroundReady = resolve;
    });
    const markBackground = (id: string) => {
      this.backgroundAgentIds.add(id);
      this.manager.detachParentInterrupt(id);
      const record = this.manager.getRecord(id);
      if (record) {
        record.display.invocation = { ...record.display.invocation, runInBackground: true };
      }
    };
    const clearAgentStartSubscription = () => {
      unsubscribeAgentStart?.();
      unsubscribeAgentStart = undefined;
    };
    const promoteToBackground = () => {
      if (isBackground) return;
      if (!agentId) {
        promotionPending = true;
        return;
      }
      const record = this.manager.getRecord(agentId);
      if (!record || record.lifecycle.status !== "running") return;
      isBackground = true;
      clearAgentStartSubscription();
      markBackground(agentId);
      resolveBackgroundReady();
    };
    const spawnOptions: SpawnOptions = {
      ...config,
      isBackground: runInBackground,
      signal,
      ...liveViewCallbacks,
      onBackgroundPromotion: promoteToBackground,
      onSessionCreated: (session) => {
        if (runInBackground) return;
        unsubscribeAgentStart = session.subscribe((event) => {
          if (event.type === "agent_start" && session.getActiveToolNames().includes("MessageAgent")) {
            promoteToBackground();
          }
        });
      },
    };

    agentId = this.manager.spawn(pi, ctx, type, prompt, spawnOptions);
    const record = this.manager.getRecord(agentId)!;
    if (record.execution.promise) {
      void record.execution.promise.then(clearAgentStartSubscription, clearAgentStartSubscription);
    }
    if (promotionPending) {
      promotionPending = false;
      promoteToBackground();
    }
    // Spawn-time state rides on the record so it survives settlement: the
    // live view is re-fed by continuations, and the ctx keeps the UI-notify
    // fallback reachable for any later nudge (continuations included).
    record.execution.liveView = liveView;
    record.execution.spawnCtx = ctx;

    // Ensure widget timer is running so it displays the new agent
    // (menu path calls this explicitly, but tool path doesn't)
    const widget = getWidget();
    if (widget) {
      widget.ensureTimer();
    }

    if (runInBackground) {
      markBackground(agentId);
    } else if (!isBackground) {
      await Promise.race([record.execution.promise, backgroundReady]);
      // Still foreground: the tool call returns the result inline, so the parent has it. An
      // awaiting-input result is not a report the user's answer could make stale.
      if (!isBackground && record.lifecycle.status !== "awaiting_input") this.setReported(record, true);
    }

    return { agentId, record, isBackground };
  }

  /**
   * Take over the agents an earlier process, or this one before a reload, left behind (ADR-0016).
   * Whatever they were spawned as, no tool call waits for them now, so an unfinished one reports like a
   * background agent, and an outcome the parent never got is delivered. `wakeParent` false only
   * records it: a parent opened again after a crash should not start working on its own.
   */
  adoptRestored(ctx: ExtensionContext, records: AgentRecord[], wakeParent: boolean): void {
    for (const record of records) {
      const liveView: LiveView = { activeTools: new Map(), responseText: "" };
      record.execution.liveView = liveView;
      record.execution.liveViewCallbacks = this.createLiveViewCallbacks(liveView);
      record.execution.spawnCtx = ctx;
      if (isLiveRecord(record)) {
        this.backgroundAgentIds.add(record.id);
      } else if (!record.execution.reportedToParent) {
        this.scheduleNudge({ ...this.settlementMessage(record), quiet: !wakeParent });
      }
    }
  }

  /** Remember across restarts whether the parent knows of the agent's latest settlement. */
  private setReported(record: AgentRecord, reported: boolean): void {
    record.execution.reportedToParent = reported;
    this.manager.persist(record);
  }

  /** Read the live view for an agent. Widget calls this. */
  liveView(id: string): LiveView | undefined {
    return this.manager.getRecord(id)?.execution.liveView;
  }

  isBackground(agentId: string): boolean {
    return this.backgroundAgentIds.has(agentId);
  }

  /**
   * Enrol a run in the one-shot settlement notification, and nothing else. A workflow run reaches
   * its outcome as a Nudge either at launch (`run_in_background`) or at a hand-back; neither is a
   * background spawn, so the launch posture and the interrupt detach `markBackground` performs
   * would both be lies about how the run was started.
   */
  enrollForNudge(agentId: string): void {
    this.backgroundAgentIds.add(agentId);
  }

  /** Coalesce rapid completions, keeping the latest settlement per record. */
  private scheduleNudge(message: NudgeMessage): void {
    this.pendingNudges.set(message.agentId, message);
    this.armNudgeTimer();
  }

  private armNudgeTimer(): void {
    if (this.nudgeTimer) return;
    this.nudgeTimer = setTimeout(() => {
      this.nudgeTimer = null;
      try {
        const pi = getPiInstance();
        if (!pi || getSessionCtx()?.isIdle?.() !== false) {
          this.flushNudges(true);
          return;
        }

        // Pi can commit the results and continue together at a turn boundary, without its Esc-clearable queue.
        this.stopWaitingForTurn ??= pi.on("turn_end", (event) => {
          if (this.flushNudges(false) && event.outcome === "completed") return { continue: true };
        });
      } catch {
        // A stale Pi context or listener registration still gets the normal send / notify fallback.
        this.flushNudges(false);
        return;
      }
      // Work like manual compaction can make Pi busy without emitting a turn boundary.
      this.armNudgeTimer();
    }, NUDGE_DELAY_MS);
  }

  /** The last turn boundary may have passed already. Esc still commits results but does not restart the parent. */
  onParentSettled(aborted: boolean): void {
    if (aborted || this.stopWaitingForTurn) this.flushNudges(!aborted);
  }

  private flushNudges(triggerTurn: boolean): boolean {
    if (this.pendingNudges.size === 0) return false;
    this.cancelNudgeFlush();
    const batch = [...this.pendingNudges.values()];
    this.pendingNudges.clear();
    // One turn answers the whole batch, so the last message that may start one does.
    const waking = batch.filter((message) => !message.quiet).at(-1);
    let delivered = false;
    for (const message of batch) {
      if (this.emitIndividualNudge(message, triggerTurn && message === waking) && !message.quiet) delivered = true;
    }
    return delivered;
  }

  private cancelNudgeFlush(): void {
    if (this.nudgeTimer) clearTimeout(this.nudgeTimer);
    this.nudgeTimer = null;
    this.stopWaitingForTurn?.();
    this.stopWaitingForTurn = undefined;
  }

  /** Whether the agent's report has not reached the parent yet: until it has, the parent cannot act on it, so the record must stay resumable. */
  hasPendingNudge(agentId: string): boolean {
    return this.pendingNudges.has(agentId);
  }

  /**
   * Called by AgentManager's onComplete callback (wired at session_start).
   * Owns the completion side-effects: nudge scheduling. The live view stays
   * on the record — a settled agent can be continued and re-feeds it.
   */
  onAgentComplete(record: AgentRecord): void {
    if (this.disposed) return;
    // The agent stopped for the user's input in chat mode (ADR-0015): not a completion, so
    // no nudge and the one-shot background gate stays unspent for the real one.
    if (record.lifecycle.status === "awaiting_input") {
      if (this.backgroundAgentIds.has(record.id)) this.emitAwaitingInputNotice(record);
      return;
    }
    // One-shot background gate: the first settlement of a background agent
    // nudges and consumes the set entry. Continuation settlements (ordinal
    // >= 2, written by the manager before this callback fires) nudge for both
    // spawn classes — the coordinator never observes steers itself.
    if (this.backgroundAgentIds.delete(record.id) || record.execution.settlementCount >= 2) {
      this.scheduleNudge(this.settlementMessage(record));
    }
  }

  /**
   * Called by AgentManager when a settled agent is prompted again (its record is already running).
   *
   * Any completion nudge still waiting in its batch window is stale either way and is dropped.
   * When the user did it, directly in the subagent, the main agent cannot know: if it was told the
   * agent completed, it is now told promptly that the report is superseded, so it never acts on it.
   * Its next completion nudge is then marked as the resumed run's. A resume by the main agent's own
   * MessageAgent needs no notice, and neither does an interrupted agent: it never reported completion.
   */
  onAgentResumed(record: AgentRecord, by?: ResumeInitiator): void {
    this.pendingNudges.delete(record.id);
    const wasReported = record.execution.reportedToParent;
    this.setReported(record, false);
    if (by === "user" && wasReported && !record.lifecycle.resumedFromInterrupted) this.emitResumeNotice(record);
  }

  dispose(): void {
    this.disposed = true;
    this.cancelNudgeFlush();
    this.pendingNudges.clear();
    this.backgroundAgentIds.clear();
  }

  // ── Private ──

  /** Create callbacks that bridge manager events to a specific live view. */
  private createLiveViewCallbacks(view: LiveView): Pick<SpawnOptions, "onToolActivity" | "onTextDelta"> {
    return {
      onToolActivity: (activity: ToolActivity) => {
        if (activity.type === "start") {
          // Parallel tool calls can start within the same millisecond, so the call id keeps their keys distinct.
          view.activeTools.set(activity.toolCallId ?? `${activity.toolName}_${Date.now()}`, activity.toolName);
        } else if (activity.toolCallId) {
          view.activeTools.delete(activity.toolCallId);
        } else {
          // Synthetic end events (e.g. extension-error) carry no call id: clear the oldest call of that tool.
          for (const [key, name] of view.activeTools) {
            if (name === activity.toolName) {
              view.activeTools.delete(key);
              break;
            }
          }
        }
      },
      onTextDelta: (_delta: string, fullText: string) => {
        view.responseText = fullText;
      },
    };
  }

  private emitIndividualNudge(message: NudgeMessage, triggerTurn: boolean): boolean {
    if (this.disposed) return false;

    // Read pi from shell at call time so we get a fresh reference after reload.
    const pi = getPiInstance();
    if (!pi) return false;

    const record = this.manager.getRecord(message.agentId);
    if (record) this.setReported(record, true);
    try {
      pi.sendMessage(
        { customType: "subagent-result", content: message.content, details: message.details, display: true },
        { triggerTurn },
      );
      return true;
    } catch {
      // sendMessage failed (shared runtime overwritten by subagent bindCore).
      // Fall back to UI notification using the captured spawning-session context.
      const spawnCtx = message.spawnCtx;
      if (spawnCtx?.ui?.notify) {
        try {
          spawnCtx.ui.notify(
            `[${KIND_LABEL[message.kind]} "${message.label}" ${message.status}] Result available`,
            "info",
          );
        } catch {
          // ctx may also be stale if session was replaced
        }
      }
      return false;
    }
  }

  /**
   * The one message a settlement delivers, for either kind: the run's own header over the text its
   * owner published. A workflow run has no usage accounting, so its details carry no stats.
   */
  private settlementMessage(record: AgentRecord): NudgeMessage {
    const workflow = record.workflow;
    const kind: NudgeMessage["kind"] = workflow ? "workflow" : "agent";
    const label = workflow?.name ?? record.display.type;
    const status = record.lifecycle.status;
    // A run the user restarted by typing into the subagent: the main agent may hold an earlier
    // report from it, and this one replaces that.
    const resumedByUser =
      record.lifecycle.resumedBy === "user" &&
      !record.lifecycle.resumedFromAwaiting &&
      !record.lifecycle.resumedFromInterrupted;
    const body = `${resumedByUser ? `${RESUMED_RUN_NOTE}\n\n` : ""}${formatResultContent(record)}`;
    // A remote run has no usage accounting: its snapshot asks for none rather than carrying zeros.
    const details = buildAgentDetails(record, { includeStatus: true, includeStats: !workflow });
    details.kind = kind;
    if (resumedByUser) details.resumedByUser = true;
    return {
      agentId: record.id,
      kind,
      label,
      status,
      content: frameAutomatedMessage(
        `[${KIND_LABEL[kind]} "${label}" ${record.id.slice(0, SHORT_ID_LENGTH)} ${status}. ${NOT_WRITTEN_BY_USER}]`,
        body,
      ),
      details,
      spawnCtx: record.execution.spawnCtx,
    };
  }

  /**
   * Record that a background agent stopped for the user's input. A foreground agent says so in its
   * inline tool result instead.
   */
  private emitAwaitingInputNotice(record: AgentRecord): void {
    this.emitUnfinishedNotice(record, AWAITING_INPUT_NOTICE, "waiting on the user");
  }

  /** Record, once per interruption, that an agent was cut off and the user left it paused. */
  noteInterrupted(record: AgentRecord): void {
    this.setReported(record, true);
    this.emitUnfinishedNotice(record, INTERRUPTED_NOTICE, "interrupted");
  }

  /**
   * Record that an agent stopped without being done. Never wakes or steers the parent (triggerTurn
   * false, busy or idle): a busy parent sees it at its next turn boundary, an idle one just has it in
   * the transcript.
   */
  private emitUnfinishedNotice(record: AgentRecord, body: string, summary: string): void {
    if (this.disposed) return;
    const pi = getPiInstance();
    if (!pi) return;

    const label = `Subagent "${record.display.type}" ${record.id.slice(0, SHORT_ID_LENGTH)} ${statusLabel(record.lifecycle.status)}`;
    const details = buildAgentDetails(record, { includeStats: true, includeStatus: true });
    try {
      pi.sendMessage(
        {
          customType: "subagent-result",
          content: frameAutomatedMessage(`[${label}. ${NOT_WRITTEN_BY_USER}]`, body),
          details,
          display: true,
        },
        { triggerTurn: false },
      );
    } catch {
      try {
        record.execution.spawnCtx?.ui?.notify(`[${label}] Not finished: ${summary}`, "info");
      } catch {
        // ctx may be stale if the session was replaced
      }
    }
  }

  /**
   * Tell the parent that an agent it was told had completed is running again. A busy parent gets
   * it ahead of its next LLM call (it may be about to act on the stale report); an idle parent
   * just records it, so nothing wakes it until the resumed run's own completion nudge.
   */
  private emitResumeNotice(record: AgentRecord): void {
    if (this.disposed) return;
    const pi = getPiInstance();
    if (!pi) return;

    const shortId = record.id.slice(0, SHORT_ID_LENGTH);
    const details = buildAgentDetails(record, { includeStats: true, includeStatus: true });
    details.resumedByUser = true;
    try {
      const parentIdle = getSessionCtx()?.isIdle?.() ?? true;
      pi.sendMessage(
        {
          customType: "subagent-result",
          content: frameAutomatedMessage(
            `[Subagent "${record.display.type}" ${shortId} resumed by the user. ${NOT_WRITTEN_BY_USER}]`,
            RESUME_NOTICE,
          ),
          details,
          display: true,
        },
        parentIdle ? { triggerTurn: false } : { deliverAs: "steer", triggerTurn: true },
      );
    } catch {
      try {
        record.execution.spawnCtx?.ui?.notify(
          `[Subagent "${record.display.type}" ${shortId} resumed by the user] Its earlier completed report is superseded`,
          "info",
        );
      } catch {
        // ctx may be stale if the session was replaced
      }
    }
  }
}
