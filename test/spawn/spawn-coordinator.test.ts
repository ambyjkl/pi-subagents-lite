/**
 * spawn-coordinator.test.ts — Tests for SpawnCoordinator.
 */

import { describe, it, expect, vi, beforeEach } from "vite-plus/test";
import type { AgentSessionEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentRecord, AgentStatus } from "../../src/types.js";
import type { AgentManager, SpawnOptions } from "../../src/agents/agent-manager.js";
import { asAgentSession, asExtensionAPI, asExtensionContext } from "../pi-boundaries.js";

// --- Mock modules ---

vi.mock("../../src/agents/agent-types.js", () => ({
  resolveType: vi.fn((name: string) => ({ kind: "resolved", key: name })),
  getAgentConfig: vi.fn(() => undefined),
  discoverNewAgents: vi.fn(async () => 0),
}));

vi.mock("../../src/spawn/worktree-validator.js", () => ({
  validateWorktreePath: vi.fn(async () => ({ ok: true, resolvedPath: "/wt", label: "wt" })),
}));

vi.mock("../../src/utils.js", () => ({
  parseModelKey: vi.fn(() => null),
  findModelInRegistry: vi.fn(() => undefined),
  parseThinkingChoice: vi.fn(() => undefined),
}));

// Hoist mock pi so shell mock can return it
const { mockPi, mockGetPiInstance, mockGetSessionCtx } = vi.hoisted(() => ({
  mockPi: {
    sendMessage: vi.fn(),
    sendUserMessage: vi.fn(),
    exec: vi.fn(),
    registerTool: vi.fn(),
    registerCommand: vi.fn(),
    on: vi.fn(),
  },
  mockGetPiInstance: vi.fn<() => ExtensionAPI | null>(() => null),
  mockGetSessionCtx: vi.fn<() => Pick<ExtensionContext, "isIdle">>(() => ({ isIdle: () => true })),
}));
// ExtensionAPI-typed view of the mock for the call boundary; mockPi stays a
// raw Mock so tests can reach .mock calls and implementations.
const mockPiApi = asExtensionAPI(mockPi);

vi.mock("../../src/shell.js", () => ({
  getPiInstance: () => mockGetPiInstance(),
  getSessionCtx: () => mockGetSessionCtx(),
  getWidget: () => null,
}));

import { SpawnCoordinator } from "../../src/spawn/spawn-coordinator.js";

function makeMockManager(opts: { pendingGate?: boolean } = {}): AgentManager & MockManager {
  const records = new Map<string, AgentRecord>();
  // Capture forwarded spawn arguments (named fields, not positional indices) so
  // tests assert the coordinator's output to the manager without call indexing.
  const spawnCalls: SpawnCall[] = [];
  // Completion-gate resolvers for records whose gate the test holds open.
  const gateResolvers = new Map<string, (value: string) => void>();
  return asAgentManager({
    spawn: vi.fn((pi: ExtensionAPI, ctx: ExtensionContext, type: string, prompt: string, options: SpawnOptions) => {
      const id = `agent-${records.size}`;
      spawnCalls.push({ id, pi, ctx, type, prompt, options });
      const promise = opts.pendingGate
        ? new Promise<string>((resolve) => gateResolvers.set(id, resolve))
        : Promise.resolve("done");
      const record: AgentRecord = {
        id,
        display: { type, description: options.description },
        lifecycle: { status: "running", startedAt: Date.now(), started: true },
        execution: { promise, settled: false, settlementCount: 0 },
        stats: {
          lifetimeUsage: { input: 0, output: 0, cacheWrite: 0, cost: 0 },
          toolUses: 0,
          turnCount: 1,
          maxTurns: options.maxTurns,
          compactionCount: 0,
        },
        result: "done",
      };
      records.set(id, record);
      return id;
    }),
    getRecord: vi.fn((id: string) => records.get(id)),
    remove: vi.fn((id: string) => {
      records.delete(id);
    }),
    detachParentInterrupt: vi.fn(),
    persist: vi.fn(),
    getSpawnCalls: () => spawnCalls,
    getGateResolver: (id: string) => gateResolvers.get(id),
    dispose: async () => {
      records.clear();
    },
  });
}

/** A forwarded spawn call captured by the mock manager. */
interface SpawnCall {
  id: string;
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  type: string;
  prompt: string;
  options: SpawnOptions;
}

/**
 * The AgentManager surface the coordinator drives (spawn/getRecord) plus the
 * call captures tests assert on. Required members that also exist on the real
 * AgentManager (spawn/getRecord/dispose) keep real param types; the captures
 * are test-only. asAgentManager intersects the mock with the real class so
 * the coordinator boundary accepts it with a single cast.
 */
interface MockManager {
  spawn: (pi: ExtensionAPI, ctx: ExtensionContext, type: string, prompt: string, options: SpawnOptions) => string;
  getRecord: (id: string) => AgentRecord | undefined;
  /** Drop a record the way Clear does: the batch must still deliver what it promised. */
  remove: (id: string) => void;
  detachParentInterrupt: (id: string) => void;
  persist: (record: AgentRecord) => void;
  getSpawnCalls: () => SpawnCall[];
  getGateResolver: (id: string) => ((value: string) => void) | undefined;
  dispose: () => Promise<void>;
}

/** Assert the mock manager against the real AgentManager at a call boundary. */
function asAgentManager<S extends object>(mock: S): AgentManager & S {
  return mock as AgentManager & S;
}

function makeMockCtx() {
  return asExtensionContext({ cwd: "/test", model: undefined, modelRegistry: {} });
}

/** A Workflow run's record, as `createWorkflowRecord` + `settleWorkflowRun` leave one. */
function workflowRecord(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: "01234567-89abc-01",
    workflow: { name: "audit", prompt: "audit the diff", remoteId: "wf-remote-1" },
    result: "The declared output",
    lifecycle: { status: "completed", startedAt: 1, completedAt: 2, started: true },
    display: { type: "audit", description: "http://127.0.0.1:4100" },
    execution: { settled: true, settlementCount: 1 },
    stats: { lifetimeUsage: { input: 0, output: 0, cacheWrite: 0, cost: 0 }, toolUses: 0, compactionCount: 0 },
    ...overrides,
  };
}

function childSession(activeTools: string[]) {
  let onAgentEvent: ((event: AgentSessionEvent) => void) | undefined;
  const session = asAgentSession({
    getActiveToolNames: () => activeTools,
    subscribe: (handler: (event: AgentSessionEvent) => void) => {
      onAgentEvent = handler;
      return () => {
        onAgentEvent = undefined;
      };
    },
  });
  return {
    session,
    startAgent: () => onAgentEvent?.({ type: "agent_start" }),
  };
}

// --- Tests ---

