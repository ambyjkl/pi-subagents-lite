/**
 * restore-agents.test.ts — subagents across a reload and a restart (ADR-0016): the real AgentManager,
 * SpawnCoordinator and files on disk, wired the way events.ts wires them. A "process" is one manager;
 * the next one gets nothing but the files. Only the model runner and pi's message sink are faked.
 */
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { AgentSession, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { fakeCtx, makeResolvablePromise, tempDirFixture } from "../fixtures.js";
import { defaultSessionManager, defaultUi } from "../mock-utils.js";
import { asExtensionAPI } from "../pi-boundaries.js";

const { runAgent, continueAgentSession, reopenAgentSession } = vi.hoisted(() => ({
  runAgent: vi.fn(),
  continueAgentSession: vi.fn(),
  reopenAgentSession: vi.fn(),
}));
vi.mock("../../src/agents/agent-runner.js", () => ({ runAgent, continueAgentSession, reopenAgentSession }));
vi.mock("../../src/agents/process-reaper.js", () => ({ reapSessionProcesses: async () => {} }));

import { AgentManager } from "../../src/agents/agent-manager.js";
import { restoreAgents } from "../../src/agents/restore-agents.js";
import { setManager, setPiInstance, setSessionCtx } from "../../src/shell.js";
import { SpawnCoordinator } from "../../src/spawn/spawn-coordinator.js";

const temp = tempDirFixture("restore-agents");
const sendMessage = vi.fn();
const confirm = vi.fn<(title: string, message: string) => Promise<boolean>>();
const notify = vi.fn();
let ctx: ExtensionContext;
let manager: AgentManager;
let coordinator: SpawnCoordinator;
let parentFile: string;

/** What the user typed into a session, as pi stores it. */
const userEntry = (text: string) => ({
  type: "message",
  message: { role: "user", content: [{ type: "text", text }] },
});

function fakeSession(file: string, entries: unknown[] = []) {
  const steering: string[] = [];
  return {
    sessionId: "child",
    subscribe: vi.fn(() => () => {}),
    getActiveToolNames: () => [],
    getSteeringMessages: () => steering,
    messages: [],
    dispose: vi.fn(),
    isStreaming: false,
    steer: vi.fn(async (text: string) => void steering.push(text)),
    abort: vi.fn(async () => {}),
    extensionRunner: { emit: vi.fn(async () => undefined) },
    sessionManager: { getSessionFile: () => file, getEntries: () => entries, getSessionId: () => "child" },
  } as unknown as AgentSession;
}

const runResult = (responseText: string, session?: AgentSession) => ({
  responseText,
  session: session ?? fakeSession(""),
  aborted: false,
  turnLimited: false,
});

/** Start a pi process on the main session; returns the second step of the restore. */
function start(reload: boolean): () => void {
  manager = new AgentManager(undefined, { default: 1 });
  coordinator = new SpawnCoordinator(manager);
  manager.setOnComplete((record) => coordinator.onAgentComplete(record));
  manager.setOnResume((record, by) => coordinator.onAgentResumed(record, by));
  setManager(manager);
  return restoreAgents(ctx, manager, coordinator, reload) ?? (() => {});
}

/** End it the way session_shutdown does. What runs then settles as aborted. */
async function stop(...running: { resolve: (value: unknown) => void }[]): Promise<void> {
  coordinator.dispose();
  const disposed = manager.dispose();
  for (const run of running) run.resolve({ ...runResult(""), aborted: true });
  await disposed;
}

async function spawn(description: string, modelKey?: string) {
  const run = makeResolvablePromise();
  runAgent.mockReturnValueOnce(run.promise);
  const { record } = await coordinator.spawn(asExtensionAPI({ exec: vi.fn() }), ctx, {
    type: "general-purpose",
    prompt: `do ${description}`,
    description,
    modelKey,
    graceTurns: 6,
    runInBackground: true,
  });
  return { record, run };
}

/** pi created the agent's session and wrote its conversation. */
function openConversation(id: string): AgentSession {
  const options = runAgent.mock.calls.find(([, , , o]) => o.agentId === id)![3];
  const file = join(options.saveTo.dir, `2026_${id}.jsonl`);
  writeFileSync(file, "");
  const session = fakeSession(file);
  options.onSessionCreated(session);
  return session;
}

/** The next process reopens saved conversations that hold these entries, and continues them. */
function expectContinuation(entries: unknown[] = []) {
  const run = makeResolvablePromise();
  reopenAgentSession.mockImplementationOnce(async (_ctx, _type, options) => fakeSession(options.sessionFile, entries));
  continueAgentSession.mockReturnValueOnce(run.promise);
  return run;
}

const record = (id: string) => manager.getRecord(id)!;
const status = (id: string) => record(id).lifecycle.status;
const flush = () => vi.advanceTimersByTimeAsync(1000);
const messages = () =>
  sendMessage.mock.calls.map(([message, options]) => ({
    content: message.content as string,
    wakes: options.triggerTurn,
  }));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  for (const mock of [runAgent, continueAgentSession, reopenAgentSession, sendMessage, confirm, notify])
    mock.mockReset();
  parentFile = join(temp.setup(), "2026_main.jsonl");
  ctx = {
    ...fakeCtx({ ui: { ...defaultUi, confirm, notify } }),
    sessionManager: { ...defaultSessionManager(), getSessionFile: () => parentFile },
  };
  setSessionCtx(ctx);
  setPiInstance(asExtensionAPI({ sendMessage, exec: vi.fn() }));
});

