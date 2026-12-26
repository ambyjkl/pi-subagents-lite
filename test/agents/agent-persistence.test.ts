import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { AgentPersistence, type SavedAgent } from "../../src/agents/agent-persistence.js";
import { tempDirFixture } from "../fixtures.js";

const temp = tempDirFixture("agent-persistence");
let parentFile: string;

beforeEach(() => {
  parentFile = join(temp.setup(), "2026_main.jsonl");
});
afterEach(temp.teardown);

function open(): AgentPersistence {
  return AgentPersistence.forSession(parentFile)!;
}

function agent(id: string, startedAt = 1): Omit<SavedAgent, "version" | "savedAt"> {
  return {
    id,
    spawn: { prompt: "do it" },
    lifecycle: { status: "running", startedAt, started: true },
    display: { type: "Explore", description: "look" },
    stats: { lifetimeUsage: { input: 1, output: 2, cacheWrite: 0, cost: 0 }, toolUses: 0, compactionCount: 0 },
    settlementCount: 0,
  };
}

/** Say that the process `pid` owns the directory. */
function writeOwner(pid: number, startTime?: string): void {
  mkdirSync(open().dir, { recursive: true });
  writeFileSync(join(open().dir, "owner.json"), JSON.stringify({ pid, startTime }));
}

describe("AgentPersistence", () => {
  it("is off for a main session that is not saved", () => {
    expect(AgentPersistence.forSession(undefined)).toBeUndefined();
  });

  it("gives another process the saved agents back, oldest first", () => {
    const first = open();
    first.save(agent("b", 20));
    first.save({ ...agent("a", 10), result: "found" });
    first.release();

    const second = open();
    expect(second.hasSaved()).toBe(true);
    expect(second.load()).toMatchObject([{ ...agent("a", 10), result: "found" }, agent("b", 20)]);
  });

  it("skips what it cannot read and still loads the rest", () => {
    const persistence = open();
    persistence.save(agent("good"));
    writeFileSync(join(persistence.dir, "cut-off.json"), '{"id":');
    writeFileSync(join(persistence.dir, "newer.json"), JSON.stringify({ ...agent("newer"), version: 99 }));

    expect(persistence.load().map((a) => a.id)).toEqual(["good"]);
  });

  it("deletes an agent's state and conversation, and no other agent's", () => {
    const persistence = open();
    persistence.save(agent("one"));
    persistence.save(agent("two"));
    const conversation = (id: string) => join(persistence.dir, `2026-01-01_${id}.jsonl`);
    writeFileSync(conversation("one"), "");
    writeFileSync(conversation("two"), "");

    persistence.remove("one");

    expect(persistence.load().map((a) => a.id)).toEqual(["two"]);
    expect(existsSync(conversation("one"))).toBe(false);
    expect(existsSync(conversation("two"))).toBe(true);
  });

  it("leaves nothing behind for a session whose agents were all removed", () => {
    const persistence = open();
    persistence.save(agent("one"));
    persistence.remove("one");
    persistence.release();
    expect(existsSync(persistence.dir)).toBe(false);
  });

  it("neither takes over nor overwrites the agents of another running pi", () => {
    const first = open();
    first.save(agent("one"));
    writeOwner(process.ppid);

    const second = open();
    expect(second.claim()).toBe(false);
    second.save({ ...agent("one"), result: "overwritten" });
    second.remove("one");
    expect(second.load()).toMatchObject([agent("one")]);
    expect(second.load()[0].result).toBeUndefined();
  });

  it("takes over from a process that is gone", () => {
    writeOwner(spawnSync("true").pid);
    expect(open().claim()).toBe(true);
  });

  it.runIf(process.platform === "linux")("takes over when the owner's pid now belongs to another process", () => {
    writeOwner(process.ppid, "1");
    expect(open().claim()).toBe(true);
  });
});
