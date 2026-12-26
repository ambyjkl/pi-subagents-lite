/**
 * menu-running-agents.ts — Running agents menu concern.
 *
 * Uses SelectList from @earendil-works/pi-tui via ctx.ui.custom.
 * Agent list is a snapshot at construction time (stale until re-entry is acceptable).
 * Selecting an agent opens an actions submenu (SelectList).
 *
 * Exports:
 *   - showRunningAgentsMenu: list running/queued/completed agents
 *   - buildAgentActionsList: per-agent action sub-menu (view details/result, steer, stop, clear)
 *
 * Private helpers (single-consumer, co-located):
 *   - showTextViewer: show simple text viewer for result/error
 *
 * What a record's own details are - its conversation, a Workflow run's entries - is one open path in
 * record-details.ts, shared with the widget.
 */

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  Input,
  matchesKey,
  SelectList,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type SelectItem,
} from "@earendil-works/pi-tui";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import {
  isActiveRecord,
  isLiveRecord,
  isParkedRecord,
  SHORT_ID_LENGTH,
  statusLabel,
  type AgentRecord,
  type ScheduledSwitch,
  type ThinkingLevel,
} from "../../types.ts";
import { hasConversation } from "../../agents/conversation.ts";
import { getSessionContextPercent } from "../../agents/usage.ts";
import { parseModelKey, VALID_THINKING_LEVELS } from "../../utils.ts";
import { SearchableSelectDialog } from "../searchable-select.ts";
import { openRecordDetails } from "../record-details.ts";
import { getDisplayName, recordDisplayName, agentBulletPrefix, formatMs } from "../format.ts";
import { plainText } from "../sanitize.ts";
import {
  SEPARATOR_ID,
  buildModelOptions,
  buildSelectListTheme,
  createDelegatingComponent,
  extractConfiguredModels,
  installSeparatorSkip,
} from "./helpers.ts";
import { overlayViewportRows } from "../overlay.ts";
import { getManager, getStore } from "../../shell.ts";
import { resumeInterruptedAgents } from "../../agents/restore-agents.ts";
import type { Theme } from "../types.ts";

/** The frozen text a record ends with, in a scrolling overlay of its own. */
async function showTextViewer(
  ctx: ExtensionCommandContext,
  record: AgentRecord,
  kind: "result" | "error",
  text: string,
): Promise<void> {
  const titleSuffix = kind === "result" ? record.id.slice(0, SHORT_ID_LENGTH) : "Error";
  // Error text carries provider bodies and child stderr, result text carries whatever the
  // agent echoed back: neither may reach the terminal with a control sequence intact.
  const textLines = text.split("\n").map((line) => plainText(line));
  const displayName = recordDisplayName(record, getDisplayName(record.display.type));
  const chromeLines = 5; // top border + title + sep + footer + bottom border
  let scrollOffset = 0;
  let autoScroll = true;
  // The rows on screen: `textLines` wrapped at the width of the frame they were last painted in, so
  // scrolling moves the rows the reader sees rather than the lines the text was written with. The wrap
  // covers the whole text (~16ms for 2,000 lines of it) and pi composites an open overlay on every
  // ~16ms frame, so it is redone on a width change only.
  let rows = textLines;
  let rowsInnerW = -1;

  await ctx.ui.custom<void>(
    (tui, theme, _kb, done) => {
      const border = theme.fg("border", "│");

      const viewportHeight = () => overlayViewportRows(tui.terminal.rows, chromeLines);
      // How far the wrapped rows may scroll - the bound the painted frame and the scroll keys must agree on.
      const scrollMax = () => Math.max(0, rows.length - viewportHeight());

      return {
        invalidate() {},
        render(width: number) {
          const innerW = width - 4;
          if (innerW !== rowsInnerW) {
            rowsInnerW = innerW;
            rows = textLines.flatMap((line) => wrapTextWithAnsi(line, innerW));
          }
          const out: string[] = [theme.fg("border", `\u256d${"\u2500".repeat(width - 2)}\u256e`)];

          // Title row: │ name · suffix pad │
          const titleStr = theme.bold(theme.fg("accent", `${displayName} \u00b7 ${titleSuffix}`));
          const titlePad = Math.max(0, innerW - visibleWidth(titleStr));
          out.push(`${border} ${truncateToWidth(titleStr + " ".repeat(titlePad), innerW, "...", true)} ${border}`);

          // Separator
          out.push(`${border} ${theme.fg("dim", "\u2500".repeat(innerW))} ${border}`);

          // Content with scrolling
          const vp = viewportHeight();
          const maxScroll = scrollMax();
          if (autoScroll) scrollOffset = maxScroll;
          const vs = Math.min(scrollOffset, maxScroll);
          const visible = rows.slice(vs, vs + vp);

          for (let i = 0; i < vp; i++) {
            const line = visible[i] ?? "";
            const padLen = Math.max(0, innerW - visibleWidth(line));
            out.push(`${border} ${line}${" ".repeat(padLen)} ${border}`);
          }

          // Footer
          const scrollPct = rows.length <= vp ? "100%" : `${Math.round(((vs + vp) / rows.length) * 100)}%`;
          const count = theme.fg("dim", `${rows.length} lines \u00b7 ${scrollPct}`);
          const footerText = theme.fg("dim", "q/Esc close");
          const gap = Math.max(1, innerW - visibleWidth(count) - visibleWidth(footerText));
          out.push(`${border} ${count}${" ".repeat(gap)}${footerText} ${border}`);

          out.push(theme.fg("border", `\u2570${"\u2500".repeat(width - 2)}\u256f`));
          return out;
        },
        handleInput(data: string) {
          if (matchesKey(data, "q") || matchesKey(data, "escape")) {
            done();
            return;
          }

          const vp = viewportHeight();
          const maxScroll = scrollMax();

          if (matchesKey(data, "up")) {
            scrollOffset = Math.max(0, scrollOffset - 1);
            autoScroll = scrollOffset >= maxScroll;
          } else if (matchesKey(data, "down")) {
            scrollOffset = Math.min(maxScroll, scrollOffset + 1);
            autoScroll = scrollOffset >= maxScroll;
          } else if (matchesKey(data, "pageUp")) {
            scrollOffset = Math.max(0, scrollOffset - vp);
            autoScroll = false;
          } else if (matchesKey(data, "pageDown")) {
            scrollOffset = Math.min(maxScroll, scrollOffset + vp);
            autoScroll = scrollOffset >= maxScroll;
          } else if (matchesKey(data, "home") || data === "g") {
            scrollOffset = 0;
            autoScroll = false;
          } else if (data === "G") {
            scrollOffset = maxScroll;
            autoScroll = true;
          }
        },
      };
    },
    { overlay: true },
  );
}