afterEach(async () => {
  coordinator.dispose();
  setManager(null);
  void manager.dispose();
  vi.useRealTimers();
  temp.teardown();
});

describe("after a reload", () => {
  it("resumes a running agent in its conversation, and its completion wakes the main agent", async () => {
    start(false);
    const { record: before, run } = await spawn("the parser");
    openConversation(before.id);
    await stop(run);

    const resume = start(true);
    expect(status(before.id)).toBe("interrupted");
    expect(reopenAgentSession).not.toHaveBeenCalled();

    const continued = expectContinuation();
    resume();
    await flush();
    expect(status(before.id)).toBe("running");
    expect(reopenAgentSession.mock.calls[0][2].sessionFile).toBe(before.execution.sessionFile);
    expect(continueAgentSession.mock.calls[0][1]).toMatch(/reloaded while you were working/);
    expect(continueAgentSession.mock.calls[0][1]).not.toContain("files may have changed");
    expect(confirm).not.toHaveBeenCalled();

    continued.resolve(runResult("parsed"));
    await record(before.id).execution.promise;
    await flush();
    expect(messages()).toEqual([{ content: expect.stringMatching(/completed[^]*parsed/), wakes: true }]);
    expect(messages()[0].content).not.toMatch(/supersedes/);
  });

  it("starts an agent that was still queued from its original task, waiting for its turn again", async () => {
    start(false);
    const first = await spawn("one", "p/m");
    openConversation(first.record.id);
    const second = await spawn("two", "p/m");
    expect(status(second.record.id)).toBe("queued");
    await stop(first.run);
    runAgent.mockReset();

    const resume = start(true);
    const continued = expectContinuation();
    const rerun = makeResolvablePromise();
    runAgent.mockReturnValueOnce(rerun.promise);
    resume();
    await flush();
    expect(status(first.record.id)).toBe("running");
    expect(status(second.record.id)).toBe("queued");

    continued.resolve(runResult("done one"));
    await flush();
    expect(status(second.record.id)).toBe("running");
    expect(runAgent.mock.calls[0][2]).toBe("do two");
  });

  it("passes on a steer the agent had not read, and does not repeat one it had", async () => {
    start(false);
    const { record: before, run } = await spawn("the parser");
    openConversation(before.id);
    await manager.steer(before.id, "read this");
    await manager.steer(before.id, "not read yet");
    await stop(run);

    const resume = start(true);
    expectContinuation([userEntry("read this")]);
    resume();
    await flush();
    const prompt = continueAgentSession.mock.calls[0][1];
    expect(prompt).toContain("not read yet");
    expect(prompt).not.toContain("read this");
  });

  it("keeps a scheduled model change, and applies it when the resumed agent compacts", async () => {
    start(false);
    const { record: before, run } = await spawn("the parser");
    openConversation(before.id);
    const model = { provider: "p", id: "big", name: "Big" };
    manager.scheduleSwitch(before.id, { model, thinkingLevel: "low" });
    manager.cancelScheduledSwitch(before.id, "thinkingLevel");
    await stop(run);

    const resume = start(true);
    expect(record(before.id).execution.scheduledSwitch).toEqual({ model });
    const continued = expectContinuation();
    resume();
    await flush();
    const setModel = vi.fn(async () => {});
    Object.assign(record(before.id).execution.session!, {
      modelRuntime: { getModel: () => model },
      setModel,
      setThinkingLevel: vi.fn(),
    });
    continueAgentSession.mock.calls[0][2].onCompaction({ reason: "threshold", tokensBefore: 1 });
    await reopenAgentSession.mock.calls[0][2].beforeRequest();
    expect(setModel).toHaveBeenCalledWith(model);

    await stop(continued);
    start(true);
    expect(record(before.id).execution.scheduledSwitch).toBeUndefined();
  });

  it("delivers a report the reload came in the way of", async () => {
    start(false);
    const { record: before, run } = await spawn("the parser");
    openConversation(before.id);
    run.resolve(runResult("parsed"));
    await before.execution.promise;
    await stop();
    expect(sendMessage).not.toHaveBeenCalled();

    start(true)();
    await flush();
    expect(messages()).toEqual([{ content: expect.stringContaining("parsed"), wakes: true }]);
  });

  it("fails the agent with the reason when its conversation cannot be opened, and leaves it resumable", async () => {
    start(false);
    const { record: before, run } = await spawn("the parser");
    openConversation(before.id);
    await stop(run);

    const resume = start(true);
    reopenAgentSession.mockRejectedValueOnce(new Error("its model p/m is not available any more"));
    resume();
    await record(before.id).execution.promise;
    await flush();
    expect(status(before.id)).toBe("error");
    expect(messages()[0].content).toContain("its model p/m is not available any more");

    expectContinuation();
    expect(await manager.steer(before.id, "try again")).toBe(true);
    await flush();
    expect(continueAgentSession.mock.calls[0][1]).toMatch(/reloaded while you were working[^]*try again/);
  });
});

