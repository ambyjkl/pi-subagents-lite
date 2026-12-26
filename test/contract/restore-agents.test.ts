/**
 * restore-agents.test.ts — Contract test: a subagent cut off mid-task carries on in the same
 * conversation (ADR-0016), with real pi sessions, files and extension lifecycle. Only the model is
 * scripted. The reload is pi's own `session.reload()`; the crash is a second pi session opened on a
 * copy of the disk taken while the agent was working, which is all a crash leaves behind.
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  type AssistantMessage,
  type Context,
  type Model,
  type SimpleStreamOptions,
  type ToolCall,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
// The extension fixes its config path when it is imported: never the developer's own.
const configDir = vi.hoisted(() => {
  const { mkdtempSync } = process.getBuiltinModule("node:fs");
  const { tmpdir } = process.getBuiltinModule("node:os");
  const dir = mkdtempSync(`${tmpdir()}/subagents-restore-config-`);
  process.env.PI_CODING_AGENT_DIR = dir;
  return dir;
});
import extension from "../../src/index.ts";
import { disposeChildSession } from "../../src/agents/session-teardown.ts";
import { getManager, getStore } from "../../src/shell.ts";
import { defaultUi } from "../mock-utils.ts";
import { deferred } from "../workflows/fixtures.ts";

const provider = "restore-contract";
const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const TASK = "Survey the parser.";
const NOTE = "so your last turn was cut off";
const RELOADED = "pi was reloaded while you were working";
const RESTARTED = "pi was restarted while you were working";

interface Request {
  model: string;
  reasoning: SimpleStreamOptions["reasoning"];
  /** What providers route a request to its cache by. */
  sessionId: string | undefined;
  /** The whole request: system prompt and tools first, then the conversation. Copied, because pi reuses the objects. */
  messages: Context["messages"];
}

let root: string;
let cwd: string;
let agentDir: string;
let childRequests: Request[];
let parentRequests: Request[];
let childBusy: ReturnType<typeof deferred<void>>;
let parentWoken: ReturnType<typeof deferred<void>>;
let open: AgentSession[];

/** The scripted model: the main agent spawns one subagent, which runs a command and then thinks forever. */
function stream(model: Model<string>, context: Context, options?: SimpleStreamOptions) {
  const text = JSON.stringify(context.messages);
  const request = {
    model: model.id,
    reasoning: options?.reasoning,
    sessionId: options?.sessionId,
    messages: JSON.parse(text) as Context["messages"],
  };
  const isChild = JSON.stringify(context.messages[0]).includes("active_agent");
  (isChild ? childRequests : parentRequests).push(request);

  const events = createAssistantMessageEventStream();
  const answer = (content: AssistantMessage["content"], stopReason: "stop" | "toolUse"): void => {
    const message: AssistantMessage = {
      role: "assistant",
      model: model.id,
      provider: model.provider,
      api: model.api,
      content,
      stopReason,
      usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
      timestamp: Date.now(),
    };
    events.push({ type: "start", partial: message });
    options?.signal?.addEventListener("abort", () =>
      events.push({ type: "error", reason: "aborted", error: { ...message, stopReason: "aborted" } }),
    );
    if (stopReason === "stop" && content.length === 0) childBusy.resolve();
    else events.push({ type: "done", reason: stopReason, message });
  };
  const call = (name: string, args: ToolCall["arguments"]) =>
    answer([{ type: "toolCall", id: `call-${name}`, name, arguments: args }], "toolUse");

  if (isChild) {
    if (text.includes(NOTE)) answer([{ type: "text", text: "Survey finished." }], "stop");
    else if (text.includes("surveyed-half")) answer([], "stop");
    else call("bash", { command: "echo surveyed-half" });
  } else if (parentRequests.length === 1) {
    call("Agent", { prompt: TASK, description: "survey", run_in_background: true });
  } else {
    answer([{ type: "text", text: "Noted." }], "stop");
    if (text.includes("Survey finished.")) parentWoken.resolve();
  }
  return events;
}