/** `provider/model-id` of the model a live agent's session is on. */
function modelLabel(record: AgentRecord): string {
  const model = record.execution.session?.model;
  return model ? `${model.provider}/${model.id}` : "unknown";
}

/** What a change row shows: the value now, and the one waiting for the next compaction. */
function changeLabel(current: string, scheduled: string | undefined): string {
  return scheduled ? `${current} → ${scheduled} after compaction` : current;
}

/** Row value of "Cancel scheduled change"; no model key or thinking level reads like this. */
const CANCEL_SCHEDULED = "__cancel_scheduled__";

interface PickerSetup {
  ctx: ExtensionCommandContext;
  record: AgentRecord;
  theme: Theme;
  setActive: (c: Component) => void;
  /** Return to the agent's actions. */
  back: () => void;
  /** Leave the agent's actions, once a change was made. */
  done: () => void;
}

/**
 * Ask when a change takes effect. Another model or level cannot use the provider's cache of the
 * conversation, so changing now re-sends all of it; right after a compaction there is little to re-send.
 */
function buildWhenPicker(
  { record, theme }: PickerSetup,
  question: string,
  onSelect: (when: "now" | "scheduled") => void,
  onCancel: () => void,
): Component {
  const session = record.execution.session;
  const percent = getSessionContextPercent(session);
  const scheduledNotes = [
    ...(percent === null ? [] : [`context is ${Math.round(percent)}% full`]),
    ...(session?.autoCompactionEnabled === false ? ["auto-compaction is off"] : []),
  ];
  const list = new SelectList(
    [
      { value: "now", label: "Now", description: "re-sends the whole context uncached" },
      { value: "scheduled", label: "After the next compaction", description: scheduledNotes.join(", ") || undefined },
    ],
    2,
    buildSelectListTheme(theme),
  );
  list.onSelect = (item) => onSelect(item.value === "now" ? "now" : "scheduled");
  list.onCancel = onCancel;
  return {
    render: (width) => [truncateToWidth(question, width), "", ...list.render(width)],
    handleInput: (data) => list.handleInput(data),
    invalidate: () => list.invalidate(),
  };
}