it.each([
  { next: "another reload", reload: true, told: "reloaded" },
  { next: "a restart", reload: false, told: "restarted" },
])("tells an agent still paused since a reload, after $next, that pi was $told", async ({ reload, told }) => {
  start(false);
  const { record: before, run } = await spawn("the parser");
  openConversation(before.id);
  await stop(run);
  start(true); // Cut off by a reload, and not resumed.
  await stop();

  confirm.mockReturnValue(new Promise(() => {}));
  start(reload)();
  expectContinuation();
  expect(manager.resumeInterrupted(before.id)).toBe(true);
  await flush();
  expect(continueAgentSession.mock.calls[0][1]).toContain(`pi was ${told} while you were working`);
});

describe("after a crash or a quit", () => {
  async function interrupted(): Promise<string> {
    start(false);
    const { record: before, run } = await spawn("the parser");
    openConversation(before.id);
    await stop(run);
    return before.id;
  }

  it("asks, and resumes on yes", async () => {
    const id = await interrupted();
    confirm.mockResolvedValueOnce(true);
    expectContinuation();
    start(false)();
    expect(status(id)).toBe("interrupted");
    await flush();
    expect(status(id)).toBe("running");
    expect(continueAgentSession.mock.calls[0][1]).toMatch(/restarted while[^]*files may have changed/);
    expect(messages()).toEqual([]);
  });

  it("leaves the agent paused on no, tells the main agent without waking it, and does not ask again", async () => {
    const id = await interrupted();
    confirm.mockResolvedValueOnce(false);
    start(false)();
    await flush();
    expect(status(id)).toBe("interrupted");
    expect(messages()).toEqual([{ content: expect.stringMatching(/interrupted[^]*NOT done/), wakes: false }]);
    await stop();

    for (const reload of [false, true]) {
      start(reload)();
      await flush();
      expect(status(id)).toBe("interrupted");
      await stop();
    }
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(messages()).toHaveLength(1);
  });

  it("asks again when pi ended before the user answered", async () => {
    const id = await interrupted();
    confirm.mockReturnValue(new Promise(() => {}));
    start(false)();
    await flush();
    await stop();
    start(false)();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(status(id)).toBe("interrupted");
  });

  it("never runs an agent without a user to ask", async () => {
    const id = await interrupted();
    ctx = { ...ctx, hasUI: false };
    start(false)();
    await flush();
    expect(status(id)).toBe("interrupted");
    expect(messages()).toMatchObject([{ wakes: false }]);
  });

  it("reports an outcome the main agent never got without waking it", async () => {
    start(false);
    const { record: before, run } = await spawn("the parser");
    openConversation(before.id);
    run.resolve(runResult("parsed"));
    await before.execution.promise;
    await stop();

    start(false)();
    await flush();
    expect(messages()).toEqual([{ content: expect.stringContaining("parsed"), wakes: false }]);
  });

  it("sends the completion of an agent the user resumed by hand as its first report", async () => {
    const id = await interrupted();
    confirm.mockResolvedValueOnce(false);
    start(false)();
    await flush();
    sendMessage.mockClear();

    const continued = expectContinuation();
    await manager.steer(id, "go on", { source: "user" });
    await flush();
    expect(messages()).toEqual([]);
    continued.resolve(runResult("parsed"));
    await record(id).execution.promise;
    await flush();
    expect(messages()).toEqual([{ content: expect.stringContaining("parsed"), wakes: true }]);
    expect(messages()[0].content).not.toMatch(/supersedes/);
  });

  it("reports a stopped interrupted agent once, and its later run again", async () => {
    const id = await interrupted();
    confirm.mockResolvedValueOnce(false);
    start(false)();
    await flush();
    sendMessage.mockClear();
    manager.abort(id, "user");
    await flush();
    expect(messages()).toEqual([{ content: expect.stringContaining("stopped"), wakes: true }]);

    const continued = expectContinuation();
    expect(await manager.steer(id, "after all")).toBe(true);
    await flush();
    continued.resolve(runResult("parsed"));
    await record(id).execution.promise;
    await flush();
    expect(messages()).toHaveLength(2);
  });
});

