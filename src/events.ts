import { isActiveRecord, isLiveRecord, SHORT_ID_LENGTH, type AgentRecord } from "./types.ts";

import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { matchesKey, isKeyRelease, getKeybindings } from "@earendil-works/pi-tui";
import { registerAgents, setAgentScanDirs, scanAndMerge } from "./agents/agent-types.ts";
import { AgentManager } from "./agents/agent-manager.ts";
import { restoreAgents, type ContinueRestored } from "./agents/restore-agents.ts";
import { AgentWidget, type UICtx } from "./ui/agent-widget.ts";
import { openRecordDetails } from "./ui/record-details.ts";
import { SpawnCoordinator } from "./spawn/spawn-coordinator.ts";
import { toolCallListener } from "./agents/tool-execution.ts";
import { invalidateAgentRow, cleanupInvalidations } from "./ui/renderer.ts";
import { registerAgentTool } from "./registration.ts";
import { createSessionLiveness } from "./session-liveness.ts";
import type { SessionLayer } from "./config/config-store.ts";
import { keepSessionLayer, takeSessionLayer } from "./config/reload-handoff.ts";
import { registerWorkflowTool } from "./workflows/workflow-tool.ts";
import { setWorkflowScanDirs, scanWorkflows } from "./workflows/workflow-registry.ts";
import { workflowFolders } from "./workflows/workflow-discovery.ts";
import { workflowWarningSink } from "./workflows/workflow-notices.ts";
import {
  getManager,
  getWidget,
  getCoordinator,
  getStore,
  getSessionCtx,
  setSessionCtx,
  setManager,
  setWidget,
  setCoordinator,
} from "./shell.ts";

// --- Config loader — session_start handler logic ---

/** Idempotent — safe to call on every session_start. */
export function ensureManagerAndWidget(): void {
  const currentManager = getManager();
  const currentWidget = getWidget();

  if (!currentManager) {
    // A record's row is stale after any of its writes, and every surface reads the record itself.
    const repaintRow = (record: AgentRecord) => {
      invalidateAgentRow(record.id);
      getWidget()?.update();
    };

    // Coordinator needs the manager, so wire onComplete after creating it. Invalidate the row on the
    // queued → running transition, and arm the widget's refresh: registering a record is the first
    // thing a workflow-only session ever does, and with no interval armed its rows would never
    // refresh and its finished row never expire while idle.
    const onStart = (record: AgentRecord) => {
      getWidget()?.ensureTimer();
      repaintRow(record);
    };

    const newManager = new AgentManager(
      undefined,
      getStore().concurrency as unknown as ConstructorParameters<typeof AgentManager>[1],
      onStart,
    );
    setManager(newManager);
    // Sync the manager as a config side-effect target (concurrency setters call setConcurrency).
    getStore().setDeps({ manager: newManager });

    const coordinator = new SpawnCoordinator(newManager);
    setCoordinator(coordinator);

    newManager.setOnComplete((record) => {
      coordinator.onAgentComplete(record);
      repaintRow(record);
    });
    // A run owner that has no waiter left paints nothing: its record writes are what the row and the
    // widget read, so the same invalidation is the only repaint they get.
    newManager.setOnRecordTouched(repaintRow);

    // A settled agent running again: the parent hears about a user's resume, and the
    // rows flip from finished to running at once instead of on the next timer tick.
    newManager.setOnResume((record, by) => {
      coordinator.onAgentResumed(record, by);
      invalidateAgentRow(record.id);
      getWidget()?.update();
    });

    // A change the user scheduled takes effect while they are doing something else.
    newManager.setOnScheduledSwitch((record, scheduled, error) => {
      repaintRow(record);
      const shortId = record.id.slice(0, SHORT_ID_LENGTH);
      const { model, thinkingLevel } = record.execution.session ?? {};
      const current = `${model?.provider}/${model?.id} • ${thinkingLevel}`;
      const wanted = scheduled.model ? `${scheduled.model.provider}/${scheduled.model.id}` : scheduled.thinkingLevel;
      const text = error
        ? `Could not switch ${shortId} to ${wanted} after its compaction: ${error}. It stays on ${current}`
        : `${shortId} compacted its context and now uses ${current}`;
      getSessionCtx()?.ui?.notify(text, error ? "error" : "info");
    });
  }

  if (!currentWidget) {
    const newWidget = new AgentWidget(getManager()!, (id: string) => getCoordinator()?.liveView(id));
    setWidget(newWidget);
    // Sync widget as config side-effect target — setDeps re-syncs all display settings from config.
    getStore().setDeps({ widget: newWidget });
  }
}

