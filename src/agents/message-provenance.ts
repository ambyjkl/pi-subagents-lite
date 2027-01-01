/**
 * message-provenance.ts — Labels for messages and notifications that reach a model as user text
 * but were written by an agent, not the user. Pi converts custom messages and steering input to
 * user-role messages, so the label is the only provenance the model sees. It needs an end as well as
 * a start: input the user queued right behind such a message can reach the model in the same turn.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export const PARENT_AGENT_SENDER = "the parent agent";

/** Shared sentence on every automated message delivered as user text. */
export const NOT_WRITTEN_BY_USER = "The user did not write it.";

/** Closes every such message, so that what follows it is not taken for part of it. */
export const END_OF_AUTOMATED_MESSAGE = "[End of automated message.]";

/** An automated message from its header to the closing line. */
export function frameAutomatedMessage(header: string, body: string): string {
  return `${header}\n\n${body}\n\n${END_OF_AUTOMATED_MESSAGE}`;
}

/** Header line stamped on a message one agent sends another. */
export function agentMessageHeader(sender: string): string {
  return `[Message from ${sender}. ${NOT_WRITTEN_BY_USER}]:`;
}

/** A message from one agent to another, labelled so the recipient cannot read it as user input. */
export function formatAgentMessage(sender: string, text: string): string {
  return frameAutomatedMessage(agentMessageHeader(sender), text);
}

/** The sender's visible name for its messages; falls back to the session id. */
export function agentSenderName(ctx: Pick<ExtensionContext, "sessionManager">): string {
  return ctx.sessionManager.getSessionName() ?? ctx.sessionManager.getSessionId();
}
