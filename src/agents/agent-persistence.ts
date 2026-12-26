/**
 * agent-persistence.ts — the subagents of one main session, on disk (ADR-0016).
 *
 * A saved main session `<file>.jsonl` gets a sibling directory `<file>.subagents/`, holding for every
 * retained subagent `<agentId>.json` (the state its record is rebuilt from) and pi's own session file
 * `<timestamp>_<agentId>.jsonl` (its conversation). pi lists `*.jsonl` files of the session directory
 * only, so these never show up in `/resume`.
 *
 * `owner.json` names the process running the agents. A second pi on the same main session must not
 * restore agents that are alive in the first one, nor write over their files.
 *
 * Saving is best-effort: a failing disk costs the restore, never the run.
 */

import { mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type {
  AgentAccumulatedStats,
  AgentDisplayInfo,
  AgentLifecycle,
  ScheduledSwitch,
  SpawnParams,
  InterruptCause,
} from "../types.ts";

const VERSION = 1;
const OWNER_FILE = "owner.json";
const PARENT_SUFFIX = ".jsonl";
const DIR_SUFFIX = ".subagents";

/** Everything a record is rebuilt from. The conversation itself is in `sessionFile`. */
export interface SavedAgent {
  version: typeof VERSION;
  id: string;
  savedAt: number;
  /** Name of the agent's session file in the same directory; absent until its session was created. */
  sessionFile?: string;
  spawn: SpawnParams;
  lifecycle: AgentLifecycle;
  display: AgentDisplayInfo;
  stats: AgentAccumulatedStats;
  result?: string;
  error?: string;
  modelKey?: string;
  settlementCount: number;
  talliedCost?: number;
  counted?: boolean;
  reportedToParent?: boolean;
  interrupted?: InterruptCause;
  scheduledSwitch?: ScheduledSwitch;
  /** Messages accepted for the agent that its conversation may not hold yet. */
  pendingMessages?: string[];
}

interface Owner {
  pid: number;
  /** Tells a live owner from an unrelated process that got its pid; Linux only. */
  startTime?: string;
}

/** Start time of a process in clock ticks since boot, where /proc offers it. */
function processStartTime(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // Field 22, counted after the command name, which may itself contain spaces and parentheses.
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    return undefined;
  }
}

function isAlive(owner: Owner): boolean {
  try {
    process.kill(owner.pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  const startTime = processStartTime(owner.pid);
  return owner.startTime === undefined || startTime === undefined || owner.startTime === startTime;
}

/** Whole-file replacement, so a crash mid-write leaves the previous state readable. */
function writeAtomically(path: string, value: unknown): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  renameSync(tmp, path);
}

function isSavedAgent(value: unknown): value is SavedAgent {
  const saved = value as Partial<SavedAgent> | null;
  return (
    typeof saved === "object" &&
    saved !== null &&
    saved.version === VERSION &&
    typeof saved.id === "string" &&
    typeof saved.spawn?.prompt === "string" &&
    typeof saved.lifecycle?.status === "string" &&
    typeof saved.display?.type === "string" &&
    typeof saved.stats === "object"
  );
}

export class AgentPersistence {
  private owned = false;

  private constructor(
    /** Directory of this main session's subagents; it exists once `claim()` succeeded. */
    readonly dir: string,
    /** The main session's file, recorded as the parent of every child session. */
    readonly parentSession: string,
  ) {}

  /** Undefined for a main session that is not saved itself (`--no-session`): nothing could ever restore its agents. */
  static forSession(parentSession: string | undefined): AgentPersistence | undefined {
    if (!parentSession?.endsWith(PARENT_SUFFIX)) return undefined;
    return new AgentPersistence(parentSession.slice(0, -PARENT_SUFFIX.length) + DIR_SUFFIX, parentSession);
  }

  /**
   * Take the directory for this process, creating it. Returns false when a live process owns it or it
   * cannot be written: this session's agents are then not saved.
   */
  claim(): boolean {
    if (this.owned) return true;
    try {
      const owner = this.owner();
      if (owner && owner.pid !== process.pid && isAlive(owner)) return false;
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      writeAtomically(join(this.dir, OWNER_FILE), { pid: process.pid, startTime: processStartTime(process.pid) });
      this.owned = true;
    } catch {
      return false;
    }
    return true;
  }

  private owner(): Owner | undefined {
    try {
      const owner = JSON.parse(readFileSync(join(this.dir, OWNER_FILE), "utf8")) as Partial<Owner> | null;
      return typeof owner?.pid === "number" ? (owner as Owner) : undefined;
    } catch {
      return undefined;
    }
  }

  /** Whether an earlier process saved agents here. */
  hasSaved(): boolean {
    return this.agentFiles().length > 0;
  }

  /** The saved agents, oldest first. A file that cannot be read back is skipped and left in place. */
  load(): SavedAgent[] {
    const agents: SavedAgent[] = [];
    for (const name of this.agentFiles()) {
      try {
        const saved: unknown = JSON.parse(readFileSync(join(this.dir, name), "utf8"));
        if (isSavedAgent(saved)) agents.push(saved);
      } catch {
        /* unreadable: nothing to restore from it */
      }
    }
    return agents.sort((a, b) => a.lifecycle.startedAt - b.lifecycle.startedAt);
  }

  private agentFiles(): string[] {
    return this.files().filter((name) => name.endsWith(".json") && name !== OWNER_FILE);
  }

  private files(): string[] {
    try {
      return readdirSync(this.dir);
    } catch {
      return [];
    }
  }

  save(agent: Omit<SavedAgent, "version" | "savedAt">): void {
    if (!this.claim()) return;
    try {
      const saved: SavedAgent = {
        ...agent,
        ...(agent.sessionFile ? { sessionFile: basename(agent.sessionFile) } : {}),
        version: VERSION,
        savedAt: Date.now(),
      };
      writeAtomically(join(this.dir, `${agent.id}.json`), saved);
    } catch {
      /* best effort: the run goes on, unsaved */
    }
  }

  /** Delete everything kept for an agent: its state and its conversation. */
  remove(id: string): void {
    if (!this.owned) return;
    try {
      for (const name of this.files()) {
        if (name === `${id}.json` || name.endsWith(`_${id}.jsonl`)) rmSync(join(this.dir, name), { force: true });
      }
    } catch {
      /* best effort: what stays is offered again by the next restore */
    }
  }

  /** Give the directory up at an orderly shutdown; one without agents goes away. */
  release(): void {
    if (!this.owned) return;
    this.owned = false;
    try {
      rmSync(join(this.dir, OWNER_FILE), { force: true });
      rmdirSync(this.dir);
    } catch {
      /* not empty: the agents in it are what the next session start restores */
    }
  }
}
