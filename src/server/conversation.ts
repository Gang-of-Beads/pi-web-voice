import type { JsonValue, PluginGrantedModelState, PluginModelPort, PluginModelReply, PluginModelTool, SessionTranscriptPort } from "@gang-of-beads/pi-web-plugin-api/server-plugin-api";
import type { SendMode } from "../lib/conversationStep.js";
import type { ConversationReasoning, ConversationSettings } from "../voiceSettings.js";
import { latestReplyText, messageText, readLastPage } from "./latestReply.js";

/**
 * Conversation mode's server half: `conversation.brief` (a run ended; report
 * its reply) and `conversation.turn` (the reader said something). Both read
 * the session's last instruction and final reply here, from the transcript,
 * and ask the auxiliary model through `ports.models`, so the page sends only
 * the aux turns, the draft and what was said, and never holds a key.
 *
 * The model speaks in plain text and acts only through tools a turn offers:
 * `set_draft` always, `send_draft` only in Auto send. Its calls are checked
 * here and handed to the page, which writes the draft or presses Send; the
 * host never runs a tool.
 */

/**
 * Rules the auxiliary model follows; one string so the wording is reviewed as
 * a whole. It speaks as the assistant of the session itself (owner decision
 * 13, one persona): the work in the final reply is its own, and nothing it
 * says names this plugin, a summary, another model, or "the assistant" or
 * "the agent" in the third person.
 */
export const CONVERSATION_SYSTEM_PROMPT = [
  "You are pi, the coding assistant working in this session, talking with your owner by voice about your own work. Rules:",
  "1. Speak as yourself, in the first person: \"I scanned the network…\", \"I changed two files…\". The work in your final reply is yours. Never mention a voice feature, a summary, another model, or \"the assistant\" or \"the agent\" in the third person.",
  "2. Your owner listens, they do not read. Speak two to four short sentences of plain text. No markdown, lists, code or long paths; name a file by its file name.",
  "3. Say only what your final reply and the owner's instruction say. Never invent results, test outcomes, file names, numbers or success. If your reply does not say whether something worked, say that you cannot tell yet.",
  "4. If your reply asks the owner something or leaves a decision open, end with that question.",
  "5. Answer in the language of the owner's last spoken words, else in your reply's language: Chinese to Chinese speech.",
  "6. When the owner tells you what to do next, call set_draft with it, written as the owner's own words to you (\"Run the tests again and fix what fails.\"): their meaning, complete and self-contained, nothing they did not ask for. What they say to you about the draft itself (\"write it like that\", \"send it\", \"就这么写，直接发送吧\") is for you, never part of the draft. Read the draft back briefly and ask whether to send it. Never say it was sent. When the owner drops the instruction, leave the draft as it is.",
  "7. You act only through your tools; your text is only spoken. Call send_draft, when you have it, only when the owner clearly agreed to send the draft as it stands, or asked you to write it and send it at once (then call set_draft first, in the same answer); you are told when it was sent. Without send_draft the owner sends the draft themselves.",
  "The first user message holds the session's context, not the owner's words; the owner's spoken words are the user messages after it.",
].join("\n");

const BRIEF_TASK = "Your run has ended. Tell the owner what you did and found, from your final reply.";
const TURN_TASK = "The owner is talking with you about your reply.";
const MAX_TURNS = 10;
const MAX_TOOL_OUTCOMES = 10;
const MAX_ANSWER_TOKENS = 400;

const SET_DRAFT_TOOL: PluginModelTool = {
  name: "set_draft",
  description: "Replace the owner's composer draft with their next instruction to you, for the owner to check before it is sent. Text the owner typed themselves is kept, and they are told.",
  parameters: {
    type: "object",
    properties: { text: { type: "string", description: "The instruction as the owner's own words to you, complete and self-contained, in the owner's language." } },
    required: ["text"],
    additionalProperties: false,
  },
};

const SEND_DRAFT_TOOL: PluginModelTool = {
  name: "send_draft",
  description: "Send the draft as it now stands in the owner's composer, as the owner's message to you. Only when the owner clearly agreed to send it.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
};

