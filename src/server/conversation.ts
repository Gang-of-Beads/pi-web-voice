import type { JsonValue, PluginGrantedModelState, PluginModelPort, PluginModelReply, SessionTranscriptPort } from "@gang-of-beads/pi-web-plugin-api/server-plugin-api";
import type { AuxIntent } from "../lib/conversationStep.js";
import type { ConversationReasoning, ConversationSettings } from "../voiceSettings.js";
import { latestReplyText, messageText, readLastPage } from "./latestReply.js";

/**
 * Conversation mode's server half: `conversation.brief` (a run ended; report
 * its reply) and `conversation.turn` (the reader said something). Both read
 * the session's last instruction and final reply here, from the transcript,
 * and ask the auxiliary model through `ports.models`, so the page sends only
 * the aux turns, the draft and what was said, and never holds a key.
 *
 * The model only talks and proposes a draft; nothing here or in its answer
 * sends anything to the agent.
 */

/** Rules the auxiliary model follows; one string so the wording is reviewed as a whole. */
export const CONVERSATION_SYSTEM_PROMPT = [
  "You talk with the owner of a coding agent's session about the agent's work. Rules:",
  "1. They listen, they do not read. Speak two to four short sentences. No markdown, lists, code or long paths; name a file by its file name.",
  "2. Report only what the agent's reply and the owner's instruction say. Never invent results, test outcomes, file names, numbers or success. If the reply does not say whether something worked, say that it does not say.",
  "3. If the reply asks the owner something or leaves a decision open, end with that question.",
  "4. Answer in the language of the owner's last spoken words, else in the reply's language: Chinese to Chinese speech.",
  "5. When the owner gives the agent an instruction, write it as draft: their meaning, complete and self-contained, nothing they did not ask for. Set intent to propose (revise when it changes your previous draft), read the draft back briefly and ask whether to send it. Never say it was sent. When the owner drops the instruction, set intent to cancel.",
  "6. Answer with JSON only: {\"speak\": string, \"intent\": \"report\" | \"answer\" | \"propose\" | \"revise\" | \"cancel\", \"draft\"?: string}. Use report for a summary of the reply and answer for anything else.",
  "The first user message holds the session's context, not the owner's words; the owner's spoken words are the user messages after it.",
].join("\n");

const BRIEF_TASK = "The agent's run has ended. Report its final reply to the owner.";
const TURN_TASK = "The owner is talking with you about this reply.";
const MAX_TURNS = 10;
const MAX_ANSWER_TOKENS = 400;

/** One spoken turn of this page's conversation: the reader's words or the aux model's. */
export interface ConversationTurn {
  readonly role: "owner" | "voice";
  readonly text: string;
}

export interface ConversationRequest {
  readonly id: string;
  readonly cwd: string;
  /** The aux turns since the reply, oldest first. */
  readonly turns: readonly ConversationTurn[];
  readonly draft: string;
  /** What the reader just said; absent for a brief. */
  readonly utterance: string | undefined;
}

/** What the auxiliary model said, after its JSON was checked. */
export interface AuxReply {
  readonly speak: string;
  readonly intent: AuxIntent;
  readonly draft?: string;
}

export type ConversationAnswer =
  | ({ readonly kind: "answered" } & AuxReply)
  /** A brief with no text reply to report (a tools-only run, or none yet). */
  | { readonly kind: "nothing-to-report" }
  /** No model is granted to Voice on this machine (or this PI WEB has no model port). */
  | { readonly kind: "no-grant" }
  | { readonly kind: "refused"; readonly model: string; readonly reason: Extract<PluginModelReply, { kind: "refused" }>["reason"] }
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "misconfigured"; readonly message: string }
  | { readonly kind: "not-ready" }
  | { readonly kind: "unreadable" }
  | { readonly kind: "unsupported" };

const AUX_INTENTS: readonly AuxIntent[] = ["report", "answer", "propose", "revise", "cancel"];

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** The operations' input, checked; `utterance` is required for a turn. */
export function parseConversationRequest(input: unknown, operation: "brief" | "turn"): ConversationRequest {
  const id = nonEmptyString(field(input, "sessionId"));
  const cwd = nonEmptyString(field(input, "cwd"));
  if (id === undefined || cwd === undefined) throw new Error(`conversation.${operation} needs a sessionId and a cwd.`);
  const rawTurns = field(input, "turns") ?? [];
  if (!Array.isArray(rawTurns)) throw new Error(`conversation.${operation} needs turns as a list.`);
  const turns = rawTurns.map((turn: unknown): ConversationTurn => {
    const role = field(turn, "role");
    const text = field(turn, "text");
    if ((role !== "owner" && role !== "voice") || typeof text !== "string") throw new Error(`conversation.${operation} turns need a role (owner or voice) and a text.`);
    return { role, text };
  });
  const draft = field(input, "draft") ?? "";
  if (typeof draft !== "string") throw new Error(`conversation.${operation} needs the draft as text.`);
  const utterance = nonEmptyString(field(input, "utterance"));
  if (operation === "turn" && utterance === undefined) throw new Error("conversation.turn needs what the reader said.");
  return { id, cwd, turns: turns.slice(-MAX_TURNS), draft, utterance: operation === "turn" ? utterance : undefined };
}

/** The newest user message's words and the reply after it, from the last transcript page. */
export function latestExchange(messages: readonly unknown[]): { readonly instruction: string | undefined; readonly reply: string | undefined } {
  const reply = latestReplyText(messages);
  const lastUser = [...messages].reverse().find((message) => field(message, "role") === "user");
  const instruction = lastUser === undefined ? "" : messageText(lastUser);
  return { instruction: instruction === "" ? undefined : instruction, reply: reply.kind === "reply" ? reply.text : undefined };
}