/** Schedule a change for after the agent's next compaction and tell the user. */
function scheduleSwitch({ ctx, record, done }: PickerSetup, change: ScheduledSwitch, what: string, to: string): void {
  const shortId = record.id.slice(0, SHORT_ID_LENGTH);
  const error = getManager()?.scheduleSwitch(record.id, change);
  if (error) ctx.ui.notify(`Could not change the ${what} of ${shortId}: ${error}`, "error");
  else ctx.ui.notify(`${shortId} switches to ${to} after its next compaction`, "info");
  done();
}

function cancelScheduledSwitch({ ctx, record, done }: PickerSetup, part: keyof ScheduledSwitch, what: string): void {
  getManager()?.cancelScheduledSwitch(record.id, part);
  ctx.ui.notify(`${record.id.slice(0, SHORT_ID_LENGTH)} keeps its ${what}`, "info");
  done();
}

/** Pick the model a live agent uses, and from when on. Escape returns to the agent's actions. */
function buildModelPicker(setup: PickerSetup, modelOptions: readonly string[]): Component {
  const { ctx, record, theme, setActive, back, done } = setup;
  const shortId = record.id.slice(0, SHORT_ID_LENGTH);
  const current = record.execution.session?.model;
  const currentKey = current ? `${current.provider}/${current.id}` : null;
  const scheduled = record.execution.scheduledSwitch?.model;
  const store = getStore();
  const options = buildModelOptions([...modelOptions], currentKey, extractConfiguredModels(store.agentConfigSnapshot()))
    // "(inherits parent)" names no model: a running agent already has one.
    .filter((o) => o.value !== "(inherits parent)");
  if (scheduled) {
    options.unshift({
      value: CANCEL_SCHEDULED,
      label: `Cancel scheduled change to ${scheduled.provider}/${scheduled.id}`,
    });
  }
  const picker = new SearchableSelectDialog(
    options,
    currentKey,
    {
      onSelect: async (value) => {
        if (value === CANCEL_SCHEDULED) {
          cancelScheduledSwitch(setup, "model", "model");
          return;
        }
        const parsed = parseModelKey(value);
        const model = parsed ? ctx.modelRegistry.find(parsed.provider, parsed.modelId) : undefined;
        if (!model) {
          ctx.ui.notify(`Model ${value} not found`, "error");
          back();
          return;
        }
        const applyNow = async () => {
          const error = await getManager()?.setModel(record.id, model);
          if (error) ctx.ui.notify(`Could not change the model of ${shortId}: ${error}`, "error");
          else ctx.ui.notify(`${shortId} uses ${value} from its next request`, "info");
          done();
        };
        if (value === currentKey) {
          await applyNow();
          return;
        }
        const { provider, id, name } = model;
        setActive(
          buildWhenPicker(
            setup,
            `Change the model of ${shortId} to ${value}:`,
            (when) => {
              if (when === "now") void applyNow();
              else scheduleSwitch(setup, { model: { provider, id, name } }, "model", value);
            },
            () => setActive(picker),
          ),
        );
      },
      onCancel: back,
    },
    theme,
  );
  return picker;
}

/** Pick the reasoning level a live agent uses, and from when on; only levels its model, or the scheduled one, supports. */
function buildThinkingPicker(setup: PickerSetup): Component {
  const { ctx, record, theme, setActive, back, done } = setup;
  const shortId = record.id.slice(0, SHORT_ID_LENGTH);
  const session = record.execution.session;
  const scheduled = record.execution.scheduledSwitch;
  const nextModel = scheduled?.model && ctx.modelRegistry.find(scheduled.model.provider, scheduled.model.id);
  const models = [session?.model, nextModel].filter((model) => model !== undefined);
  const supported = VALID_THINKING_LEVELS.filter((level) =>
    models.some((model) => getSupportedThinkingLevels(model).includes(level)),
  );
  const items: SelectItem[] = supported.map((level) => ({
    value: level,
    label: level === session?.thinkingLevel ? `${level} (current)` : level,
    description: !models.some((model) => model.reasoning) ? "(not supported by this model)" : undefined,
  }));
  if (scheduled?.thinkingLevel) {
    items.unshift({ value: CANCEL_SCHEDULED, label: `Cancel scheduled change to ${scheduled.thinkingLevel}` });
  }
  const list = new SelectList(items, 10, buildSelectListTheme(theme));
  const currentIndex = items.findIndex((item) => item.value === session?.thinkingLevel);
  if (currentIndex > 0) list.setSelectedIndex(currentIndex);
  list.onSelect = (item) => {
    if (item.value === CANCEL_SCHEDULED) {
      cancelScheduledSwitch(setup, "thinkingLevel", "thinking level");
      return;
    }
    const level = item.value as ThinkingLevel;
    const applyNow = () => {
      const result = getManager()?.setThinkingLevel(record.id, level);
      if (!result || "error" in result) {
        ctx.ui.notify(`Could not change the thinking level of ${shortId}: ${result?.error ?? "no manager"}`, "error");
      } else {
        ctx.ui.notify(`${shortId} thinks at ${result.level} from its next request`, "info");
      }
      done();
    };
    if (level === session?.thinkingLevel) {
      applyNow();
      return;
    }
    setActive(
      buildWhenPicker(
        setup,
        `Change the thinking level of ${shortId} to ${level}:`,
        (when) => {
          if (when === "now") applyNow();
          else scheduleSwitch(setup, { thinkingLevel: level }, "thinking level", level);
        },
        () => setActive(list),
      ),
    );
  };
  list.onCancel = back;
  return list;
}