export async function scanAndRegisterAgents(ctx: ExtensionContext): Promise<void> {
  const agentDir = getAgentDir();
  const userAgentDir = path.join(agentDir, "agents");
  const projectTrusted = ctx.isProjectTrusted();
  const sharedAgentDir = projectTrusted ? path.join(ctx.cwd, ".agents", "agents") : "";
  const projectAgentDir = projectTrusted ? path.join(ctx.cwd, ".pi", "agents") : "";

  // Store scan dirs for on-demand discovery (agents added during the session)
  setAgentScanDirs(userAgentDir, projectAgentDir, sharedAgentDir);

  const disableDefaults = getStore().agent.disableDefaultAgents;

  const merged = await scanAndMerge({ disableDefaultAgents: disableDefaults });

  registerAgents(merged, { disableDefaultAgents: disableDefaults });
}

/** Trust-gated Workflow scan plus the schema that lists what was found. */
async function scanAndRegisterWorkflows(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
  // Nothing consumes the listing while the tool is unregistered, so off means the folders are not read and
  // their warnings are not shown to a session that has no Workflow tool at all.
  if (!getStore().workflows.enabled) return;
  setWorkflowScanDirs(workflowFolders(ctx.cwd, ctx.isProjectTrusted()));
  await scanWorkflows(workflowWarningSink(ctx));
  registerWorkflowTool(pi);
}

export async function loadConfigAndRegisterAgents(
  ctx: ExtensionContext,
  keptLayer?: Partial<SessionLayer>,
): Promise<void> {
  // Project config (.pi/subagents-lite.json) loads only in trusted projects,
  // mirroring the .pi/agents scan-dir gate in scanAndRegisterAgents.
  const projectDir = ctx.isProjectTrusted() ? path.join(ctx.cwd, ".pi") : undefined;
  getStore().setProjectDir(projectDir);
  // ConfigStore is authoritative for config + session overrides + widget/manager
  // side effects.
  getStore().reload(keptLayer);
  ensureManagerAndWidget();
  await scanAndRegisterAgents(ctx);
}

// --- Event listener setup ---

/** Open the record's details; the viewer itself owns the widget's viewer-open flag. */
async function openViewer(ctx: ExtensionContext, record: AgentRecord | null): Promise<void> {
  if (!record) return;
  await openRecordDetails(ctx.ui, record, ctx);
}

type InputListenerResult = { consume: true } | undefined;

/** Exposed for tests to drive the real handler with a stubbed ctx. */
export function createNavInputHandler(ctx: ExtensionContext): (data: string) => InputListenerResult {
  return (data: string) => {
    const widget = getWidget();

    // Only fire on key press (not release).
    if (isKeyRelease(data)) return undefined;

    // Viewer overlay open — don't consume, don't deactivate.
    if (widget?.isViewerOpen()) {
      return undefined;
    }

    // Editor lost focus (dialog, menu, etc.) — deactivate.
    if (widget && !widget.isEditorFocused()) {
      if (widget.isNavActive()) widget.navDeactivate();
      return undefined;
    }

    if (widget) {
      if (!widget.isNavActive()) {
        // ↓ + empty editor + visible agents exist → activate
        const editorEmpty = (ctx.ui as any).getEditorText?.() === "";
        if (matchesKey(data, "down") && widget.hasVisibleAgents() && editorEmpty) {
          widget.navActivate();
          return { consume: true };
        }
      } else {
        if (matchesKey(data, "down")) {
          widget.navDown();
          return { consume: true };
        }
        if (matchesKey(data, "up")) {
          widget.navUp();
          return { consume: true };
        }
        if (matchesKey(data, "escape")) {
          widget.navDeactivate();
          return { consume: true };
        }
        if (matchesKey(data, "enter")) {
          const record = widget.navSelect();
          openViewer(ctx, record).catch((err) => {
            ctx.ui.notify(`Failed to open details: ${String(err)}`, "error");
          });
          return { consume: true };
        }
        // Any other key → deactivate, pass through.
        widget.navDeactivate();
      }
    }

    // pi's tool-expansion key (app.tools.expand, ctrl+o by default, user-remappable)
    // toggles tool expansion — sync compact mode with the new state.
    // Not consumed: pi's built-in handler owns the actual toggle.
    if (getKeybindings().matches(data, "app.tools.expand")) {
      // Read state after a tick so the built-in handler applies the toggle first.
      setTimeout(() => {
        const ui = ctx.ui as unknown as { getToolsExpanded?: () => boolean };
        const expanded = ui.getToolsExpanded?.();
        if (expanded !== undefined) {
          getStore().notifyToolsExpanded(expanded);
        }
      }, 0);
    }

    return undefined; // Don't consume the input
  };
}