describe("SpawnCoordinator", () => {
  let manager: ReturnType<typeof makeMockManager>;
  let ctx: ExtensionContext;

  beforeEach(() => {
    vi.useFakeTimers();
    manager = makeMockManager();
    ctx = makeMockCtx();
    mockPi.sendMessage.mockReset();
    mockPi.on.mockReset().mockReturnValue(() => {});
    mockGetPiInstance.mockReturnValue(mockPiApi);
    mockGetSessionCtx.mockReturnValue({ isIdle: () => true });
  });

  it("spawns a background agent and returns result", async () => {
    const coordinator = new SpawnCoordinator(manager);
    const result = await coordinator.spawn(mockPiApi, ctx, {
      type: "builder",
      prompt: "do something",
      description: "Test spawn",
      graceTurns: 6,
      runInBackground: true,
    });

    expect(result.agentId).toBeTruthy();
    expect(result.isBackground).toBe(true);
    // Args forwarded to the spawn manager are the coordinator's observable output.
    expect(manager.spawn).toHaveBeenCalledTimes(1);
    const spawn = manager.getSpawnCalls()[0];
    expect(spawn.type).toBe("builder");
    expect(spawn.prompt).toBe("do something");
    expect(spawn.options.isBackground).toBe(true);
  });

  it("spawns a foreground agent and awaits its promise", async () => {
    const coordinator = new SpawnCoordinator(manager);
    const result = await coordinator.spawn(mockPiApi, ctx, {
      type: "builder",
      prompt: "do something",
      description: "Test foreground",
      graceTurns: 6,
      runInBackground: false,
    });

    expect(result.agentId).toBeTruthy();
    expect(result.record).toBeTruthy();
    expect(result.isBackground).toBe(false);
    expect(manager.getSpawnCalls()[0].options.isBackground).toBe(false);
  });

  it.each([
    { initiallyActive: true, finallyActive: false, background: false },
    { initiallyActive: false, finallyActive: true, background: true },
  ])(
    "uses the child tool loadout finalized before its first request",
    async ({ initiallyActive, finallyActive, background }) => {
      manager = makeMockManager({ pendingGate: true });
      const coordinator = new SpawnCoordinator(manager);
      const spawnPromise = coordinator.spawn(mockPiApi, ctx, {
        type: "builder",
        prompt: "ask parent if blocked",
        description: "Can message parent",
        graceTurns: 6,
        runInBackground: false,
      });
      const spawn = manager.getSpawnCalls()[0];
      const activeTools = ["read", ...(initiallyActive ? ["MessageAgent"] : [])];
      const child = childSession(activeTools);
      spawn.options.onSessionCreated?.(child.session);

      activeTools.splice(0, activeTools.length, "read", ...(finallyActive ? ["MessageAgent"] : []));
      child.startAgent();
      queueMicrotask(() => manager.getGateResolver(spawn.id)?.("finished"));

      expect((await spawnPromise).isBackground).toBe(background);
    },
  );

  it("returns a child as background when it requests promotion", async () => {
    manager = makeMockManager({ pendingGate: true });
    const coordinator = new SpawnCoordinator(manager);
    const spawnPromise = coordinator.spawn(mockPiApi, ctx, {
      type: "builder",
      prompt: "ask parent if blocked",
      description: "Can message parent later",
      graceTurns: 6,
      runInBackground: false,
    });
    const spawn = manager.getSpawnCalls()[0];
    spawn.options.onSessionCreated?.(childSession(["read"]).session);
    spawn.options.onBackgroundPromotion?.();
    queueMicrotask(() => manager.getGateResolver(spawn.id)?.("finished"));

    expect((await spawnPromise).isBackground).toBe(true);
  });

  it("creates a live view on spawn", async () => {
    const coordinator = new SpawnCoordinator(manager);
    const result = await coordinator.spawn(mockPiApi, ctx, {
      type: "builder",
      prompt: "do something",
      description: "Test",
      graceTurns: 6,
      runInBackground: true,
    });

    const view = coordinator.liveView(result.agentId);
    expect(view).toBeDefined();
    expect(view!.activeTools).toBeInstanceOf(Map);
  });

  it("registers only a background agent in backgroundAgentIds", async () => {
    const coordinator = new SpawnCoordinator(manager);
    const spawn = (runInBackground: boolean) =>
      coordinator.spawn(mockPiApi, ctx, {
        type: "builder",
        prompt: "do something",
        description: "Test",
        graceTurns: 6,
        runInBackground,
      });

    expect(coordinator.isBackground((await spawn(true)).agentId)).toBe(true);
    expect(coordinator.isBackground((await spawn(false)).agentId)).toBe(false);
  });

  describe("nudge scheduling", () => {
    it("emits individual nudge after delay window", async () => {
      const coordinator = new SpawnCoordinator(manager);

      const result = await coordinator.spawn(mockPiApi, ctx, {
        type: "builder",
        prompt: "do something",
        description: "Test",
        graceTurns: 6,
        runInBackground: true,
      });

      coordinator.onAgentComplete(result.record);

      expect(mockPi.sendMessage).not.toHaveBeenCalled();

      // Advance past the 200ms batch window
      vi.advanceTimersByTime(200);

      expect(mockPi.sendMessage).toHaveBeenCalledTimes(1);
    });

    it("reports a nudge as pending from scheduling until it is sent", async () => {
      const coordinator = new SpawnCoordinator(manager);
      const result = await coordinator.spawn(mockPiApi, ctx, {
        type: "builder",
        prompt: "do something",
        description: "Test",
        graceTurns: 6,
        runInBackground: true,
      });

      expect(coordinator.hasPendingNudge(result.agentId)).toBe(false);
      coordinator.onAgentComplete(result.record);
      expect(coordinator.hasPendingNudge(result.agentId)).toBe(true);
      vi.advanceTimersByTime(200);
      expect(coordinator.hasPendingNudge(result.agentId)).toBe(false);
    });

    it("batches multiple nudges within the delay window", async () => {
      const coordinator = new SpawnCoordinator(manager);

      const r1 = await coordinator.spawn(mockPiApi, ctx, {
        type: "builder",
        prompt: "task 1",
        description: "Test 1",
        graceTurns: 6,
        runInBackground: true,
      });
      const r2 = await coordinator.spawn(mockPiApi, ctx, {
        type: "builder",
        prompt: "task 2",
        description: "Test 2",
        graceTurns: 6,
        runInBackground: true,
      });

      coordinator.onAgentComplete(r1.record);
      coordinator.onAgentComplete(r2.record);

      // Advance past the batch window
      vi.advanceTimersByTime(200);

      expect(mockPi.sendMessage).toHaveBeenCalledTimes(2);
    });

    it("starts new batch window for nudges arriving after the previous window", async () => {
      const coordinator = new SpawnCoordinator(manager);

      const r1 = await coordinator.spawn(mockPiApi, ctx, {
        type: "builder",
        prompt: "task 1",
        description: "Test 1",
        graceTurns: 6,
        runInBackground: true,
      });
      const r2 = await coordinator.spawn(mockPiApi, ctx, {
        type: "builder",
        prompt: "task 2",
        description: "Test 2",
        graceTurns: 6,
        runInBackground: true,
      });

      coordinator.onAgentComplete(r1.record);

      vi.advanceTimersByTime(200);
      expect(mockPi.sendMessage).toHaveBeenCalledTimes(1);

      coordinator.onAgentComplete(r2.record);

      expect(mockPi.sendMessage).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(200);
      expect(mockPi.sendMessage).toHaveBeenCalledTimes(2);
    });
  });

  describe("nudge content", () => {
    it("includes the recorded error message when the background agent failed", async () => {
      const coordinator = new SpawnCoordinator(manager);

      const result = await coordinator.spawn(mockPiApi, ctx, {
        type: "builder",
        prompt: "task",
        description: "Test",
        graceTurns: 6,
        runInBackground: true,
      });
      result.record.lifecycle.status = "error";
      result.record.error = "model failed to load";

      coordinator.onAgentComplete(result.record);
      vi.advanceTimersByTime(200);

      expect(mockPi.sendMessage).toHaveBeenCalledTimes(1);
      const content = mockPi.sendMessage.mock.calls[0][0].content as string;
      expect(content).toContain("done");
      expect(content).toContain("Error: model failed to load");
    });

    it("delivers a completed settlement with its result and a not-user notice", async () => {
      const coordinator = new SpawnCoordinator(manager);

      const result = await coordinator.spawn(mockPiApi, ctx, {
        type: "builder",
        prompt: "task",
        description: "Test",
        graceTurns: 6,
        runInBackground: true,
      });
      result.record.lifecycle.status = "completed";

      coordinator.onAgentComplete(result.record);
      vi.advanceTimersByTime(200);

      expect(mockPi.sendMessage).toHaveBeenCalledTimes(1);
      const content = mockPi.sendMessage.mock.calls[0][0].content as string;
      expect(content).toContain("done");
      expect(content).toMatch(/user did not write it/i);
      expect(content).toMatch(/\n\n\[End of automated message\.\]$/);
    });

    it("includes the stop note with the partial result", async () => {
      const coordinator = new SpawnCoordinator(manager);

      const result = await coordinator.spawn(mockPiApi, ctx, {
        type: "builder",
        prompt: "task",
        description: "Test",
        graceTurns: 6,
        runInBackground: true,
      });
      result.record.lifecycle.status = "stopped";
      result.record.lifecycle.stoppedBy = "user";

      coordinator.onAgentComplete(result.record);
      vi.advanceTimersByTime(200);

      expect(mockPi.sendMessage).toHaveBeenCalledTimes(1);
      const content = mockPi.sendMessage.mock.calls[0][0].content as string;
      expect(content).toContain("done");
      expect(content).toContain("STOPPED BY THE USER before completion");
    });
  });

  describe("nudge delivery options", () => {
    function finishParentTurn(): void {
      expect(mockPi.sendMessage).not.toHaveBeenCalled();
      const [event, finish] = mockPi.on.mock.lastCall ?? [];
      expect(event).toBe("turn_end");
      expect(finish({ outcome: "completed" })).toEqual({ continue: true });
    }

    async function nudgeOptions(parentIdle: boolean) {
      mockGetSessionCtx.mockReturnValue({ isIdle: () => parentIdle });
      const coordinator = new SpawnCoordinator(manager);
      const result = await coordinator.spawn(mockPiApi, ctx, {
        type: "builder",
        prompt: "task",
        description: "Test",
        graceTurns: 6,
        runInBackground: true,
      });

      coordinator.onAgentComplete(result.record);
      vi.advanceTimersByTime(200);
      if (!parentIdle) finishParentTurn();

      expect(mockPi.sendMessage).toHaveBeenCalledTimes(1);
      return mockPi.sendMessage.mock.calls[0][1] as Parameters<ExtensionAPI["sendMessage"]>[1];
    }

    it("commits the result and requests continuation at a busy parent's turn boundary", async () => {
      expect(await nudgeOptions(false)).toEqual({ triggerTurn: false });
    });

    it("hands an idle parent a delivery that starts a turn", async () => {
      expect(await nudgeOptions(true)).toEqual({ triggerTurn: true });
    });
    it("uses the same committing delivery and continuation for Workflow", async () => {
      expect(await nudgeWorkflowOptions(false)).toEqual({ triggerTurn: false });
    });

    it("hands an idle parent's Workflow message a delivery that starts a turn", async () => {
      expect(await nudgeWorkflowOptions(true)).toEqual({ triggerTurn: true });
    });

    it("starts a turn when compaction finishes without emitting a turn boundary", () => {
      let parentIdle = false;
      mockGetSessionCtx.mockReturnValue({ isIdle: () => parentIdle });
      const coordinator = new SpawnCoordinator(manager);
      const record = workflowRecord();
      coordinator.enrollForNudge(record.id);
      coordinator.onAgentComplete(record);
      vi.advanceTimersByTime(200);
      expect(mockPi.sendMessage).not.toHaveBeenCalled();

      parentIdle = true;
      vi.advanceTimersByTime(200);

      expect(mockPi.sendMessage).toHaveBeenCalledExactlyOnceWith(expect.anything(), { triggerTurn: true });
    });

    /** The same pin driven by an enrolled Workflow run: one message type, one handoff. */
    async function nudgeWorkflowOptions(parentIdle: boolean) {
      mockGetSessionCtx.mockReturnValue({ isIdle: () => parentIdle });
      const coordinator = new SpawnCoordinator(manager);
      const record = workflowRecord();
      coordinator.enrollForNudge(record.id);

      coordinator.onAgentComplete(record);
      vi.advanceTimersByTime(200);
      if (!parentIdle) finishParentTurn();

      expect(mockPi.sendMessage).toHaveBeenCalledTimes(1);
      return mockPi.sendMessage.mock.calls[0][1] as Parameters<ExtensionAPI["sendMessage"]>[1];
    }
  });

  describe("the batch owns the message it delivers", () => {
    it("delivers the run's published settlement text under a Workflow label", () => {
      const coordinator = new SpawnCoordinator(manager);
      const record = workflowRecord();
      coordinator.enrollForNudge(record.id);

      coordinator.onAgentComplete(record);
      vi.advanceTimersByTime(200);

      expect(mockPi.sendMessage).toHaveBeenCalledTimes(1);
      const message = mockPi.sendMessage.mock.calls[0][0];
      expect(message).toMatchObject({
        customType: "subagent-result",
        display: true,
        details: expect.objectContaining({ kind: "workflow", status: "completed" }),
      });
      expect(message.content).toContain('Workflow "audit"');
      expect(message.content).toContain("The declared output");
    });

    it("claims no usage for a remote run that keeps no usage accounting", () => {
      const coordinator = new SpawnCoordinator(manager);
      const record = workflowRecord();
      coordinator.enrollForNudge(record.id);

      coordinator.onAgentComplete(record);
      vi.advanceTimersByTime(200);

      const details = mockPi.sendMessage.mock.calls[0][0].details as Record<string, unknown>;
      for (const stat of ["input", "output", "cost", "toolUses", "turnCount", "durationMs"]) {
        expect(details, `a workflow card may not claim ${stat}`).not.toHaveProperty(stat);
      }
    });

    it("delivers a Subagent settlement its record no longer holds", async () => {
      const coordinator = new SpawnCoordinator(manager);
      const result = await coordinator.spawn(mockPiApi, ctx, {
        type: "builder",
        prompt: "task",
        description: "Test",
        graceTurns: 6,
        runInBackground: true,
      });

      result.record.lifecycle.status = "completed";
      coordinator.onAgentComplete(result.record);
      manager.remove(result.agentId);
      vi.advanceTimersByTime(200);

      expect(mockPi.sendMessage).toHaveBeenCalledTimes(1);
      expect(mockPi.sendMessage.mock.calls[0][0].content).toContain("done");
    });

    it("delivers a Workflow settlement its record no longer holds", () => {
      const coordinator = new SpawnCoordinator(manager);
      const record = workflowRecord();
      coordinator.enrollForNudge(record.id);

      coordinator.onAgentComplete(record);
      manager.remove(record.id);
      vi.advanceTimersByTime(200);

      expect(mockPi.sendMessage).toHaveBeenCalledTimes(1);
      expect(mockPi.sendMessage.mock.calls[0][0].content).toContain("The declared output");
    });

    it("keeps the latest settlement when one record settles twice inside a window", async () => {
      const coordinator = new SpawnCoordinator(manager);
      const result = await coordinator.spawn(mockPiApi, ctx, {
        type: "builder",
        prompt: "task",
        description: "Test",
        graceTurns: 6,
        runInBackground: true,
      });
      coordinator.onAgentComplete(result.record);

      result.record.execution.settlementCount = 2;
      result.record.lifecycle.status = "stopped";
      result.record.result = "the continued answer";
      coordinator.onAgentComplete(result.record);
      vi.advanceTimersByTime(200);

      expect(mockPi.sendMessage).toHaveBeenCalledTimes(1);
      const content = mockPi.sendMessage.mock.calls[0][0].content as string;
      expect(content).toContain("the continued answer");
      expect(content).toContain("STOPPED BY YOU before completion");
    });

    it("enrols a run for its notification and nothing else", () => {
      const coordinator = new SpawnCoordinator(manager);
      const record = workflowRecord();

      coordinator.enrollForNudge(record.id);

      expect(record.display.invocation, "a handed-back run never gains a launch posture").toBeUndefined();
      expect(manager.detachParentInterrupt, "enrolment leaves the run bound to its parent").not.toHaveBeenCalled();
    });

    it("labels the notify fallback by the kind it carries", () => {
      const notify = vi.fn();
      const coordinator = new SpawnCoordinator(manager);
      const record = workflowRecord({
        execution: { ...workflowRecord().execution, spawnCtx: asExtensionContext({ ui: { notify } }) },
      });
      coordinator.enrollForNudge(record.id);
      mockPi.sendMessage.mockImplementation(() => {
        throw new Error("stale context");
      });

      coordinator.onAgentComplete(record);
      vi.advanceTimersByTime(200);

      expect(notify).toHaveBeenCalledWith('[Workflow "audit" completed] Result available', "info");
    });
  });

  describe("onAgentComplete", () => {
    it("keeps the live view after completion (a continuation re-feeds it)", async () => {
      const coordinator = new SpawnCoordinator(manager);
      const result = await coordinator.spawn(mockPiApi, ctx, {
        type: "builder",
        prompt: "task",
        description: "Test",
        graceTurns: 6,
        runInBackground: true,
      });
      expect(coordinator.liveView(result.agentId)).toBeDefined();

      coordinator.onAgentComplete(result.record);

      expect(coordinator.liveView(result.agentId)).toBeDefined();
    });

    it("schedules nudge for background agents", async () => {
      const coordinator = new SpawnCoordinator(manager);

      const result = await coordinator.spawn(mockPiApi, ctx, {
        type: "builder",
        prompt: "task",
        description: "Test",
        graceTurns: 6,
        runInBackground: true,
      });

      coordinator.onAgentComplete(result.record);

      vi.advanceTimersByTime(200);
      expect(mockPi.sendMessage).toHaveBeenCalledTimes(1);

      expect(coordinator.isBackground(result.agentId)).toBe(false);
    });

    it("re-feeds the live view with activity after completion", async () => {
      const coordinator = new SpawnCoordinator(manager);
      const result = await coordinator.spawn(mockPiApi, ctx, {
        type: "builder",
        prompt: "task",
        description: "Test",
        graceTurns: 6,
        runInBackground: true,
      });
      const spawn = manager.getSpawnCalls()[0];

      coordinator.onAgentComplete(result.record);

      // Continuation activity flows through the same spawn-time callbacks
      // into the retained live view.
      spawn.options.onToolActivity!({ type: "start", toolName: "bash", toolCallId: "c1" });
      spawn.options.onTextDelta!("hel", "hello world");

      const view = coordinator.liveView(result.agentId)!;
      expect(view.activeTools.size).toBe(1);
      expect(view.responseText).toBe("hello world");
    });

    it("does not schedule nudge for foreground agents", async () => {
      const coordinator = new SpawnCoordinator(manager);
      const result = await coordinator.spawn(mockPiApi, ctx, {
        type: "builder",
        prompt: "task",
        description: "Test",
        graceTurns: 6,
        runInBackground: false,
      });

      // The record exists, so only the backgroundAgentIds guard can
      // prevent the nudge from being scheduled and emitted.
      coordinator.onAgentComplete(result.record);

      vi.advanceTimersByTime(200);
      expect(mockPi.sendMessage).not.toHaveBeenCalled();
    });

    it("nudges on every continuation settlement of a background agent", async () => {
      const coordinator = new SpawnCoordinator(manager);
      const result = await coordinator.spawn(mockPiApi, ctx, {
        type: "builder",
        prompt: "task",
        description: "Test",
        graceTurns: 6,
        runInBackground: true,
      });

      // First settlement consumes the one-shot set entry and nudges once.
      result.record.execution.settlementCount = 1;
      coordinator.onAgentComplete(result.record);
      vi.advanceTimersByTime(200);
      expect(mockPi.sendMessage).toHaveBeenCalledTimes(1);

      // Each continuation settlement nudges again.
      result.record.execution.settlementCount = 2;
      coordinator.onAgentComplete(result.record);
      vi.advanceTimersByTime(200);
      expect(mockPi.sendMessage).toHaveBeenCalledTimes(2);

      result.record.execution.settlementCount = 3;
      coordinator.onAgentComplete(result.record);
      vi.advanceTimersByTime(200);
      expect(mockPi.sendMessage).toHaveBeenCalledTimes(3);
    });

    it("schedules a nudge for a continued foreground agent", async () => {
      const coordinator = new SpawnCoordinator(manager);
      const result = await coordinator.spawn(mockPiApi, ctx, {
        type: "builder",
        prompt: "task",
        description: "Test",
        graceTurns: 6,
        runInBackground: false,
      });

      result.record.execution.settlementCount = 2;
      coordinator.onAgentComplete(result.record);

      vi.advanceTimersByTime(200);
      expect(mockPi.sendMessage).toHaveBeenCalledTimes(1);
    });

    it("delivers no nudge for a never-started foreground stop", async () => {
      const coordinator = new SpawnCoordinator(manager);
      const result = await coordinator.spawn(mockPiApi, ctx, {
        type: "builder",
        prompt: "task",
        description: "Test",
        graceTurns: 6,
        runInBackground: false,
      });

      // Never-started stops notify directly without incrementing the counter.
      result.record.execution.settlementCount = 0;
      coordinator.onAgentComplete(result.record);

      vi.advanceTimersByTime(200);
      expect(mockPi.sendMessage).not.toHaveBeenCalled();
    });

    it("keeps the never-started background stop nudge unchanged", async () => {
      const coordinator = new SpawnCoordinator(manager);
      const result = await coordinator.spawn(mockPiApi, ctx, {
        type: "builder",
        prompt: "task",
        description: "Test",
        graceTurns: 6,
        runInBackground: true,
      });

      // The one-shot set still gates the first settlement even when the
      // counter never incremented (queued stop / already-aborted spawn).
      result.record.execution.settlementCount = 0;
      coordinator.onAgentComplete(result.record);

      vi.advanceTimersByTime(200);
      expect(mockPi.sendMessage).toHaveBeenCalledTimes(1);
    });

    it("never emits more than one nudge for settlements within one batch window", async () => {
      const coordinator = new SpawnCoordinator(manager);
      const result = await coordinator.spawn(mockPiApi, ctx, {
        type: "builder",
        prompt: "task",
        description: "Test",
        graceTurns: 6,
        runInBackground: true,
      });

      // First and continuation settlements inside the same 200ms window
      // coalesce into a single batched nudge — never more than one.
      result.record.execution.settlementCount = 1;
      coordinator.onAgentComplete(result.record);
      result.record.execution.settlementCount = 2;
      coordinator.onAgentComplete(result.record);

      vi.advanceTimersByTime(200);
      expect(mockPi.sendMessage).toHaveBeenCalledTimes(1);
    });

    it("skips nudge emission when disposed", async () => {
      const coordinator = new SpawnCoordinator(manager);

      const result = await coordinator.spawn(mockPiApi, ctx, {
        type: "builder",
        prompt: "task",
        description: "Test",
        graceTurns: 6,
        runInBackground: true,
      });

      coordinator.onAgentComplete(result.record);

      // Dispose before timer fires — should prevent emission
      coordinator.dispose();

      vi.advanceTimersByTime(500);

      // No sendMessage because disposed
      expect(mockPi.sendMessage).not.toHaveBeenCalled();
    });
  });

  describe("ui.notify fallback for continuation nudges", () => {
    it("falls back to ui.notify for a continued foreground agent when sendMessage fails", async () => {
      const notify = vi.fn();
      const ctxWithUi = asExtensionContext({ ...makeMockCtx(), ui: { notify } });
      const coordinator = new SpawnCoordinator(manager);
      const result = await coordinator.spawn(mockPiApi, ctxWithUi, {
        type: "builder",
        prompt: "task",
        description: "Test",
        graceTurns: 6,
        runInBackground: false,
      });

      // sendMessage fails — the spawning ctx must still be reachable.
      mockPi.sendMessage.mockImplementation(() => {
        throw new Error("stale context");
      });

      result.record.execution.settlementCount = 2;
      coordinator.onAgentComplete(result.record);
      vi.advanceTimersByTime(200);

      expect(notify).toHaveBeenCalledTimes(1);
    });

    it("does not fall back to ui.notify for a foreground agent's initial completion", async () => {
      const notify = vi.fn();
      const ctxWithUi = asExtensionContext({ ...makeMockCtx(), ui: { notify } });
      const coordinator = new SpawnCoordinator(manager);
      const result = await coordinator.spawn(mockPiApi, ctxWithUi, {
        type: "builder",
        prompt: "task",
        description: "Test",
        graceTurns: 6,
        runInBackground: false,
      });

      mockPi.sendMessage.mockImplementation(() => {
        throw new Error("stale context");
      });

      // Initial completion delivers inline — no nudge, no fallback.
      result.record.execution.settlementCount = 1;
      coordinator.onAgentComplete(result.record);
      vi.advanceTimersByTime(200);

      expect(notify).not.toHaveBeenCalled();
    });

    it("keeps the spawning ctx across a background agent's first nudge for the continuation fallback", async () => {
      const notify = vi.fn();
      const ctxWithUi = asExtensionContext({ ...makeMockCtx(), ui: { notify } });
      const coordinator = new SpawnCoordinator(manager);
      const result = await coordinator.spawn(mockPiApi, ctxWithUi, {
        type: "builder",
        prompt: "task",
        description: "Test",
        graceTurns: 6,
        runInBackground: true,
      });

      // First settlement: sendMessage works, notify untouched.
      result.record.execution.settlementCount = 1;
      coordinator.onAgentComplete(result.record);
      vi.advanceTimersByTime(200);
      expect(mockPi.sendMessage).toHaveBeenCalledTimes(1);
      expect(notify).not.toHaveBeenCalled();

      // Continuation settlement: sendMessage fails, fallback still has the ctx.
      mockPi.sendMessage.mockImplementation(() => {
        throw new Error("stale context");
      });
      result.record.execution.settlementCount = 2;
      coordinator.onAgentComplete(result.record);
      vi.advanceTimersByTime(200);
      expect(notify).toHaveBeenCalledTimes(1);
    });
  });

  describe("dispose", () => {
    it("clears live views", async () => {
      const coordinator = new SpawnCoordinator(manager);
      const result = await coordinator.spawn(mockPiApi, ctx, {
        type: "builder",
        prompt: "task",
        description: "Test",
        graceTurns: 6,
        runInBackground: true,
      });
      expect(coordinator.liveView(result.agentId)).toBeDefined();

      // Teardown disposes both peers; the live view dies with its record.
      void manager.dispose().catch(() => {});
      coordinator.dispose();

      expect(coordinator.liveView(result.agentId)).toBeUndefined();
    });
  });

  describe("stale pi protection", () => {
    it("uses fresh shell pi when shell is updated between spawn and nudge", async () => {
      const coordinator = new SpawnCoordinator(manager);

      const result = await coordinator.spawn(mockPiApi, ctx, {
        type: "builder",
        prompt: "task",
        description: "Test",
        graceTurns: 6,
        runInBackground: true,
      });

      // Simulate shell being updated (e.g. after reload)
      const freshPi = asExtensionAPI({ ...mockPi, sendMessage: vi.fn() });
      mockGetPiInstance.mockReturnValue(freshPi);

      coordinator.onAgentComplete(result.record);
      vi.advanceTimersByTime(200);

      expect(freshPi.sendMessage).toHaveBeenCalledTimes(1);
      expect(mockPi.sendMessage).not.toHaveBeenCalled();
    });

    it("skips nudge silently when shell has no pi", async () => {
      const coordinator = new SpawnCoordinator(manager);
      const notify = vi.fn();
      const ctxWithUi = asExtensionContext({ ...makeMockCtx(), ui: { notify } });

      const result = await coordinator.spawn(mockPiApi, ctxWithUi, {
        type: "builder",
        prompt: "task",
        description: "Test",
        graceTurns: 6,
        runInBackground: true,
      });

      // Simulate shell having no pi at nudge time
      mockGetPiInstance.mockReturnValue(null);

      coordinator.onAgentComplete(result.record);
      vi.advanceTimersByTime(200);

      // The record exists, so without the !pi guard the nudge would reach
      // the sendMessage try/catch and fall back to ui.notify. Assert both
      // paths stay silent to pin the guard.
      expect(mockPi.sendMessage).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
    });
  });

  describe("nudge message status", () => {
    it("uses lifecycle status in the nudge message", async () => {
      const statuses: Array<{ status: AgentStatus; expected: string }> = [
        { status: "completed", expected: "completed" },
        { status: "error", expected: "error" },
        { status: "aborted", expected: "aborted" },
        { status: "stopped", expected: "stopped" },
        { status: "turn_limited", expected: "turn_limited" },
      ];

      for (const { status, expected } of statuses) {
        mockPi.sendMessage.mockClear();
        const coordinator = new SpawnCoordinator(manager);

        const result = await coordinator.spawn(mockPiApi, ctx, {
          type: "builder",
          prompt: "task",
          description: "Test",
          graceTurns: 6,
          runInBackground: true,
        });

        manager.getRecord(result.agentId)!.lifecycle.status = status;
        manager.getRecord(result.agentId)!.result = "Result text";

        coordinator.onAgentComplete(result.record);
        vi.advanceTimersByTime(200);

        expect(mockPi.sendMessage).toHaveBeenCalledTimes(1);
        // The nudge message header mirrors the lifecycle status — the message IS the outcome.
        const content = mockPi.sendMessage.mock.calls[0][0].content as string;
        expect(content).toContain(expected);
      }
    });
  });

  describe("completion gate — foreground wait", () => {
    it("blocks a foreground spawn until the completion gate opens", async () => {
      const manager = makeMockManager({ pendingGate: true });
      const coordinator = new SpawnCoordinator(manager);
      let settled = false;
      const spawnPromise = coordinator.spawn(mockPiApi, ctx, {
        type: "builder",
        prompt: "do something",
        description: "Test fg",
        graceTurns: 6,
        runInBackground: false,
      });
      void spawnPromise.then(() => {
        settled = true;
      });

      // Gate still closed — the foreground call must stay suspended.
      await Promise.resolve();
      expect(settled).toBe(false);

      const id = manager.getSpawnCalls()[0].id;
      manager.getGateResolver(id)!("done");
      const result = await spawnPromise;

      expect(result.agentId).toBe(id);
      expect(settled).toBe(true);
    });

    it("returns immediately for background spawns regardless of the gate", async () => {
      const manager = makeMockManager({ pendingGate: true });
      const coordinator = new SpawnCoordinator(manager);
      const result = await coordinator.spawn(mockPiApi, ctx, {
        type: "builder",
        prompt: "do something",
        description: "Test bg",
        graceTurns: 6,
        runInBackground: true,
      });

      expect(result.agentId).toBeTruthy();
    });

    it("carries the parent signal through to the manager spawn options", async () => {
      const controller = new AbortController();
      const coordinator = new SpawnCoordinator(manager);
      await coordinator.spawn(mockPiApi, ctx, {
        type: "builder",
        prompt: "do something",
        description: "Test fg",
        graceTurns: 6,
        runInBackground: false,
        signal: controller.signal,
      });

      expect(manager.getSpawnCalls()[0].options.signal).toBe(controller.signal);
    });
  });

  describe("nudge content — queued background stop", () => {
    it("delivers exactly one Stopped nudge carrying the never-started note", async () => {
      const coordinator = new SpawnCoordinator(manager);
      const result = await coordinator.spawn(mockPiApi, ctx, {
        type: "builder",
        prompt: "task",
        description: "Test",
        graceTurns: 6,
        runInBackground: true,
      });
      const record = manager.getRecord(result.agentId)!;
      record.lifecycle.status = "stopped";
      record.lifecycle.started = false;
      record.result = undefined;

      coordinator.onAgentComplete(result.record);
      vi.advanceTimersByTime(200);

      expect(mockPi.sendMessage).toHaveBeenCalledTimes(1);
      const content = mockPi.sendMessage.mock.calls[0][0].content as string;
      expect(content).toContain("stopped");
      expect(content).toContain("before the agent started");
      expect(content).not.toContain("output is partial");
    });
  });
});