async function openMain(sessionManager: SessionManager, confirm = vi.fn(async () => false)): Promise<AgentSession> {
  const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    extensionFactories: [extension],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader, sessionManager });
  open.push(session);
  await session.bindExtensions({ uiContext: { ...defaultUi, confirm }, mode: "tui" });
  return session;
}

const modelOf = (session: AgentSession, id: string) => session.modelRuntime.getModel(provider, id)!;

/** A saved main session whose subagent is in the middle of its task. */
async function withBusyAgent(): Promise<AgentSession> {
  const session = await openMain(SessionManager.create(cwd, join(root, "sessions")));
  await session.setModel(modelOf(session, "first"));
  session.setThinkingLevel("high");
  await session.prompt("Get the parser surveyed.");
  await childBusy.promise;
  // What the main agent switches to later is not what the subagent was started with.
  await session.setModel(modelOf(session, "second"));
  session.setThinkingLevel("low");
  return session;
}

function expectFinished(agentId: string): void {
  const record = getManager()!.getRecord(agentId)!;
  expect(record).toMatchObject({ result: "Survey finished.", lifecycle: { status: "completed" } });
  expect(record.execution.session!.sessionId).toBe(agentId);
}

/**
 * The resumed request is the interrupted one plus messages at its end, so the provider's cache of it is
 * still good. A later system message would spoil that: for a model that takes none mid-conversation, pi
 * merges it into the first.
 */
function expectCachedPrefixKept(note: string): void {
  expect(childRequests).toHaveLength(3);
  const [, before, resumed] = childRequests;
  expect(JSON.stringify(before.messages)).toContain("surveyed-half");
  expect(resumed.messages.slice(0, before.messages.length)).toEqual(before.messages);
  expect(JSON.stringify(resumed.messages.slice(before.messages.length))).toContain(note);
  expect(resumed.messages.slice(before.messages.length).map((message) => message.role)).not.toContain("system");
  expect(before).toMatchObject({ model: "first", reasoning: "high", sessionId: expect.any(String) });
  expect(resumed).toMatchObject({ model: "first", reasoning: "high", sessionId: before.sessionId });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "subagents-restore-contract-"));
  cwd = join(root, "project");
  agentDir = join(root, "agent");
  mkdirSync(cwd);
  mkdirSync(join(agentDir, "extensions"), { recursive: true });
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  configure({});
  childRequests = [];
  parentRequests = [];
  childBusy = deferred<void>();
  parentWoken = deferred<void>();
  open = [];
  // From disk, so that child sessions load it too; the script itself stays here.
  vi.stubGlobal("restoreContractStream", stream);
  const model = (id: string) => ({
    id,
    name: id,
    reasoning: true,
    input: ["text"],
    cost: zero,
    contextWindow: 100_000,
    maxTokens: 1000,
  });
  const definition = { api: provider, apiKey: "unused-test-value", baseUrl: "http://localhost" };
  writeFileSync(
    join(agentDir, "extensions", "provider.ts"),
    `export default (pi) => pi.registerProvider(${JSON.stringify(provider)}, {
      ...${JSON.stringify({ ...definition, models: [model("first"), model("second")] })},
      streamSimple: (...args) => globalThis.restoreContractStream(...args),
    });`,
  );
});