export function setupEventListeners(pi: ExtensionAPI): void {
  // Reads the live manager scoped to the current session, so a hold registered at session_start
  // sees agents spawned later and never reports another session's activity.
  const sessionLiveness = createSessionLiveness((sessionId) => {
    if (getSessionCtx().sessionManager.getSessionId() !== sessionId) return false;
    // An interrupted agent does nothing until the user resumes it, and it survives the session's unload.
    const isWorking = (record: AgentRecord) => isLiveRecord(record) && record.lifecycle.status !== "interrupted";
    return getManager()?.listAgents().some(isWorking) ?? false;
  });

  pi.on("tool_call", toolCallListener);
  pi.on("agent_settled", (event) => getCoordinator()?.onParentSettled(event.aborted));

  pi.on("turn_start", async (_event, ctx) => {
    // Set UI context on first turn
    if (!getWidget()) {
      ensureManagerAndWidget();
    }
    getWidget()?.setUICtx(ctx.ui as unknown as UICtx);
  });

  let unregisterTerminalInput: (() => void) | undefined;
  let continueRestored: ContinueRestored | undefined;

  pi.on("session_start", async (event, ctx) => {
    setSessionCtx(ctx);
    sessionLiveness.register(ctx);
    const keptLayer = takeSessionLayer(ctx.sessionManager.getSessionId());
    await loadConfigAndRegisterAgents(ctx, event.reason === "reload" ? keptLayer : undefined);
    // Re-register with updated agent type list (now includes user/project agents)
    registerAgentTool(pi);
    await scanAndRegisterWorkflows(pi, ctx);
    // ctrl+o syncs compact mode with tool expansion (push-based, no polling)
    if (ctx.hasUI && !unregisterTerminalInput) {
      unregisterTerminalInput = ctx.ui.onTerminalInput(createNavInputHandler(ctx));
    }
    // Sync compact mode with initial tool expansion state
    getStore().notifyToolsExpanded(false);
    continueRestored = restoreAgents(ctx, getManager()!, getCoordinator()!, event.reason === "reload");
    if (getManager()!.listAgents().length > 0) {
      getWidget()?.setUICtx(ctx.ui as unknown as UICtx);
      getWidget()?.ensureTimer();
      getWidget()?.update();
    }
  });

  // Emitted once the session_start handlers of all extensions ran, so models they register are there.
  pi.on("resources_discover", () => {
    const run = continueRestored;
    continueRestored = undefined;
    run?.();
  });

  // Same as /agents → "Clear done", on every successful compaction of this (main) session,
  // manual or automatic. Child sessions never reach here: their extension load returns early
  // in index.ts and registers no listeners, so a subagent's own compaction can't trigger it.
  // A record whose report has not been delivered yet stays: the main agent may answer that report
  // by resuming the agent (MessageAgent) to request changes, which needs the record. The next
  // compaction or Clear done removes it.
  pi.on("session_compact", () => {
    const currentManager = getManager();
    if (!currentManager) return;
    const coordinator = getCoordinator();
    for (const record of currentManager.listAgents()) {
      if (record.lifecycle.status === "completed" && !coordinator?.hasPendingNudge(record.id)) {
        currentManager.clear(record.id);
      }
    }
  });

  pi.on("session_shutdown", async (event, ctx) => {
    continueRestored = undefined;
    sessionLiveness.release(ctx);
    const currentManager = getManager();
    if (currentManager) {
      const saved = currentManager.savesAgents();
      // A saved agent that is parked loses nothing here.
      const active = currentManager.listAgents().filter(saved ? isActiveRecord : isLiveRecord);
      if (active.length > 0 && ctx.hasUI) {
        // Pi's teardown aborts the active turn and awaits it before emitting this event, and that
        // abort is what stops a bound Workflow run. A run still running here is one whose stop was
        // never acknowledged, or one whose call already handed the wait back, so this notice claims
        // only that watching ended.
        const interrupted = active.filter((r) => !r.workflow).length;
        const detached = active.length - interrupted;
        const claims: string[] = [];
        if (interrupted > 0 && !saved) claims.push(`${interrupted} agent(s) killed: this session is not saved`);
        else if (interrupted > 0 && event.reason === "reload")
          claims.push(`${interrupted} agent(s) interrupted by the reload; they resume after it`);
        else if (interrupted > 0)
          claims.push(`${interrupted} agent(s) interrupted; you can resume them when you reopen this session`);
        if (detached > 0)
          claims.push(`${detached} workflow run(s) are no longer watched; their remote outcomes are unknown`);
        ctx.ui.notify(claims.join(". "), "warning");
      }
    }
    if (event.reason === "reload") {
      keepSessionLayer(ctx.sessionManager.getSessionId(), getStore().sessionLayer);
    }
    // Dispose coordinator, store, widget, then manager
    cleanupInvalidations();
    getCoordinator()?.dispose();
    setCoordinator(null);
    getStore().dispose();
    getWidget()?.dispose();
    setWidget(null);
    const mgr = getManager();
    if (mgr) {
      await mgr.dispose();
      setManager(null);
    }
  });
}