describe("SpawnCoordinator — a subagent the user steers directly", () => {
  let manager: ReturnType<typeof makeMockManager>;
  let ctx: ExtensionContext;
  let coordinator: SpawnCoordinator;

  beforeEach(() => {
    vi.useFakeTimers();
    manager = makeMockManager();
    ctx = makeMockCtx();
    mockPi.sendMessage.mockReset();
    mockGetPiInstance.mockReturnValue(mockPiApi);
    mockGetSessionCtx.mockReturnValue({ isIdle: () => true });
    coordinator = new SpawnCoordinator(manager);
  });

  async function spawnBackground() {
    const result = await coordinator.spawn(mockPiApi, ctx, {
      type: "builder",
      prompt: "task",
      description: "Test",
      graceTurns: 6,
      runInBackground: true,
    });
    return result.record;
  }

  /** The agent settled and the parent was told. */
  function settleAndAnnounce(record: AgentRecord, count: number, result = "Which branch?") {
    record.lifecycle.status = "completed";
    record.result = result;
    record.execution.settlementCount = count;
    coordinator.onAgentComplete(record);
    vi.advanceTimersByTime(200);
  }

  /** What manager.continueSettledAgent leaves behind before it calls onResume. */
  function resume(record: AgentRecord, by: "user" | "agent") {
    record.lifecycle.status = "running";
    record.lifecycle.resumedBy = by;
    record.result = undefined;
    coordinator.onAgentResumed(record, by);
  }

  function sentMessages() {
    return mockPi.sendMessage.mock.calls.map(([message, options]) => ({ message, options }));
  }

  it("tells the parent a completed agent is running again, so it never acts on the stale report", async () => {
    const record = await spawnBackground();
    settleAndAnnounce(record, 1);
    expect(sentMessages()).toHaveLength(1);
    mockPi.sendMessage.mockClear();

    resume(record, "user");

    const [{ message }] = sentMessages();
    expect(message.customType).toBe("subagent-result");
    expect(message.content).toContain(
      `[Subagent "builder" ${record.id.slice(0, 8)} resumed by the user. The user did not write it.]`,
    );
    expect(message.content).toMatch(/do not act on it/i);
    expect(message.content).toMatch(/new completion notification/i);
    expect(message.content).toMatch(/\n\n\[End of automated message\.\]$/);
    expect(message.details).toMatchObject({ status: "running", resumedByUser: true, type: "builder" });
  });

  it("delivers the resume notice before the parent's next LLM call when the parent is busy", async () => {
    const record = await spawnBackground();
    settleAndAnnounce(record, 1);
    mockPi.sendMessage.mockClear();
    mockGetSessionCtx.mockReturnValue({ isIdle: () => false });

    resume(record, "user");

    expect(sentMessages()[0].options).toEqual({ deliverAs: "steer", triggerTurn: true });
  });

  it("records the resume without waking an idle parent", async () => {
    const record = await spawnBackground();
    settleAndAnnounce(record, 1);
    mockPi.sendMessage.mockClear();

    resume(record, "user");

    expect(sentMessages()[0].options).toEqual({ triggerTurn: false });
  });

  it("announces a foreground agent's inline result as told, so a later user resume is reported", async () => {
    const result = await coordinator.spawn(mockPiApi, ctx, {
      type: "builder",
      prompt: "task",
      description: "Test",
      graceTurns: 6,
      runInBackground: false,
    });
    result.record.lifecycle.status = "completed";
    mockPi.sendMessage.mockClear();

    resume(result.record, "user");

    expect(sentMessages()).toHaveLength(1);
    expect(sentMessages()[0].message.content).toContain("resumed by the user");
  });

  it("drops a completed nudge still waiting in its batch window instead of sending a stale or empty one", async () => {
    const record = await spawnBackground();
    record.lifecycle.status = "completed";
    record.result = "Which branch?";
    record.execution.settlementCount = 1;
    coordinator.onAgentComplete(record);

    resume(record, "user");
    vi.advanceTimersByTime(200);

    // Nothing was announced, so there is nothing to retract and nothing to send.
    expect(sentMessages()).toEqual([]);
  });

  it("announces the resumed run's completion exactly once, marked as resumed by the user", async () => {
    const record = await spawnBackground();
    settleAndAnnounce(record, 1);
    resume(record, "user");
    mockPi.sendMessage.mockClear();

    settleAndAnnounce(record, 2, "Merged main.");
    vi.advanceTimersByTime(1000);

    const sent = sentMessages();
    expect(sent).toHaveLength(1);
    expect(sent[0].message.content).toContain(
      `[Subagent "builder" ${record.id.slice(0, 8)} completed. The user did not write it.]`,
    );
    expect(sent[0].message.content).toMatch(/resumed by the user.*supersedes/is);
    expect(sent[0].message.content).toContain("Merged main.");
    expect(sent[0].message.details).toMatchObject({ status: "completed", resumedByUser: true });
  });

  it("reports every user resume, and announces each completion once", async () => {
    const record = await spawnBackground();
    settleAndAnnounce(record, 1);
    resume(record, "user");
    settleAndAnnounce(record, 2, "second");
    mockPi.sendMessage.mockClear();

    resume(record, "user");

    expect(sentMessages()).toHaveLength(1);
    settleAndAnnounce(record, 3, "third");
    expect(sentMessages()).toHaveLength(2);
  });

  it("says nothing about a resume the main agent made itself through MessageAgent", async () => {
    const record = await spawnBackground();
    settleAndAnnounce(record, 1);
    mockPi.sendMessage.mockClear();

    resume(record, "agent");
    settleAndAnnounce(record, 2, "done");

    const sent = sentMessages();
    expect(sent).toHaveLength(1); // only the completion
    expect(sent[0].message.content).not.toMatch(/resumed by the user/i);
    expect(sent[0].message.details).not.toHaveProperty("resumedByUser", true);
  });

  it("drops a completed nudge made stale by the main agent's own continuation", async () => {
    const record = await spawnBackground();
    record.lifecycle.status = "completed";
    record.execution.settlementCount = 1;
    coordinator.onAgentComplete(record);

    resume(record, "agent");
    vi.advanceTimersByTime(200);

    expect(sentMessages()).toEqual([]);
  });

  it("sends no resume notice for an agent whose first completion was never announced", async () => {
    const record = await spawnBackground();
    mockPi.sendMessage.mockClear();

    resume(record, "user");

    expect(sentMessages()).toEqual([]);
  });

  it("does not announce a user's steer of a running agent: its single completion is the only notice", async () => {
    const record = await spawnBackground();
    // The user steers mid-run: the manager does not touch the run and fires no callback.
    expect(sentMessages()).toEqual([]);

    settleAndAnnounce(record, 1, "final");

    expect(sentMessages()).toHaveLength(1);
    expect(sentMessages()[0].message.content).not.toMatch(/resumed/i);
  });

  it("sends no resume notice once disposed", async () => {
    const record = await spawnBackground();
    settleAndAnnounce(record, 1);
    mockPi.sendMessage.mockClear();
    coordinator.dispose();

    resume(record, "user");

    expect(sentMessages()).toEqual([]);
  });

  it("falls back to ui.notify when the resume notice cannot be sent", async () => {
    const notify = vi.fn();
    const record = await spawnBackground();
    record.execution.spawnCtx = asExtensionContext({ ui: { notify } });
    settleAndAnnounce(record, 1);
    mockPi.sendMessage.mockImplementation(() => {
      throw new Error("stale");
    });

    resume(record, "user");

    expect(notify).toHaveBeenCalledWith(expect.stringContaining("resumed by the user"), "info");
  });
});