function quoted(title: string, text: string | undefined, absent: string): string {
  return text === undefined || text.trim() === "" ? `${title} ${absent}` : `${title}\n"""\n${text}\n"""`;
}

interface ModelMessage {
  role: "user" | "assistant";
  text: string;
}

/**
 * The model's messages: the context first, then the turns, then what the
 * reader said. Neighbouring messages of one role are joined, for providers
 * that want the roles to alternate.
 */
export function conversationMessages(request: ConversationRequest, exchange: ReturnType<typeof latestExchange>): ModelMessage[] {
  const context = [
    quoted("The owner's last instruction to the agent:", exchange.instruction, "(none)"),
    quoted("The agent's final reply:", exchange.reply, "(the agent has not replied with text)"),
    quoted("The draft in the owner's composer:", request.draft, "(empty)"),
    request.utterance === undefined ? BRIEF_TASK : TURN_TASK,
  ].join("\n\n");
  const spoken: ModelMessage[] = request.turns.map((turn) => ({ role: turn.role === "owner" ? "user" : "assistant", text: turn.text }));
  if (request.utterance !== undefined) spoken.push({ role: "user", text: request.utterance });
  const messages: ModelMessage[] = [{ role: "user", text: context }];
  for (const message of spoken) {
    const last = messages.at(-1);
    if (last !== undefined && last.role === message.role) last.text = `${last.text}\n\n${message.text}`;
    else messages.push({ ...message });
  }
  return messages;
}

/**
 * The model's answer as JSON `{speak, intent, draft?}`; one surrounding code
 * fence is tolerated. Anything else is spoken as it came, as an `answer` with
 * no draft: a slip must neither lose the words nor invent a draft. A proposal
 * without a draft is an answer too.
 */
export function parseAuxReply(text: string): AuxReply {
  const trimmed = text.trim();
  const unfenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/u.exec(trimmed)?.[1] ?? trimmed;
  let parsed: unknown;
  try {
    parsed = JSON.parse(unfenced);
  } catch {
    return { speak: trimmed, intent: "answer" };
  }
  const speak = nonEmptyString(field(parsed, "speak"));
  const intent = AUX_INTENTS.find((candidate) => candidate === field(parsed, "intent"));
  if (speak === undefined || intent === undefined) return { speak: trimmed, intent: "answer" };
  if (intent !== "propose" && intent !== "revise") return { speak, intent };
  const draft = nonEmptyString(field(parsed, "draft"));
  return draft === undefined ? { speak, intent: "answer" } : { speak, intent, draft };
}

/**
 * Whether conversation mode has a model it can call, for the Voice page's
 * model line: the configured model (else the grant's first) and its state on
 * this machine. No model call is made.
 */
export type ConversationStatus =
  | { readonly kind: "ready"; readonly model: string; readonly reasoning: ConversationReasoning }
  | { readonly kind: "no-grant" }
  | { readonly kind: "refused"; readonly model: string; readonly reason: "not-granted" | Exclude<PluginGrantedModelState, "ready"> }
  | { readonly kind: "misconfigured"; readonly message: string };

export async function conversationStatus(deps: {
  readonly models: PluginModelPort | undefined;
  readonly settings: ConversationSettings;
}): Promise<ConversationStatus> {
  const { settings, models } = deps;
  if (settings.kind === "invalid") return { kind: "misconfigured", message: settings.message };
  if (models === undefined) return { kind: "no-grant" };
  const granted = await models.list();
  const model = settings.model ?? granted[0]?.model;
  if (model === undefined) return { kind: "no-grant" };
  const state = granted.find((entry) => entry.model === model)?.state;
  if (state === undefined) return { kind: "refused", model, reason: "not-granted" };
  return state === "ready" ? { kind: "ready", model, reasoning: settings.reasoning } : { kind: "refused", model, reason: state };
}

async function grantedModel(models: PluginModelPort, configured: string | undefined): Promise<string | undefined> {
  if (configured !== undefined) return configured;
  return (await models.list())[0]?.model;
}

export async function answerConversation(deps: {
  readonly transcripts: SessionTranscriptPort | undefined;
  readonly models: PluginModelPort | undefined;
  readonly settings: ConversationSettings;
}, request: ConversationRequest, signal: AbortSignal): Promise<ConversationAnswer> {
  const { settings, models } = deps;
  if (settings.kind === "invalid") return { kind: "misconfigured", message: settings.message };
  if (models === undefined) return { kind: "no-grant" };
  const model = await grantedModel(models, settings.model);
  if (model === undefined) return { kind: "no-grant" };
  const page = await readLastPage(deps.transcripts, { id: request.id, cwd: request.cwd });
  if (page.kind !== "page") return page;
  const exchange = latestExchange(page.messages);
  if (request.utterance === undefined && exchange.reply === undefined) return { kind: "nothing-to-report" };
  const reply = await models.complete({
    model,
    reasoning: settings.reasoning,
    system: CONVERSATION_SYSTEM_PROMPT,
    messages: conversationMessages(request, exchange),
    maxTokens: MAX_ANSWER_TOKENS,
  }, signal);
  if (reply.kind === "refused") return { kind: "refused", model, reason: reply.reason };
  if (reply.kind === "failed") return { kind: "failed", message: reply.message };
  if (reply.text.trim() === "") return { kind: "failed", message: "The model answered with nothing." };
  return { kind: "answered", ...parseAuxReply(reply.text) };
}

/** An answer or a status as the operation's JSON. */
export function conversationAnswerJson(answer: ConversationAnswer | ConversationStatus): JsonValue {
  return { ...answer };
}
