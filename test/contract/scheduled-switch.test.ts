/**
 * scheduled-switch.test.ts — A model change scheduled for "after the next compaction", in real pi sessions:
 * the agent compacts between two turns, and the very next request must already use the new model.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Context,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vite-plus/test";
// The extension fixes its config path when it is imported: never the developer's own.
const root = vi.hoisted(() => {
  const { mkdtempSync } = process.getBuiltinModule("node:fs");
  const { tmpdir } = process.getBuiltinModule("node:os");
  const dir = mkdtempSync(`${tmpdir()}/subagents-switch-contract-`);
  process.env.PI_CODING_AGENT_DIR = dir;
  return dir;
});
import extension from "../../src/index.ts";
import { disposeChildSession } from "../../src/agents/session-teardown.ts";
import { getManager } from "../../src/shell.ts";
import { defaultUi } from "../mock-utils.ts";
import { deferred } from "../workflows/fixtures.ts";

const provider = "switch-contract";
const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.PI_CODING_AGENT_DIR;
  rmSync(root, { recursive: true, force: true });
});

it("summarizes on the old model and continues on the new one", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "subagents-switch-project-"));
  mkdirSync(join(root, "extensions"));
  // Keep almost nothing, so that a conversation this short has something to summarize.
  writeFileSync(join(root, "settings.json"), JSON.stringify({ compaction: { enabled: true, keepRecentTokens: 1 } }));

  const requests: { kind: string; model: string; reasoning: SimpleStreamOptions["reasoning"] }[] = [];
  const started = deferred<void>();
  const scheduled = deferred<void>();
  const stream = (model: Model<string>, context: Context, options?: SimpleStreamOptions) => {
    const text = JSON.stringify(context.messages);
    const system = `${context.systemPrompt ?? ""}${JSON.stringify(context.messages[0])}`;
    const kind = system.includes("context summarization assistant")
      ? "summary"
      : system.includes("active_agent")
        ? "agent"
        : "main";
    requests.push({ kind, model: model.id, reasoning: options?.reasoning });

    const events = createAssistantMessageEventStream();
    const answer = (content: AssistantMessage["content"], totalTokens = 0): void => {
      const stopReason = content[0].type === "toolCall" ? "toolUse" : "stop";
      const usage = { ...zero, input: totalTokens, totalTokens, cost: { ...zero, total: 0 } };
      const { id, provider, api } = model;
      const timestamp = Date.now();
      const message: AssistantMessage = {
        role: "assistant",
        model: id,
        provider,
        api,
        content,
        stopReason,
        usage,
        timestamp,
      };
      events.push({ type: "start", partial: message });
      events.push({ type: "done", reason: stopReason, message });
    };
    if (kind === "summary") {
      answer([{ type: "text", text: "Summary of the survey." }]);
    } else if (kind === "main" && requests.length === 1) {
      const args = { prompt: "Survey the parser.", description: "survey", run_in_background: true };
      answer([{ type: "toolCall", id: "call-agent", name: "Agent", arguments: args }]);
    } else if (kind === "agent" && !text.includes("Summary of the survey.")) {
      started.resolve();
      // The context is nearly full after this turn, so pi compacts before the next one.
      void scheduled.promise.then(() =>
        answer([{ type: "toolCall", id: "call-bash", name: "bash", arguments: { command: "echo half" } }], 95_000),
      );
    } else {
      answer([{ type: "text", text: "Done." }]);
    }
    return events;
  };
  vi.stubGlobal("switchContractStream", stream);
  const model = (id: string) => ({
    id,
    name: id,
    reasoning: true,
    input: ["text"],
    cost: zero,
    contextWindow: 100_000,
    maxTokens: 1000,
  });
  const definition = {
    api: provider,
    apiKey: "unused-test-value",
    baseUrl: "http://localhost",
    models: [model("first"), model("second")],
  };
  // From disk, so that child sessions load it too; the script itself stays here.
  writeFileSync(
    join(root, "extensions", "provider.ts"),
    `export default (pi) => pi.registerProvider(${JSON.stringify(provider)}, {
      ...${JSON.stringify(definition)},
      streamSimple: (...args) => globalThis.switchContractStream(...args),
    });`,
  );

  const settingsManager = SettingsManager.create(cwd, root, { projectTrusted: false });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: root,
    settingsManager,
    extensionFactories: [extension],
  });
  await resourceLoader.reload();
  const sessionManager = SessionManager.inMemory(cwd);
  const { session } = await createAgentSession({
    cwd,
    agentDir: root,
    settingsManager,
    resourceLoader,
    sessionManager,
  });
  try {
    const notify = vi.fn();
    await session.bindExtensions({ uiContext: { ...defaultUi, notify }, mode: "tui" });
    await session.setModel(session.modelRuntime.getModel(provider, "first")!);
    await session.prompt("Get the parser surveyed.");
    await started.promise;

    const [record] = getManager()!.listAgents();
    const second = { provider, id: "second", name: "second" };
    expect(getManager()!.scheduleSwitch(record.id, { model: second, thinkingLevel: "low" })).toBeUndefined();
    scheduled.resolve();
    await record.execution.promise;

    expect(record).toMatchObject({ result: "Done.", stats: { compactionCount: 1 } });
    expect(requests.filter(({ kind }) => kind !== "main")).toEqual([
      { kind: "agent", model: "first", reasoning: "medium" },
      { kind: "summary", model: "first", reasoning: "medium" },
      { kind: "agent", model: "second", reasoning: "low" },
    ]);
    expect(notify).toHaveBeenCalledWith(
      `${record.id.slice(0, 8)} compacted its context and now uses ${provider}/second • low`,
      "info",
    );
  } finally {
    await disposeChildSession(session);
    rmSync(cwd, { recursive: true, force: true });
  }
});