describe("a finished agent", () => {
  async function reported(): Promise<string> {
    start(false);
    const { record: before, run } = await spawn("the parser");
    openConversation(before.id);
    run.resolve(runResult("parsed"));
    await before.execution.promise;
    await flush();
    await stop();
    sendMessage.mockClear();
    return before.id;
  }

  it("comes back silently and can be messaged again", async () => {
    const id = await reported();
    start(false)();
    await flush();
    expect(messages()).toEqual([]);
    expect(record(id)).toMatchObject({ result: "parsed", lifecycle: { status: "completed" } });

    expectContinuation();
    expect(await manager.steer(id, "one more thing")).toBe(true);
    await flush();
    expect(continueAgentSession.mock.calls[0][1]).toBe("one more thing");
  });

  it("does not come back once cleared", async () => {
    const id = await reported();
    start(false)();
    const file = record(id).execution.sessionFile!;
    expect(existsSync(file)).toBe(true);
    manager.clear(id);
    await stop();
    expect(existsSync(file)).toBe(false);

    start(false)();
    expect(manager.listAgents()).toEqual([]);
  });

  it("comes back paused for input when it was waiting for the user", async () => {
    start(false);
    const { record: before, run } = await spawn("the parser");
    openConversation(before.id);
    manager.setChatMode(before.id, true);
    run.resolve(runResult("X or Y?"));
    await before.execution.promise;
    await flush();
    await stop();
    sendMessage.mockClear();

    start(true)();
    await flush();
    expect(status(before.id)).toBe("awaiting_input");
    expect(messages()).toEqual([]);
    expect(manager.submit(before.id)).toBe(true);
    await flush();
    expect(messages()).toMatchObject([{ wakes: true }]);
  });
});
