/**
 * interrupted-resume.ts — how an agent is told that pi went away while it was working (ADR-0016).
 *
 * Its conversation ends mid-turn, possibly in tool calls without a result, and neither says why. The
 * note is part of the prompt that starts the resumed run, so earlier messages never change.
 */

import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { extractText } from "../prompt/context.ts";

const INTERRUPTED_NOTE =
  "(pi was restarted while you were working, so your last turn was cut off. A tool call without a result may or may not have taken effect, processes started with bash were stopped, and files may have changed since. Check the current state, then continue and finish your task.)";

/** The prompt that resumes an interrupted agent, with the messages it has not seen yet. */
export function interruptedResumePrompt(messages: string[]): string {
  return [INTERRUPTED_NOTE, ...messages].join("\n\n");
}

/** Those of the saved messages that never made it into the conversation. */
export function undeliveredMessages(session: AgentSession, messages: string[]): string[] {
  if (messages.length === 0) return [];
  const delivered = new Set<string>();
  // The whole file, not the context: a compaction drops messages the agent did get.
  for (const entry of session.sessionManager.getEntries()) {
    if (entry.type !== "message" || entry.message.role !== "user") continue;
    const { content } = entry.message;
    delivered.add(typeof content === "string" ? content : extractText(content));
  }
  return messages.filter((message) => !delivered.has(message));
}