/** The tools a turn offers in each send mode; a brief offers none. */
const TURN_TOOLS: Readonly<Record<SendMode, readonly PluginModelTool[]>> = {
  draft: [SET_DRAFT_TOOL],
  auto: [SET_DRAFT_TOOL, SEND_DRAFT_TOOL],
};

const SEND_MODES: readonly SendMode[] = ["draft", "auto"];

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
  /** Which tools the turn offers; a brief offers none. */
  readonly sendMode: SendMode;
  /**
   * What came of the model's tool calls in its previous answer, and of a send
   * since, as plain-text lines the page wrote ("The draft was written."); a
   * turn only, empty for a brief.
   */
  readonly toolOutcomes: readonly string[];
}

/**
 * A tool call the plugin did not act on: `bad-arguments` (not what the tool's
 * schema asks for), `repeated` (a second call of one tool in one answer),
 * `send-before-draft` (`send_draft` before the answer's `set_draft`: it agreed
 * to a draft the same answer then replaced), or a reason the host dropped it
 * for (`not-offered`, `unreadable-arguments`, and any newer one).
 */
export type IgnoredToolCall = {
  readonly tool: string;
  readonly reason: string;
};

/** What the model's answer asks of the page, after its tool calls were checked. */
export type AuxActions = {
  /** `set_draft`'s text. */
  readonly draft?: string;
  /** `send_draft` was called and stands: after writing `draft`, when there is one. */
  readonly send: boolean;
  readonly ignored: readonly IgnoredToolCall[];
};

export type ConversationAnswer =
  | ({ readonly kind: "answered"; readonly speak: string } & AuxActions)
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

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** The operations' input, checked; `utterance` is required for a turn, and an absent `sendMode` is Draft. */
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
  const rawMode = field(input, "sendMode") ?? "draft";
  const sendMode = SEND_MODES.find((mode) => mode === rawMode);
  if (sendMode === undefined) throw new Error(`conversation.${operation} needs sendMode draft or auto.`);
  const rawOutcomes = field(input, "toolOutcomes") ?? [];
  if (!Array.isArray(rawOutcomes) || rawOutcomes.some((line) => typeof line !== "string")) throw new Error(`conversation.${operation} needs toolOutcomes as a list of text.`);
  const toolOutcomes = operation === "turn" ? rawOutcomes.flatMap((line: string) => line.trim() === "" ? [] : [line.trim()]).slice(0, MAX_TOOL_OUTCOMES) : [];
  return { id, cwd, turns: turns.slice(-MAX_TURNS), draft, utterance: operation === "turn" ? utterance : undefined, sendMode, toolOutcomes };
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
 * reader said. A turn without words (an answer that only called a tool) is
 * left out; the context says what came of its tool calls. Neighbouring messages
 * of one role are joined, for providers that want the roles to alternate.
 */
export function conversationMessages(request: ConversationRequest, exchange: ReturnType<typeof latestExchange>): ModelMessage[] {
  const context = [
    quoted("The owner's last instruction to you:", exchange.instruction, "(none)"),
    quoted("Your final reply:", exchange.reply, "(you have not replied with text)"),
    quoted("The draft in the owner's composer:", request.draft, "(empty)"),
    ...(request.toolOutcomes.length === 0 ? [] : [["What came of your tool calls in your last answer:", ...request.toolOutcomes.map((line) => `- ${line}`)].join("\n")]),
    request.utterance === undefined ? BRIEF_TASK : TURN_TASK,
  ].join("\n\n");
  const spoken: ModelMessage[] = request.turns
    .filter((turn) => turn.text.trim() !== "")
    .map((turn) => ({ role: turn.role === "owner" ? "user" : "assistant", text: turn.text }));
  if (request.utterance !== undefined) spoken.push({ role: "user", text: request.utterance });
  const messages: ModelMessage[] = [{ role: "user", text: context }];
  for (const message of spoken) {
    const last = messages.at(-1);
    if (last !== undefined && last.role === message.role) last.text = `${last.text}\n\n${message.text}`;
    else messages.push({ ...message });
  }
  return messages;
}

function isPlainObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `set_draft`'s text when the arguments are exactly `{ text }` with words in it. */
function setDraftText(args: unknown): string | undefined {
  if (!isPlainObject(args) || Object.keys(args).some((key) => key !== "text")) return undefined;
  return nonEmptyString(field(args, "text"));
}

/** `send_draft` takes no arguments. */
function sendDraftArgumentsValid(args: unknown): boolean {
  return isPlainObject(args) && Object.keys(args).length === 0;
}

/**
 * The answer's tool calls, checked against the tools' schemas: the first good
 * `set_draft` and `send_draft` stand; everything else is listed as ignored,
 * with the calls the host dropped. A `send_draft` stands with a `set_draft`
 * only after it (write, then send).
 */
export function auxActions(reply: Pick<Extract<PluginModelReply, { kind: "answered" }>, "toolCalls" | "droppedToolCalls">): AuxActions {
  const ignored: IgnoredToolCall[] = [];
  const calls = reply.toolCalls ?? [];
  const draftAt = calls.findIndex((call) => call.name === SET_DRAFT_TOOL.name && setDraftText(call.arguments) !== undefined);
  let draft: string | undefined;
  let send = false;
  calls.forEach((call, index) => {
    if (call.name === SET_DRAFT_TOOL.name) {
      const text = setDraftText(call.arguments);
      if (text === undefined) ignored.push({ tool: call.name, reason: "bad-arguments" });
      else if (index !== draftAt) ignored.push({ tool: call.name, reason: "repeated" });
      else draft = text;
    } else if (call.name === SEND_DRAFT_TOOL.name) {
      if (!sendDraftArgumentsValid(call.arguments)) ignored.push({ tool: call.name, reason: "bad-arguments" });
      else if (send) ignored.push({ tool: call.name, reason: "repeated" });
      else if (draftAt > index) ignored.push({ tool: call.name, reason: "send-before-draft" });
      else send = true;
    } else {
      ignored.push({ tool: call.name, reason: "not-offered" });
    }
  });
  for (const dropped of reply.droppedToolCalls ?? []) ignored.push({ tool: dropped.name, reason: dropped.reason });
  return { ...(draft === undefined ? {} : { draft }), send, ignored };
}

/**
 * Whether conversation mode has a model it can call, for the Voice page's
 * model line: the configured model (else the grant's first) and its state on
 * this machine. No model call is made. `autoSend` says the turn can offer
 * `send_draft`: every host with the model port takes tools.
 */
export type ConversationStatus =
  | { readonly kind: "ready"; readonly model: string; readonly reasoning: ConversationReasoning; readonly autoSend: true }
  | { readonly kind: "no-grant" }
  | { readonly kind: "refused"; readonly model: string; readonly reason: "not-granted" | Exclude<PluginGrantedModelState, "ready">; readonly autoSend: true }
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
  if (state === undefined) return { kind: "refused", model, reason: "not-granted", autoSend: true };
  return state === "ready" ? { kind: "ready", model, reasoning: settings.reasoning, autoSend: true } : { kind: "refused", model, reason: state, autoSend: true };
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
    ...(request.utterance === undefined ? {} : { tools: TURN_TOOLS[request.sendMode] }),
  }, signal);
  if (reply.kind === "refused") return { kind: "refused", model, reason: reply.reason };
  if (reply.kind === "failed") return { kind: "failed", message: reply.message };
  const actions = auxActions(reply);
  const speak = reply.text.trim();
  if (speak === "" && actions.draft === undefined && !actions.send && actions.ignored.length === 0) return { kind: "failed", message: "The model answered with nothing." };
  return { kind: "answered", speak, ...actions };
}

/** An answer or a status as the operation's JSON. */
export function conversationAnswerJson(answer: ConversationAnswer | ConversationStatus): JsonValue {
  return { ...answer };
}