/**
 * Build a SelectList of actions for a single agent (view result/error/snapshot,
 * steer, stop) for use as a submenu inside a delegating component.
 * @param done — return to the parent agent list (cancel / no actions).
 * @param setActive — swap the delegating component's active child (steer input).
 * @param onClose — close the entire menu (stop).
 * @param modelOptions — "provider/model-id" strings the model of a live agent can be switched to.
 */
export function buildAgentActionsList(
  ctx: ExtensionCommandContext,
  record: AgentRecord,
  theme: Theme,
  done: () => void,
  setActive: (c: Component) => void,
  onClose: () => void,
  modelOptions: readonly string[] = [],
): SelectList {
  const items: SelectItem[] = [];
  const shortId = record.id.slice(0, SHORT_ID_LENGTH);
  const active = isActiveRecord(record);
  const awaiting = record.lifecycle.status === "awaiting_input";
  const interrupted = record.lifecycle.status === "interrupted";
  const parked = isParkedRecord(record);
  const hasSession = !!record.execution.session;
  const canView = hasConversation(record);
  const hasResult = !!record.result && record.result.length > 0;
  const hasError = !!record.error && record.error.length > 0;

  if (record.workflow) {
    // A run has no conversation to show, but it has what this client watched: its entries, one per row.
    items.push({ value: "view-details", label: "View details" });
  }
  if (record.lifecycle.status === "running" && canView) {
    items.push({ value: "view-snapshot", label: "View snapshot" });
  }
  if (canView && !active) {
    items.push({ value: "view-conversation", label: "View conversation" });
  }
  if (hasResult) {
    items.push({ value: "view-result", label: "View result" });
  }
  if (hasError) {
    items.push({ value: "view-error", label: "View error" });
  }
  if (interrupted) items.push({ value: "resume", label: "Resume" });
  if (active || parked) {
    // US-29: a workflow run has no session to steer or chat with — it takes input when it is created
    // and nothing after. Stopping it is offered because the endpoint does answer a stop.
    if (!record.workflow) {
      // A parked agent is continued, not steered: the message resumes it.
      const continueLabel = interrupted ? "Resume with a message" : "Continue";
      items.push({ value: "steer", label: parked ? continueLabel : "Steer" });
      // Takes effect with the agent's next request; a request already running finishes as it started.
      const scheduled = record.execution.scheduledSwitch;
      const nextModel = scheduled?.model && `${scheduled.model.provider}/${scheduled.model.id}`;
      if (hasSession) {
        items.push({ value: "model", label: `Change model: ${changeLabel(modelLabel(record), nextModel)}` });
      }
      // The levels on offer are the model's: no model, no list.
      if (record.execution.session?.model) {
        const level = changeLabel(record.execution.session.thinkingLevel, scheduled?.thinkingLevel);
        items.push({ value: "thinking", label: `Change thinking level: ${level}` });
      }
      items.push({ value: "chat", label: `Chat mode: ${record.lifecycle.chatMode ? "ON" : "OFF"}` });
      if (awaiting && record.lifecycle.chatMode) items.push({ value: "submit", label: "Submit to the main agent" });
    }
    items.push({ value: "stop", label: "Stop" });
  }
  // Clearing an interrupted agent drops it for good, which is how the user declines to resume it.
  if (!active && !awaiting) items.push({ value: "clear", label: "Clear" });

  if (items.length === 0) {
    ctx.ui.notify(`Agent ${shortId} — no actions available`, "info");
    done();
    return new SelectList([], 5, buildSelectListTheme(theme));
  }

  const list = new SelectList(items, 10, buildSelectListTheme(theme));
  const pickerSetup = { ctx, record, theme, setActive, back: () => setActive(list), done };
  list.onSelect = async (item) => {
    if (item.value === "view-snapshot" || item.value === "view-conversation" || item.value === "view-details") {
      // pi never awaits a selection callback, so a rejection here would end the process: the session a
      // record had when these items were built can be gone by the choice.
      try {
        await openRecordDetails(ctx.ui, record, ctx);
      } catch (err) {
        ctx.ui.notify(`Failed to open details: ${String(err)}`, "error");
      }
    } else if (item.value === "view-result") {
      await showTextViewer(ctx, record, "result", record.result!);
    } else if (item.value === "view-error") {
      await showTextViewer(ctx, record, "error", record.error!);
    } else if (item.value === "steer") {
      // Swap to an inline steer input within the menu context.
      const input = new Input();
      input.setValue("");
      input.onSubmit = async (value) => {
        const trimmed = value.trim();
        if (trimmed) {
          const sent = await getManager()!.steer(record.id, trimmed, { source: "user" });
          ctx.ui.notify(sent ? `Steer sent to ${shortId}…` : `Steer failed for ${shortId}`, sent ? "info" : "error");
        }
        setActive(list);
      };
      input.onEscape = () => setActive(list);
      setActive(input);
    } else if (item.value === "resume") {
      const resumed = getManager()?.resumeInterrupted(record.id);
      ctx.ui.notify(
        resumed ? `Resumed ${shortId}` : `Could not resume ${shortId}: its model is gone or has no free slot`,
        resumed ? "info" : "error",
      );
      onClose();
    } else if (item.value === "model") {
      setActive(buildModelPicker(pickerSetup, modelOptions));
    } else if (item.value === "thinking") {
      setActive(buildThinkingPicker(pickerSetup));
    } else if (item.value === "chat") {
      const enabled = !record.lifecycle.chatMode;
      getManager()?.setChatMode(record.id, enabled);
      ctx.ui.notify(`Chat mode ${enabled ? "ON" : "OFF"} for ${shortId}`, "info");
      done();
    } else if (item.value === "submit") {
      const submitted = getManager()?.submit(record.id);
      ctx.ui.notify(submitted ? `Submitted ${shortId}` : `Could not submit ${shortId}`, submitted ? "info" : "error");
      onClose();
    } else if (item.value === "stop") {
      getManager()?.abort(record.id, "user");
      // A remote run's stop is the endpoint's answer, which arrives after the menu closes.
      ctx.ui.notify(record.workflow ? `Stop requested for ${shortId}` : `Stopped ${shortId}`, "info");
      onClose();
    } else if (item.value === "clear") {
      getManager()?.clear(record.id);
      ctx.ui.notify(`Cleared ${shortId}`, "info");
      onClose();
    }
  };
  list.onCancel = () => done();
  return list;
}