afterEach(async () => {
  for (const session of open.reverse()) await disposeChildSession(session);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

afterAll(() => {
  delete process.env.PI_CODING_AGENT_DIR;
  rmSync(configDir, { recursive: true, force: true });
});

function configure(agent: Record<string, unknown>): void {
  // The level comes from the main agent, which changes its own before the agent is resumed.
  const config = { agent: { defaultThinking: "parent", ...agent } };
  writeFileSync(join(configDir, "subagents-lite.json"), JSON.stringify(config));
}

it.each(["replace", "inherit"])("continues by itself after a reload, with a %s system prompt", async (mode) => {
  configure({ systemPromptMode: mode, includeContextFiles: true });
  writeFileSync(join(agentDir, "AGENTS.md"), "Prefer short surveys.");
  const session = await withBusyAgent();
  const [{ id }] = getManager()!.listAgents();

  await session.reload();
  await parentWoken.promise;

  expectFinished(id);
  expectCachedPrefixKept(RELOADED);
});

it("gives the resumed agent an AGENTS.md edited before the reload", async () => {
  configure({ includeContextFiles: true });
  writeFileSync(join(agentDir, "AGENTS.md"), "Prefer short surveys.");
  const session = await withBusyAgent();
  const [{ id }] = getManager()!.listAgents();

  writeFileSync(join(agentDir, "AGENTS.md"), "Prefer thorough surveys.");
  await session.reload();
  await parentWoken.promise;

  expectFinished(id);
  const [, before, resumed] = childRequests;
  expect(getCurrentSystemPrompt(before.messages)).toContain("Prefer short surveys.");
  expect(getCurrentSystemPrompt(resumed.messages)).toContain("Prefer thorough surveys.");
  expect(getCurrentSystemPrompt(resumed.messages)).not.toContain("Prefer short surveys.");
});

it("continues after a crash once the user agrees", async () => {
  const before = await withBusyAgent();
  const [{ id }] = getManager()!.listAgents();
  const left = join(root, "after-crash");
  cpSync(join(root, "sessions"), left, { recursive: true });
  const mainFile = join(left, before.sessionFile!.slice(join(root, "sessions").length));
  await disposeChildSession(open.pop()!);

  const answer = deferred<boolean>();
  const confirm = vi.fn(() => answer.promise);
  const session = await openMain(SessionManager.open(mainFile), confirm);
  await session.setModel(modelOf(session, "second"));
  expect(getManager()!.getRecord(id)!.lifecycle.status).toBe("interrupted");
  answer.resolve(true);
  await parentWoken.promise;

  expect(confirm).toHaveBeenCalledTimes(1);
  expectFinished(id);
  expectCachedPrefixKept(RESTARTED);
});

it("fails the agent with the reason when its model is gone", async () => {
  const session = await withBusyAgent();
  const [{ id }] = getManager()!.listAgents();
  const file = join(agentDir, "extensions", "provider.ts");
  writeFileSync(file, readFileSync(file, "utf8").replaceAll('"first"', '"renamed"'));

  await session.reload();
  await vi.waitFor(() => expect(getManager()!.getRecord(id)!.lifecycle.status).toBe("error"));

  expect(getManager()!.getRecord(id)!.error).toContain(`${provider}/first is not available any more`);
  expect(childRequests).toHaveLength(2);
});

it.each([
  ["a saved", () => SessionManager.create(cwd, join(root, "sessions"))],
  ["an unsaved", () => SessionManager.inMemory(cwd)],
])("keeps what was set for %s session over a reload, and only over a reload", async (_name, create) => {
  const sessionManager = create();
  const session = await openMain(sessionManager);
  const { mutate } = getStore();
  mutate.session.setOverride("default", `${provider}/first`);
  mutate.session.setOverride("Explore", `${provider}/second`);
  mutate.concurrency.setDefault(9, "session");
  mutate.session.setShowCost(true);
  const layer = {
    models: { default: `${provider}/first`, Explore: `${provider}/second` },
    concurrency: { default: 9 },
    showCost: true,
  };

  await session.reload();
  expect(getStore().sessionLayer).toEqual(layer);
  await session.reload();
  expect(getStore().sessionLayer).toEqual(layer);

  await disposeChildSession(open.pop()!);
  await openMain(sessionManager);
  expect(getStore().sessionLayer).toEqual({ models: { default: null }, concurrency: {} });
});
