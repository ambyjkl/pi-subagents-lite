import type { Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { AgentSession, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentOutputLog } from "./agents/output-file.ts";
import type { LifetimeUsage, AgentUsage } from "./agents/usage.ts";
import type { SubagentType, AgentInvocation } from "./agents/types.ts";
import type { WorkflowDisplayItem } from "./workflows/stream-view.ts";

export type ThinkingLevel = ModelThinkingLevel;

/**
 * A configured thinking choice: a concrete level, or `parent` — the parent
 * session's current level. `parent` never survives resolution, so it never
 * reaches a child session, a run option, or a stored invocation record.
 */
export type ThinkingChoice = ThinkingLevel | "parent";

export interface ToolActivity {
  type: "start" | "end";
  toolName: string;
  /** SDK tool call id; absent on synthetic events (e.g. extension-error end). */
  toolCallId?: string;
}

/** Widget live-view state: per-agent transient display data, fed by tool/stream callbacks. */
export interface LiveView {
  /** Active tool calls, keyed by tool call id (`toolName_timestamp` without one); the value is the tool name. */
  activeTools: Map<string, string>;
  responseText: string;
}

/**
 * Resolved model + run-limit tunables shared by every spawn/run shape
 * (RunOptions, SpawnOptions, SpawnIntent). Add a tunable here once and it
 * flows through the whole chain.
 */
export interface RunTunables {
  model?: Model<any>;
  maxTurns?: number;
  maxTokens?: number;
  thinkingLevel?: ThinkingLevel;
  graceTurns?: number;
}

export interface AgentRecord {
  id: string;
  /**
   * Present only on a Workflow run record, and its presence is the kind tag: a run has no
   * session, no watchdog, no model slot and no usage accounting. The facts are frozen at create.
   */
  workflow?: WorkflowRunInfo;
  result?: string;
  error?: string;
  lifecycle: AgentLifecycle;
  display: AgentDisplayInfo;
  execution: AgentExecutionState;
  stats: AgentAccumulatedStats;
}

/** One remote Workflow run, as the record has to remember it. The endpoint it went to is the
 * record's `display.description`, written already safe. */
export interface WorkflowRunInfo {
  /** Workflow file name, as the agent selected it. */
  name: string;
  /** The original prompt handed to the Workflow tool, frozen when the run was registered. */
  prompt: string;
  /** The server's own run id (`workflow_id`). */
  remoteId: string;
  /**
   * The monitor's latest progress snapshot, kept current for the run's whole life, not just the
   * tool call that first displayed it. Display data, never a status.
   */
  progress?: string[];
  /**
   * The same snapshot as the typed items `progress` spells, kept so a surface can label each entry
   * with its node and colour it by that node's state. Every string in it already crossed the run's
   * publisher, so it is as safe to paint as `progress`; the two are written together, from one
   * snapshot. Display data, never a status.
   */
  items?: WorkflowDisplayItem[];
  /**
   * The monitor's latest running-state note, not a lifecycle status. Kinds and their clearing rules:
   * `unknown` (reads failed) falls to an authoritative `running` read; `stop-failed` (the endpoint
   * refused the stop) and `interrupted` (a parent interrupt's stop the endpoint did not confirm)
   * stand until settlement, and a refused stop outranks a later note of either other kind. A later
   * hand-back replaces a note of a lesser kind only. A noted run remains stoppable.
   */
  note?: string;
}

export interface EnvInfo {
  isGitRepo: boolean;
  branch: string | null;
  platform: string;
}

/**
 * Streaming/callback surface shared by RunOptions and SpawnOptions.
 * Bridges agent-runner events to record tracking and live-view updates.
 */
export interface RunCallbacks {
  onToolActivity?: (activity: ToolActivity) => void;
  onTextDelta?: (delta: string, fullText: string) => void;
  onSessionCreated?: (session: AgentSession) => void;
  onTurnEnd?: (turnCount: number) => void;
  onAssistantUsage?: (usage: AgentUsage) => void;
  onCompaction?: (info: CompactionInfo) => void;
}

/**
 * Coordinator-side spawn config shared by SpawnOptions and SpawnIntent.
 * The resolved run params that both the manager and coordinator agree on;
 * extends RunTunables with display/identity fields.
 */
export interface SpawnConfig extends RunTunables {
  description: string;
  modelKey?: string;
  worktreePath?: string;
  worktreeLabel?: string;
  /**
   * Whether the subagent session treats the target project as trusted.
   * Absent/true = load project resources; false = ignore them (untrusted
   * cross-repo target, resolved by the trust gate).
   */
  projectTrusted?: boolean;
  invocation?: AgentInvocation;
}

/**
 * What an agent was spawned with, in the form that survives on disk (`model` is `provider/id`): enough to
 * start it again, or to rebuild the session of its saved conversation (ADR-0016).
 */
export interface SpawnParams {
  prompt: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  maxTurns?: number;
  maxTokens?: number;
  graceTurns?: number;
  projectTrusted?: boolean;
}

/** How many characters of agent ID to show in display. */
export const SHORT_ID_LENGTH = 8;

export type CompactionReason = "manual" | "threshold" | "overflow";

export interface CompactionInfo {
  reason: CompactionReason;
  tokensBefore: number;
}

/**
 * A model or thinking-level change that waits for the agent's next compaction: until then it would
 * re-send the whole context uncached, and the compaction discards that cache anyway.
 */
export interface ScheduledSwitch {
  model?: { provider: string; id: string; name: string };
  thinkingLevel?: ThinkingLevel;
}

// --- Sub-object interfaces for decomposed AgentRecord ---

export type AgentStatus =
  | "queued"
  | "running"
  | "awaiting_input"
  /** pi went away while the agent was running or queued (ADR-0016). Paused: it runs again only when resumed. */
  | "interrupted"
  | "completed"
  | "turn_limited"
  | "aborted"
  | "stopped"
  | "error";

/**
 * Display text for a status. Only `awaiting_input` differs from its identifier; the rest read as
 * they are named, and the widgets and tools printed them raw before the new status existed.
 */
export function statusLabel(status: AgentStatus): string {
  return status === "awaiting_input" ? "awaiting input" : status;
}

/** Retention and management classify by the record's status, not by execution cleanup. */
export function isActiveRecord(record: AgentRecord): boolean {
  return record.lifecycle.status === "running" || record.lifecycle.status === "queued";
}

/** What cut an agent off. "restart" covers quitting and crashes, and wins over an earlier reload. */
export type InterruptCause = "reload" | "restart";

/** Not running and not finished either: waiting for the user's input, or interrupted and waiting to be resumed. */
export function isParkedRecord(record: AgentRecord): boolean {
  return record.lifecycle.status === "awaiting_input" || record.lifecycle.status === "interrupted";
}

/** Not finished: running, queued, or parked. A parked agent is resumable, and its task is still open. */
export function isLiveRecord(record: AgentRecord): boolean {
  return isActiveRecord(record) || isParkedRecord(record);
}

/**
 * The states a Workflow run settles in (US-18): GET's `completed`, GET's failure (`failed` and
 * `interrupted` both map here with their reason), and an acknowledged remote stop. A run whose
 * state is unknown never settles — it stays running.
 */
export type WorkflowSettlementStatus = Extract<AgentStatus, "completed" | "error" | "stopped">;

/** Who initiated an agent stop: "user" via UI menu, "agent" via StopAgent tool, or "watchdog" (stuck-agent detection). */
export type StopInitiator = "user" | "agent" | "watchdog";

/** Structured reason for a watchdog stop: which check fired, and the offending tool for tool kills. */
export type WatchdogStopDetail =
  | { kind: "tool"; toolName: string; elapsedMs: number }
  | { kind: "idle"; elapsedMs: number };

/**
 * Lifecycle state: when the agent started, completed, and its current status.
 * Used by agent-manager (lifecycle control), menus (status display), widget (linger logic).
 */
export interface AgentLifecycle {
  status: AgentStatus;
  startedAt: number;
  completedAt?: number;
  stoppedBy?: StopInitiator;
  /** Reason detail for watchdog stops (tool name + elapsed). Absent for user/agent stops. */
  stopDetail?: WatchdogStopDetail;
  /**
   * Who prompted this agent again after it settled, for the current (latest) run: "user" for input
   * typed straight into the subagent, "agent" for the main agent's MessageAgent. Undefined for the
   * first run. Overwritten by every continuation, so it describes the run that is, or last was, running.
   */
  resumedBy?: "user" | "agent";
  /**
   * Chat mode, switched by the user (`c` in the conversation viewer, the agent's `/agents` actions):
   * while on, a plain turn end parks the agent as `awaiting_input` instead of completing it
   * (ADR-0015). It does nothing else and persists across runs until the user turns it off or
   * submits the agent, which clears it.
   */
  chatMode?: boolean;
  /** The current run is the user answering an `awaiting_input` agent: no earlier "completed" report exists to supersede. */
  resumedFromAwaiting?: boolean;
  /** The current run continues work pi interrupted (ADR-0016): like above, there is no "completed" report to supersede. */
  resumedFromInterrupted?: boolean;
  /**
   * Whether the agent ever started running. Set false at spawn, flipped true
   * synchronously in startAgent before the run — distinguishes never-started
   * stops from ran-then-stopped ones so the status note is accurate.
   */
  started: boolean;
}

/**
 * Display-oriented fields: type name, description, output file, invocation params.
 * Used by widget (rendering), menus (listing), renderer (display).
 */
export interface AgentDisplayInfo {
  type: SubagentType;
  description: string;
  /** Path to the streaming output transcript file. */
  outputFile?: string;
  /** Resolved spawn params, captured for UI display. Fixed at spawn time. */
  invocation?: AgentInvocation;
  /** The tool_use_id from the original Agent tool call. */
  toolCallId?: string;
  worktreePath?: string;
  /** Short display label for the worktree (e.g., "feature" or "feature/packages/web"). */
  worktreeLabel?: string;
}

/**
 * Execution internals: session handle, abort controller, pending steers.
 * Used by agent-manager (session lifecycle), tool-execution (steering, nudge).
 */
export interface AgentExecutionState {
  session?: AgentSession;
  /**
   * The agent's conversation on disk. A restored agent has only this until it is prompted again: its
   * session, with the extensions that come with one, is opened then and not at pi's start.
   */
  sessionFile?: string;
  /** Called once a restored agent's session is open, for views that were showing `sessionFile`. */
  onSessionOpened?: Set<(session: AgentSession) => void>;
  /** What the agent was spawned with; absent on a Workflow run. */
  spawn?: SpawnParams;
  /** The conversation stops mid-work and the agent has not been told yet; its next prompt says why. */
  interrupted?: InterruptCause;
  /**
   * Whether the parent was told about the agent's latest settlement: by a delivered completion nudge,
   * or by the inline result of a foreground Agent call. Cleared when the agent runs again.
   */
  reportedToParent?: boolean;
  /** The message the current continuation was started with, kept until it settles so a restore cannot lose it. */
  continuationPrompt?: string;
  abortController?: AbortController;
  /**
   * Completion gate, created at spawn, opened exactly once at the terminal
   * transition; never the run's own promise.
   */
  promise?: Promise<string>;
  /** Steering messages queued before the session was ready. */
  pendingSteers?: string[];
  /** Applied right after the agent's next compaction. */
  scheduledSwitch?: ScheduledSwitch;
  /** The latest scheduled switch being applied; the agent's next request waits for it. Never rejects. */
  switching?: Promise<void>;
  /** Lifecycle wrapper for the output file stream. */
  outputLog?: AgentOutputLog;
  /**
   * Model key the spawn reserved a concurrency slot for. Set at spawn; used
   * to re-reserve the slot when a settled agent is continued. Undefined when
   * the spawn had no model key (re-reservation is skipped entirely).
   */
  modelKey?: string;
  /**
   * Whether the run promise chain has fully settled (its .finally ran).
   * False at spawn and while a continuation is running; true after every
   * settlement. Guards continuation against racing settlement cleanup.
   */
  settled: boolean;
  /**
   * Number of settlements so far (first run = 1, each continuation run
   * increments). Written at the top of the shared settlement chain's
   * .finally, before the completion callback fires, so the coordinator can
   * tell a continuation settlement from the first one. Never-started stops
   * (queued stop, already-aborted spawn) never increment it.
   */
  settlementCount: number;
  /**
   * Spawning-session ExtensionContext, attached by the coordinator at spawn
   * for every spawn. Kept for the record's lifetime so the UI-notify
   * fallback can reach a live context on any later nudge (continuations of
   * foreground agents included). Dies with the record at Clear/dispose.
   */
  spawnCtx?: ExtensionContext;
  /**
   * Lifetime cost already added to the session total (tallyCompletion
   * baseline). Undefined until the first settlement; continuations add only
   * the delta since the last tally.
   */
  talliedCost?: number;
  /** Whether the agent is in the session's done count: set at the first settlement that is not `awaiting_input`. */
  counted?: boolean;
  /**
   * Widget live-view state, attached by the coordinator at spawn. Retained
   * across settlement so a continuation keeps feeding the same view.
   */
  liveView?: LiveView;
  /**
   * Coordinator-supplied live-view bridge (tool activity + streamed text), captured at spawn and
   * re-wired on continuation. Without it the widget would show a static "thinking…" while a
   * continued agent runs.
   */
  liveViewCallbacks?: Pick<RunCallbacks, "onToolActivity" | "onTextDelta">;
  /**
   * How a Workflow run's execution ends when the manager asks: "stop" requests the remote stop,
   * "shutdown" ends this session's observation only. It never settles the record synchronously —
   * a remote run's status follows the endpoint's answer.
   */
  endWorkflowRun?: (reason: "stop" | "shutdown") => void;
  /**
   * Be told this record's own display changed, by whoever is watching it live (a Workflow run's
   * details view). Attached by the run next to its record; the returned function stops the watching.
   */
  watchSnapshot?: (onChange: () => void) => () => void;
}

/**
 * Accumulated statistics: usage breakdown, tool uses, turn count.
 * Used by widget (stats display), tool-execution (details building), menus (result viewer).
 */
export interface AgentAccumulatedStats {
  /**
   * Lifetime usage breakdown, accumulated via `message_end` events. Survives
   * compaction. Total = input + output (see getLifetimeTotal; cacheRead/cacheWrite
   * and cost deliberately excluded — see issue #38). Initialized to zeros at spawn.
   */
  lifetimeUsage: LifetimeUsage;
  toolUses: number;
  /** Final turn count (set on completion). Used by widget after activity cleanup. */
  turnCount?: number;
  /** Max turns limit (from invocation or default). */
  maxTurns?: number;
  /** Number of times this agent's session has compacted. Initialized to 0 at spawn. */
  compactionCount: number;
  /** Last-known context usage percentage (0–100), captured at completion. */
  contextPercent?: number | null;
}