describe("SpawnCoordinator — an agent awaiting the user's input (ADR-0015)", () => {
  let manager: ReturnType<typeof makeMockManager>;
  let ctx: ExtensionContext;
  let coordinator: SpawnCoordinator;

  beforeEach(() => {
    vi.useFakeTimers();
    manager = makeMockManager();
    ctx = makeMockCtx();
    mockPi.sendMessage.mockReset();
    mockGetPiInstance.mockReturnValue(mockPiApi);
    mockGetSessionCtx.mockReturnValue({ isIdle: () => true });
    coordinator = new SpawnCoordinator(manager);
  });

  async function spawn(runInBackground: boolean) {
    const result = await coordinator.spawn(mockPiApi, ctx, {
      type: "builder",
      prompt: "task",
      description: "Test",
      graceTurns: 6,
      runInBackground,
    });
    return result.record;
  }

  /** What the manager's settlement chain leaves behind and notifies for. */
  function settle(record: AgentRecord, status: AgentStatus, count: number, result = "Do you mean X or Y?") {
    record.lifecycle.status = status;
    record.result = result;
    record.execution.settlementCount = count;
    coordinator.onAgentComplete(record);
    vi.advanceTimersByTime(1000);
  }

  function resume(record: AgentRecord, by: "user" | "agent", fromAwaiting: boolean) {
    record.lifecycle.status = "running";
    record.lifecycle.resumedBy = by;
    record.lifecycle.resumedFromAwaiting = fromAwaiting;
    record.result = undefined;
    coordinator.onAgentResumed(record, by);
  }

  function sentMessages() {
    return mockPi.sendMessage.mock.calls.map(([message, options]) => ({ message, options }));
  }

  it("sends no completed nudge for a background agent that is awaiting input", async () => {
    const record = await spawn(true);

    settle(record, "awaiting_input", 1);

    const completed = sentMessages().filter(({ message }) => /completed\]/.test(message.content));
    expect(completed).toEqual([]);
    expect(sentMessages().filter(({ options }) => options?.triggerTurn)).toEqual([]);
  });

  it("records one quiet, non-triggering message that says the agent is not finished", async () => {
    const record = await spawn(true);

    settle(record, "awaiting_input", 1);

    const sent = sentMessages();
    expect(sent).toHaveLength(1);
    expect(sent[0].options).toEqual({ triggerTurn: false });
    expect(sent[0].message.customType).toBe("subagent-result");
    expect(sent[0].message.display).toBe(true);
    expect(sent[0].message.content).toContain(
      `[Subagent "builder" ${record.id.slice(0, 8)} awaiting input. The user did not write it.]`,
    );
    expect(sent[0].message.content).toMatch(/not (done|finished)/i);
    expect(sent[0].message.content).toMatch(/worktree/i);
    expect(sent[0].message.content).toMatch(/\n\n\[End of automated message\.\]$/);
    expect(sent[0].message.details).toMatchObject({ status: "awaiting_input", type: "builder" });
  });

  it("is quiet whether the parent is busy or idle (never a steer or follow-up)", async () => {
    const record = await spawn(true);
    mockGetSessionCtx.mockReturnValue({ isIdle: () => false });

    settle(record, "awaiting_input", 1);

    expect(sentMessages()[0].options).toEqual({ triggerTurn: false });
  });

  it("keeps the first-settlement nudge for the real completion after the user answers", async () => {
    const record = await spawn(true);
    settle(record, "awaiting_input", 1);
    mockPi.sendMessage.mockClear();

    resume(record, "user", true);
    expect(sentMessages()).toEqual([]); // no "resumed by the user" notice: no report went stale

    settle(record, "completed", 2, "Went with X.");

    const sent = sentMessages();
    expect(sent).toHaveLength(1);
    expect(sent[0].options).toMatchObject({ triggerTurn: true });
    expect(sent[0].message.content).toContain(
      `[Subagent "builder" ${record.id.slice(0, 8)} completed. The user did not write it.]`,
    );
    expect(sent[0].message.content).toContain("Went with X.");
    // There was no earlier completed report, so the nudge does not claim to supersede one.
    expect(sent[0].message.content).not.toMatch(/supersedes/i);
    expect(sent[0].message.details).not.toHaveProperty("resumedByUser", true);
  });

  it("nudges once when the main agent's MessageAgent answers an awaiting agent", async () => {
    const record = await spawn(true);
    settle(record, "awaiting_input", 1);
    mockPi.sendMessage.mockClear();

    resume(record, "agent", true);
    settle(record, "completed", 2, "ok");

    expect(sentMessages()).toHaveLength(1);
    expect(sentMessages()[0].message.content).toContain("completed.");
  });

  it("nudges a stop of an awaiting background agent like any first-settlement stop", async () => {
    const record = await spawn(true);
    settle(record, "awaiting_input", 1);
    mockPi.sendMessage.mockClear();

    // The manager's stop of a parked agent notifies without a new settlement.
    settle(record, "stopped", 1, "Do you mean X or Y?");

    expect(sentMessages()).toHaveLength(1);
    expect(sentMessages()[0].message.content).toContain("stopped.");
  });

  it("parks again quietly when the user steers the resumed run", async () => {
    const record = await spawn(true);
    settle(record, "awaiting_input", 1);
    resume(record, "user", true);
    mockPi.sendMessage.mockClear();

    settle(record, "awaiting_input", 2, "Still unsure.");

    const sent = sentMessages();
    expect(sent).toHaveLength(1);
    expect(sent[0].options).toEqual({ triggerTurn: false });
    expect(sent[0].message.content).toContain("awaiting input.");
  });

  it("returns a foreground agent's awaiting result inline and sends no extra message", async () => {
    const record = await spawn(false);
    record.lifecycle.status = "awaiting_input";

    settle(record, "awaiting_input", 1);

    expect(sentMessages()).toEqual([]);
  });

  it("does not count an inline awaiting result as a completed report the user's answer would supersede", async () => {
    manager = makeMockManager({ pendingGate: true });
    coordinator = new SpawnCoordinator(manager);
    const spawned = coordinator.spawn(mockPiApi, ctx, {
      type: "builder",
      prompt: "task",
      description: "Test",
      graceTurns: 6,
      runInBackground: false,
    });
    const record = manager.getRecord("agent-0")!;
    // The manager parks the agent, then opens the gate: the tool call returns the awaiting result.
    record.lifecycle.status = "awaiting_input";
    manager.getGateResolver("agent-0")!("Do you mean X or Y?");
    await spawned;
    mockPi.sendMessage.mockClear();

    resume(record, "user", true);

    expect(sentMessages()).toEqual([]);
  });

  it("nudges a foreground agent once its resumed run completes", async () => {
    const record = await spawn(false);
    settle(record, "awaiting_input", 1);
    resume(record, "user", true);
    mockPi.sendMessage.mockClear();

    settle(record, "completed", 2, "done");

    expect(sentMessages()).toHaveLength(1);
    expect(sentMessages()[0].options).toMatchObject({ triggerTurn: true });
  });

  it("falls back to ui.notify when the awaiting message cannot be sent", async () => {
    const notify = vi.fn();
    const record = await spawn(true);
    record.execution.spawnCtx = asExtensionContext({ ui: { notify } });
    mockPi.sendMessage.mockImplementation(() => {
      throw new Error("stale");
    });

    settle(record, "awaiting_input", 1);

    expect(notify).toHaveBeenCalledWith(expect.stringContaining("awaiting input"), "info");
  });

  it("sends nothing once disposed", async () => {
    const record = await spawn(true);
    coordinator.dispose();

    settle(record, "awaiting_input", 1);

    expect(sentMessages()).toEqual([]);
  });
});