export async function showRunningAgentsMenu(
  ctx: ExtensionCommandContext,
  modelOptions: readonly string[] = [],
): Promise<void> {
  const agents = getManager()?.listAgents() ?? [];
  if (agents.length === 0) {
    ctx.ui.notify("No agents have been spawned this session", "info");
    return;
  }
  const running = agents.filter(isActiveRecord);
  const finished = agents.filter((r) => !isLiveRecord(r));
  const completed = agents.filter((r) => r.lifecycle.status === "completed");
  const interrupted = agents.filter((r) => r.lifecycle.status === "interrupted");

  await ctx.ui.custom((_tui, theme, _kb, done) => {
    const buildAgentItems = (): SelectItem[] => {
      // One timestamp for every row: rows stay mutually consistent instead of
      // skewing by a millisecond per Date.now() call.
      const now = Date.now();
      const items: SelectItem[] = agents.map((record) => {
        // Finished runs freeze at completion; the now fallback is defensive only
        // (completedAt is stamped on every terminal path and cleared on continue).
        // A parked agent stopped working when its turn ended or pi went away: its clock is frozen too.
        const active = isActiveRecord(record);
        const end = active ? now : (record.lifecycle.completedAt ?? now);
        const duration = formatMs(end - record.lifecycle.startedAt);
        const ago = active ? "" : ` ${formatMs(now - end)} ago`;
        const statusIcon =
          record.lifecycle.status === "running"
            ? "\u25B6"
            : record.lifecycle.status === "completed"
              ? "\u2713"
              : record.lifecycle.status === "queued"
                ? "\u23F3"
                : record.lifecycle.status === "awaiting_input"
                  ? "\u25D0"
                  : record.lifecycle.status === "interrupted"
                    ? "\u25EB"
                    : record.lifecycle.status === "error"
                      ? "\u2717"
                      : "\u2022";
        const headline = record.display.description ? record.display.description : "";
        const suffix = headline ? ` \u2014 ${headline}` : "";
        const bullet = agentBulletPrefix(record.display.type);
        return {
          value: record.id,
          label: `${statusIcon} ${record.id.slice(0, SHORT_ID_LENGTH)}  ${bullet}${recordDisplayName(record, record.display.type)}  ${statusLabel(record.lifecycle.status)}  ${duration}${suffix}${ago}`,
        };
      });
      if (interrupted.length > 0) {
        items.push({ value: SEPARATOR_ID, label: " " });
        items.push({ value: "__resume-all", label: `Resume ${interrupted.length} interrupted agent(s)` });
      }
      if (running.length > 0) {
        items.push({ value: SEPARATOR_ID, label: " " });
        items.push({ value: "__stop-all", label: `Stop ${running.length} running agent(s)` });
      }
      if (finished.length > 0) {
        // One group: "Clear done" (only when completed agents exist) above "Clear all".
        // completed is always a subset of finished, so the group is [Clear done, Clear all]
        // or [Clear all] — never [Clear done] alone.
        items.push({ value: SEPARATOR_ID, label: " " });
        if (completed.length > 0) {
          items.push({ value: "__clear-done", label: "Clear done" });
        }
        items.push({ value: "__clear-all", label: "Clear all" });
      }
      return items;
    };

    const agentList = new SelectList(buildAgentItems(), 15, buildSelectListTheme(theme));
    // SelectList does not skip __sep__ rows itself; install the same skip
    // mechanism the wrapped menus use.
    installSeparatorSkip(agentList);

    const delegator = createDelegatingComponent(agentList);

    agentList.onSelect = async (item) => {
      if (item.value === "__resume-all") {
        const manager = getManager();
        const paused = interrupted.filter((r) => r.lifecycle.status === "interrupted");
        if (manager) resumeInterruptedAgents(ctx, manager, paused);
        done(undefined);
        return;
      }
      if (item.value === "__stop-all") {
        for (const r of running) {
          getManager()?.abort(r.id, "user");
        }
        // Honest for the mixed case: a workflow run's stop is only requested here.
        const wording = running.some((r) => r.workflow) ? "Stop requested for" : "Stopped";
        ctx.ui.notify(`${wording} ${running.length} running agent(s)`, "info");
        done(undefined);
        return;
      }
      if (item.value === "__clear-all") {
        for (const r of finished) {
          getManager()?.clear(r.id);
        }
        ctx.ui.notify(`Cleared ${finished.length} finished agent(s)`, "info");
        done(undefined);
        return;
      }
      if (item.value === "__clear-done") {
        for (const r of completed) {
          getManager()?.clear(r.id);
        }
        ctx.ui.notify(`Cleared ${completed.length} completed agent(s)`, "info");
        done(undefined);
        return;
      }
      const record = agents.find((r) => r.id === item.value);
      if (record) {
        const actionsList = buildAgentActionsList(
          ctx,
          record,
          theme,
          () => {
            delegator.setActive(agentList);
          },
          delegator.setActive.bind(delegator),
          () => done(undefined),
          modelOptions,
        );
        delegator.setActive(actionsList);
      }
    };
    agentList.onCancel = () => done(undefined);

    // Simple title wrapper — SettingsListWrapper doesn't work with delegators
    // because it intercepts onSelect on the wrapper target, not on the active child.
    const sep = "\u2500";
    const title = theme.bold(theme.fg("accent", "Running Agents"));
    return {
      invalidate() {
        delegator.invalidate();
      },
      render(width: number) {
        const lines: string[] = [];
        lines.push(sep.repeat(width));
        lines.push("");
        lines.push("  " + title);
        lines.push("");
        lines.push(...delegator.render(width));
        lines.push("");
        lines.push(sep.repeat(width));
        return lines;
      },
      handleInput(data: string) {
        delegator.handleInput?.(data);
      },
    };
  });
}
