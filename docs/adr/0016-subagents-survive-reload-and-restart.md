# Subagents survive a reload and a restart

Child sessions lived in memory only. `/reload`, quitting pi or a crash killed every running subagent,
lost its conversation, and left the main agent waiting for a report that could never come. A `/reload`
is routine (a changed setting, a new extension), and a long background task was the price of it.

## Decision

**What is saved.** A saved main session `<file>.jsonl` gets a sibling directory `<file>.subagents/`
with, per retained agent, pi's own session file (the conversation) and `<agentId>.json` (what its
record is rebuilt from: spawn parameters, lifecycle, stats, result, messages it may not have read).
pi lists only `*.jsonl` files directly in the session directory, so children do not appear in
`/resume`. A main session that is not saved (`--no-session`) keeps its agents in memory, as before.
Saving is best effort: a failing disk costs the restore, never the run. Clearing an agent deletes its
files. Workflow runs are not saved; they have their own remote identity.

**One owner.** `owner.json` names the process running the agents (pid and start time, so a recycled
pid is not mistaken for it). A second pi opened on the same session neither restores them nor saves
its own, and says so: two processes continuing one conversation would corrupt it, and would do the
work twice in one checkout.

**Interrupted.** A record that was running or queued when pi went away comes back `interrupted`:
paused, not finished, resumable, stoppable and clearable. It holds no slot. "Clear all" and compaction
leave it alone. Who resumes it depends on why pi went away:

| `session_start`         | Agents this cut off       | Agents already paused before                 |
| ----------------------- | ------------------------- | -------------------------------------------- |
| `reload`                | resume by themselves      | undecided: ask again; declined: stay paused  |
| anything else, with UI  | ask the user              | undecided: ask again; declined: stay, a hint |
| anything else, no UI    | stay paused, note to main | stay paused                                  |

A reload is something the user does to a working session, so carrying on is what they expect. After a
crash or a quit nobody knows how long ago that was: the checkout may have moved on, or the user may
have closed pi to stop the agents. If the user says no, the main agent gets one quiet message that the
agent is not done. The question is never awaited by the event handler, because pi's start waits for it.

**Resuming.** The agent continues in its own conversation, with the same id, model and thinking level.
pi closes tool calls that never got a result; the prompt says whether pi was reloaded or restarted,
that such a call may or may not have taken effect, and carries the messages the conversation does not
hold. Only the restart note says that files may have changed and asks to check: a reload is immediate. An agent
that never began (queued, or cut off before its first message) starts from its original prompt and may
queue for a slot; one with a conversation needs a free slot now, like any continuation.

The system prompt and tools are built anew, as for a fresh spawn, because an edited `AGENTS.md` or
extension is a main reason to reload and must reach the agents already working. If nothing changed,
they come out the same and the resumed request only adds messages to the interrupted one, so the
provider's prompt cache still matches; a contract test pins this.

**Late and strict.** A restored record opens its session only when it is prompted again. A session
loads extensions, and a pi start should not pay for agents nobody will talk to. The viewer reads the
file until then. If the model, the agent type or the checkout is gone, the run fails with that reason
and the agent stays resumable. It never falls back to another model.

**Two steps.** Records are restored in `session_start`, but resumed in `resources_discover`, which pi
emits once the `session_start` handlers of all extensions ran: another extension may register the
agent's model only there.

**Reports.** The record knows whether the main agent was told about its latest settlement. A report
that was still pending when pi went away is sent after the restore; it wakes the main agent after a
reload, and only informs it after a restart, where the user has not asked for anything yet.

**Session settings** made in `/agents` (model overrides, concurrency limits, show cost) survive a
reload, and only that: they are handed over in memory, not saved. After a restart they are gone, as
"session" has always meant for them.

## Consequences

- Resuming is at-least-once: a command that was running when pi died may run again. The prompt says
  so, but only the agent can check.
- A foreground `Agent` call cut off by a crash reports as a later message, since its tool call is gone.
- Deleting a session in pi leaves its `.subagents` directory behind; nothing prunes it.
- Agent transcripts are now on disk next to the main session, readable by the user only (0700).
- Resuming everything after a crash without asking was rejected for the reasons above. Asking after a
  reload was too: it would interrupt a routine action to ask for what the user nearly always wants.
