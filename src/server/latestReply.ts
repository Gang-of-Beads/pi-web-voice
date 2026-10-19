import { SESSION_TRANSCRIPTS_NOT_READY, type SessionTranscriptPort } from "@gang-of-beads/pi-web-plugin-api/server-plugin-api";

/**
 * The `reply.latest` operation: the words of the session's last reply, read on
 * the machine that holds the session, so a page never receives a transcript
 * to find them in.
 *
 * "Last reply" is the last run's: the assistant messages after the newest user
 * message. A run that only used tools has no words to read, and saying so is
 * not the same as reading the run before it.
 */

export type LatestReply =
  | { readonly kind: "reply"; readonly text: string }
  /** The last run wrote no text (tools only), or no run answered the newest message yet. */
  | { readonly kind: "no-text" }
  /** The daemon's session service is still starting. */
  | { readonly kind: "not-ready" }
  /** The session file is gone or unreadable. */
  | { readonly kind: "unreadable" }
  /** This PI WEB gives plugins no transcript reads. */
  | { readonly kind: "unsupported" };

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

/**
 * A message's words as the transcript's Copy takes them: text parts, trimmed,
 * blank ones dropped, a blank line between.
 */
export function messageText(message: unknown): string {
  const content = field(message, "content");
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content.flatMap((part: unknown) => {
    const text = field(part, "text");
    return field(part, "type") === "text" && typeof text === "string" && text.trim() !== "" ? [text.trim()] : [];
  }).join("\n\n");
}

/** A reply that ended on an error pi may retry is an attempt, not the reply (the reader's own Stop is not an error). */
function isFailedAttempt(message: unknown): boolean {
  return field(message, "stopReason") === "error" && field(message, "stoppedBy") !== "you";
}

/** The newest assistant text after the newest user message, scanning a transcript page from its end. */
export function latestReplyText(messages: readonly unknown[]): LatestReply {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const role = field(message, "role");
    if (role === "user") break;
    if (role !== "assistant" || isFailedAttempt(message)) continue;
    const text = messageText(message);
    if (text !== "") return { kind: "reply", text };
  }
  return { kind: "no-text" };
}

/** The operation's input, checked: the session's id and folder, as the page knows them. */
export function parseLatestReplyInput(input: unknown): { readonly id: string; readonly cwd: string } {
  const sessionId = field(input, "sessionId");
  const cwd = field(input, "cwd");
  if (typeof sessionId !== "string" || sessionId === "" || typeof cwd !== "string" || cwd === "") {
    throw new Error("reply.latest needs a sessionId and a cwd.");
  }
  return { id: sessionId, cwd };
}

/** The last transcript page's messages, or why there are none. */
export type LastPage =
  | { readonly kind: "page"; readonly messages: readonly unknown[] }
  | { readonly kind: "not-ready" }
  | { readonly kind: "unreadable" }
  | { readonly kind: "unsupported" };

/**
 * Reads the last page only: a page opens on a user-turn boundary, so it holds
 * the whole last run.
 */
export async function readLastPage(port: SessionTranscriptPort | undefined, ref: { readonly id: string; readonly cwd: string }): Promise<LastPage> {
  if (port === undefined) return { kind: "unsupported" };
  try {
    const page = await port.readMessages(ref);
    return page === undefined ? { kind: "unreadable" } : { kind: "page", messages: page.messages };
  } catch (error) {
    if (error instanceof Error && error.message === SESSION_TRANSCRIPTS_NOT_READY) return { kind: "not-ready" };
    throw error;
  }
}

export async function readLatestReply(port: SessionTranscriptPort | undefined, ref: { readonly id: string; readonly cwd: string }): Promise<LatestReply> {
  const page = await readLastPage(port, ref);
  return page.kind === "page" ? latestReplyText(page.messages) : page;
}
