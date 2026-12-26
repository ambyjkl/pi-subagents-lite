/** conversation.ts — whether an agent has a conversation, open as a session or saved on disk (ADR-0016). */

import { existsSync } from "node:fs";
import type { AgentRecord } from "../types.ts";

/** pi creates the file with the first message, so a known path does not yet mean there is a conversation. */
export function hasSavedConversation(record: AgentRecord): boolean {
  const { sessionFile } = record.execution;
  return !!sessionFile && existsSync(sessionFile);
}

/** Whether there is a conversation to show. */
export function hasConversation(record: AgentRecord): boolean {
  return !!record.execution.session || hasSavedConversation(record);
}

/** Whether a message can start the agent again; one interrupted before it began runs its task from the start. */
export function isContinuable(record: AgentRecord): boolean {
  return hasConversation(record) || record.lifecycle.status === "interrupted";
}
