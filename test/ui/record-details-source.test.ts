/**
 * record-details-source — the transcript source `openRecordDetails` hands its viewer, captured there.
 * Spacing and folding ownership are properties of that source, not of painted copy.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { SessionManager, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { makeAgentRecord, shellMock, tempDirFixture } from "../fixtures.js";
import { asAgentSession } from "../pi-boundaries.js";
import type { ConversationViewerOptions, TranscriptEntry, TranscriptSource } from "../../src/ui/conversation-viewer.js";
import type { WorkflowDisplayItem } from "../../src/workflows/stream-view.js";

const captured: { source?: TranscriptSource; options?: ConversationViewerOptions } = vi.hoisted(() => ({
  source: undefined,
  options: undefined,
}));
vi.mock("../../src/shell.js", () =>
  shellMock({ store: { agent: { compactToolCalls: false }, notifyToolsExpanded: () => {} } }),
);
vi.mock("../../src/ui/conversation-viewer.ts", () => ({
  ConversationViewer: class {
    constructor(
      _tui: unknown,
      source: TranscriptSource,
      _record: unknown,
      _theme: unknown,
      _done: unknown,
      options: ConversationViewerOptions,
    ) {
      captured.source = source;
      captured.options = options;
    }
    setModelDisplayStyle(): void {}
  },
}));

const ui = {
  getToolsExpanded: () => false,
  setToolsExpanded: () => {},
  custom: (factory: (...args: unknown[]) => unknown) => {
    factory(undefined, undefined, undefined, () => {});
    return Promise.resolve(undefined);
  },
} as unknown as ExtensionUIContext;

describe("a Workflow run's transcript source", () => {
  it("keeps the calls made between two replies ahead of the later reply", async () => {
    const between: WorkflowDisplayItem[] = [
      { type: "node-status", node: "analysis", status: "completed" },
      { type: "text", node: "analysis", text: "first reply" },
      { type: "activity", node: "analysis", activity: "read" },
      { type: "activity", node: "analysis", activity: "grep" },
      { type: "text", node: "analysis", text: "second reply" },
    ];
    const { openRecordDetails } = await import("../../src/ui/record-details.js");
    await openRecordDetails(
      ui,
      makeAgentRecord({
        workflow: { name: "audit", remoteId: "wf-1", prompt: "Review the diff", progress: [], items: between },
      }),
    );

    const entries = captured.source!.messages;
    const positions = entries.flatMap((entry: TranscriptEntry, index) =>
      entry.role === "turn" && Array.isArray(entry.content) ? entry.content.map((part) => ({ index, part })) : [],
    );
    const first = positions.find(({ part }) => part.type === "text" && part.text === "first reply")!.index;
    const tools = positions.filter(({ part }) => part.type === "toolCall").map(({ index }) => index);
    const second = positions.find(({ part }) => part.type === "text" && part.text === "second reply")!.index;

    expect(entries[0]).toMatchObject({ role: "user", content: "Review the diff" });
    expect(captured.options).toMatchObject({ compactToolCalls: false });
    expect(tools).toHaveLength(2);
    expect(first).toBeLessThan(tools[0]!);
    expect(Math.max(...tools)).toBeLessThan(second);
  });
});

describe("the transcript source of a restored agent", () => {
  const temp = tempDirFixture("record-details-source");
  afterEach(temp.teardown);

  it("reads the saved conversation, and follows the session once the agent runs again", async () => {
    const { openRecordDetails } = await import("../../src/ui/record-details.js");
    const saved = SessionManager.create("/", temp.setup(), { id: "saved-agent" });
    const say = (content: string) => ({ role: "user" as const, content, timestamp: 1 });
    saved.appendMessage(say("the task"));
    const record = makeAgentRecord({
      lifecycle: { status: "interrupted" },
      execution: { settled: true, settlementCount: 0, sessionFile: saved.getSessionFile() },
    });
    await openRecordDetails(ui, record);
    const source = captured.source!;
    expect(source.messages).toMatchObject([say("the task")]);

    const changed = vi.fn();
    const close = source.subscribe(changed);
    let emit: (() => void) | undefined;
    const session = asAgentSession({
      messages: [say("the task"), say("continue")],
      getContextUsage: () => undefined,
      subscribe: (listener: () => void) => {
        emit = listener;
        return () => {
          emit = undefined;
        };
      },
    });
    record.execution.session = session;
    for (const opened of record.execution.onSessionOpened!) opened(session);

    expect(source.messages).toHaveLength(2);
    changed.mockClear();
    emit!();
    expect(changed).toHaveBeenCalled();
    close();
    expect(emit).toBeUndefined();
  });
});
