/**
 * agent-manager-model-switch.test.ts — The user changes the model or reasoning level of a live
 * subagent from /agents. The session applies it to the agent's next request; the manager decides
 * which agents are switchable and keeps the thinking level pi would otherwise reset on a model switch.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vite-plus/test";
import { fakeCtx, fakePi, makeResolvablePromise } from "../fixtures.js";
import { mockModules, mockStoreState, mockAgentSession, mockRunResult } from "./manager-mocks.js";
import { AgentManager } from "../../src/agents/agent-manager.js";
import { asAgentSession } from "../pi-boundaries.js";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "../../src/types.js";

interface FakeModel {
  provider: string;
  id: string;
  reasoning: boolean;
}
const reasoning: FakeModel = { provider: "anthropic", id: "big", reasoning: true };
const plain: FakeModel = { provider: "openai", id: "small", reasoning: false };

/**
 * A session that switches the way pi's does: a model switch resets the thinking level to pi's own
 * default ("medium"), and the level is clamped to what the model supports.
 */
function switchableSession(model: FakeModel, level: ThinkingLevel) {
  const state = { model, thinkingLevel: level };
  return {
    ...mockAgentSession(),
    get model() {
      return state.model;
    },
    get thinkingLevel() {
      return state.thinkingLevel;
    },
    setModel: vi.fn(async (next: FakeModel) => {
      state.model = next;
      state.thinkingLevel = next.reasoning ? "medium" : "off";
    }),
    setThinkingLevel: vi.fn((next: ThinkingLevel) => {
      state.thinkingLevel = state.model.reasoning ? next : "off";
    }),
  };
}

describe("AgentManager — switching the model of a live agent", () => {
  let manager: AgentManager;

  beforeEach(() => {
    mockModules.resetUuidCounter();
    mockModules.mockRunAgent.mockReset();
    mockStoreState.toolTimeoutMinutes = 0;
    mockStoreState.idleTimeoutMinutes = 0;
    manager = new AgentManager(vi.fn());
  });

  afterEach(() => {
    void manager.dispose().catch(() => {});
  });

  function spawnRunning(session: ReturnType<typeof switchableSession> | null) {
    const run = makeResolvablePromise();
    mockModules.mockRunAgent.mockReturnValue(run.promise);
    const id = manager.spawn(fakePi(), fakeCtx(), "general-purpose", "task", {
      description: "task",
      modelKey: "anthropic/big",
    });
    if (session) mockModules.mockRunAgent.mock.calls[0][3].onSessionCreated(asAgentSession(session));
    return { id, record: manager.getRecord(id)!, run };
  }

  const asModel = (m: FakeModel) => m as unknown as Model<Api>;

  it("sets the model on the agent's session and keeps the agent's thinking level", async () => {
    const session = switchableSession(reasoning, "high");
    const { id } = spawnRunning(session);

    await expect(manager.setModel(id, asModel({ ...reasoning, id: "bigger" }))).resolves.toBeUndefined();

    expect(session.setModel).toHaveBeenCalledWith({ ...reasoning, id: "bigger" });
    // pi reset it to "medium" on the switch; the agent's own "high" is put back.
    expect(session.thinkingLevel).toBe("high");
  });

  it("clamps the kept thinking level to what the new model supports", async () => {
    const session = switchableSession(reasoning, "high");
    const { id } = spawnRunning(session);

    await manager.setModel(id, asModel(plain));

    expect(session.model).toBe(plain);
    expect(session.thinkingLevel).toBe("off");
  });

  it("reports why a switch failed instead of throwing, and leaves the thinking level alone", async () => {
    const session = switchableSession(reasoning, "high");
    session.setModel.mockRejectedValueOnce(new Error("No API key for openai/small"));
    const { id } = spawnRunning(session);

    await expect(manager.setModel(id, asModel(plain))).resolves.toBe("No API key for openai/small");

    expect(session.model).toBe(reasoning);
    expect(session.setThinkingLevel).not.toHaveBeenCalled();
  });

  it("sets the thinking level and returns the level in effect", () => {
    const session = switchableSession(reasoning, "low");
    const { id } = spawnRunning(session);

    expect(manager.setThinkingLevel(id, "xhigh")).toEqual({ level: "xhigh" });
    expect(session.setThinkingLevel).toHaveBeenCalledWith("xhigh");
  });

  it("returns the clamped level when the model does not support the one asked for", () => {
    const session = switchableSession(plain, "off");
    const { id } = spawnRunning(session);

    expect(manager.setThinkingLevel(id, "high")).toEqual({ level: "off" });
  });

  it("switches an agent awaiting input", async () => {
    const session = switchableSession(reasoning, "low");
    const { id, record } = spawnRunning(session);
    record.lifecycle.status = "awaiting_input";

    await expect(manager.setModel(id, asModel(plain))).resolves.toBeUndefined();
    expect(manager.setThinkingLevel(id, "high")).toEqual({ level: "off" });
  });

  it("refuses an agent that has no session yet", async () => {
    const { id } = spawnRunning(null);

    await expect(manager.setModel(id, asModel(plain))).resolves.toBe("agent has not started yet");
    expect(manager.setThinkingLevel(id, "high")).toEqual({ error: "agent has not started yet" });
  });

  it("refuses an agent that has settled, so a finished agent keeps the model its report came from", async () => {
    const session = switchableSession(reasoning, "high");
    const { id, run } = spawnRunning(session);
    run.resolve(mockRunResult({ session: asAgentSession(session) as never }));
    await manager.getRecord(id)!.execution.promise;

    await expect(manager.setModel(id, asModel(plain))).resolves.toBe("agent is completed");
    expect(manager.setThinkingLevel(id, "low")).toEqual({ error: "agent is completed" });
    expect(session.setModel).not.toHaveBeenCalled();
    expect(session.setThinkingLevel).not.toHaveBeenCalled();
  });

  it("refuses an unknown agent", async () => {
    await expect(manager.setModel("nope", asModel(plain))).resolves.toBe("agent not found");
    expect(manager.setThinkingLevel("nope", "low")).toEqual({ error: "agent not found" });
  });
});