describe("SpawnCoordinator — live view tool tracking", () => {
  let manager: AgentManager & MockManager;
  let ctx: ExtensionContext;

  beforeEach(() => {
    vi.useFakeTimers();
    manager = makeMockManager();
    ctx = makeMockCtx();
    mockGetPiInstance.mockReturnValue(mockPiApi);
  });

  /** Spawn, then hand back the live view and the activity bridge the manager was given. */
  async function spawnWithLiveView() {
    const coordinator = new SpawnCoordinator(manager);
    const result = await coordinator.spawn(mockPiApi, ctx, {
      type: "builder",
      prompt: "task",
      description: "Test",
      graceTurns: 6,
      runInBackground: true,
    });
    return { view: coordinator.liveView(result.agentId)!, options: manager.getSpawnCalls()[0].options };
  }

  it("keeps parallel calls that start in the same millisecond apart and removes each by its own id", async () => {
    const { view, options } = await spawnWithLiveView();

    options.onToolActivity!({ type: "start", toolName: "read", toolCallId: "c1" });
    options.onToolActivity!({ type: "start", toolName: "read", toolCallId: "c2" });
    expect([...view.activeTools]).toEqual([
      ["c1", "read"],
      ["c2", "read"],
    ]);

    options.onToolActivity!({ type: "end", toolName: "read", toolCallId: "c2" });
    expect([...view.activeTools]).toEqual([["c1", "read"]]);
  });

  it("removes the oldest entry of that tool when the end event carries no call id", async () => {
    const { view, options } = await spawnWithLiveView();

    options.onToolActivity!({ type: "start", toolName: "bash", toolCallId: "c1" });
    options.onToolActivity!({ type: "start", toolName: "read", toolCallId: "r1" });
    options.onToolActivity!({ type: "start", toolName: "bash", toolCallId: "c2" });

    options.onToolActivity!({ type: "end", toolName: "bash" });

    expect([...view.activeTools]).toEqual([
      ["r1", "read"],
      ["c2", "bash"],
    ]);
  });

  it("keeps calls without a call id apart by start time and drops the oldest of them", async () => {
    const { view, options } = await spawnWithLiveView();

    options.onToolActivity!({ type: "start", toolName: "bash" });
    vi.advanceTimersByTime(1);
    options.onToolActivity!({ type: "start", toolName: "bash" });
    const [, newer] = [...view.activeTools.keys()];

    options.onToolActivity!({ type: "end", toolName: "bash" });

    expect([...view.activeTools.keys()]).toEqual([newer]);
  });
});
