import type { ComposerStatusLine, PluginActivationContext, SessionRunOutcome } from "@gang-of-beads/pi-web-plugin-api/plugin-api";
import { conversationStep, isSpokenYes, micWanted, proposalPlacement, type AuxAction, type ConversationEffect, type ConversationEvent, type ConversationSituation, type Duplex, type ProposalPlace, type SendMode } from "./lib/conversationStep.js";
import { sameScope, type ReadAloudPlayer, type ReadingSource, type SpeechScope } from "./lib/readAloudPlayer.js";
import { runFailedSentence, speechLanguage, type SpeechLanguage } from "./lib/speakableText.js";
import type { ConversationTurn } from "./server/conversation.js";
import type { SessionComposer } from "./sessionComposer.js";

/**
 * Conversation mode, the page half. While it is on, the microphone streams to
 * the configured live recogniser and every utterance (a settled phrase, then
 * silence) is the reader's turn; there is no Talk. The auxiliary model speaks
 * as the assistant itself ("pi"): it reports the reply that ended, talks it
 * over, and writes an instruction the reader agrees on into the composer
 * draft through its `set_draft` tool, visible and editable. The reader sends
 * it with Send, or by saying a fixed yes-phrase; in Auto send the model may
 * also call `send_draft`. Either way the plugin presses Send for the draft on
 * screen (the composer's `send()`), and the host marks the message as sent
 * with this plugin. The model's text is only spoken.
 *
 * One conversation per page, for the session on screen. Its turns and what it
 * wrote or sent (the Voice page's preview) live only in this page while the
 * mode is on: leaving the session or ending the mode drops them; closing the
 * Voice page does not. Every event goes through `conversationStep`; each
 * effect has one executor here. Its state, words heard and failures show only
 * on the Voice page; while Dictate holds the microphone it does not listen.
 */

/** Who the conversation's own words belong to, wherever they are shown: the assistant itself, one persona. */
export const ASSISTANT_LABEL = "pi";

/**
 * One entry of the Voice page's preview: the reader's words (`owner`), the
 * assistant's (`voice`), an instruction written into the draft or sent (both
 * the reader's own message), and a tool call that was not acted on.
 */
export interface ConversationLogEntry {
  readonly kind: "owner" | "voice" | "draft-written" | "sent" | "ignored";
  readonly text: string;
}

/** What the live recogniser tells a conversation; listening.open in the deps. */
export interface ListeningCallbacks {
  /** Words of the utterance still forming (empty once it ended). */
  readonly onInterim: (text: string) => void;
  /** An utterance ended: a settled phrase followed by silence. */
  readonly onUtterance: (text: string) => void;
  /** The microphone, the token or the socket failed. */
  readonly onFailed: (message: string) => void;
  /** The service ended the socket while it was wanted; it can be opened again. */
  readonly onEnded: () => void;
}

export interface Conversation {
  /** Whether this page can hold a conversation at all (the host's members and live transcription to listen with). */
  offered(): boolean;
  isOn(scope: SpeechScope | undefined): boolean;
  start(composer: SessionComposer, scope: SpeechScope, cwd: string | undefined): void;
  end(scope: SpeechScope | undefined): void;
  /** The preview of the conversation on this session, oldest first; undefined when none is on. */
  log(scope: SpeechScope | undefined): readonly ConversationLogEntry[] | undefined;
  /** "Stop speaking" on the Voice page; listening resumes by itself. */
  stopSpeaking(scope: SpeechScope | undefined): void;
  /** "Use pi's draft" on the Voice page: a proposal kept out of the reader's own draft replaces it. */
  useProposal(scope: SpeechScope | undefined): void;
  /** This device's duplex changed: the microphone opens or closes for it now. */
  duplexChanged(): void;
  /** What the Voice page offers besides End: Stop speaking while it speaks, Use pi's draft while a proposal is kept out. */
  controls(scope: SpeechScope | undefined): { readonly speaking: boolean; readonly keptOut: boolean } | undefined;
  /** Dictate holds the microphone (true) or let it go: only one recogniser runs, so listening pauses meanwhile. */
  dictationHoldsMic(holds: boolean): void;
  status(scope: SpeechScope | undefined): ComposerStatusLine | undefined;
  runStarted(scope: SpeechScope): void;
  runEnded(scope: SpeechScope, outcome: SessionRunOutcome): void;
  sessionLeft(scope: SpeechScope): void;
  dispose(): void;
}

export interface ConversationDeps {
  readonly player: ReadAloudPlayer;
  /** Inside the reader's tap: let speech start on a phone. */
  readonly unlockSpeech: () => void;
  /** The configured voice's language, for fixed lines before anyone has spoken. */
  readonly voiceLanguage: () => SpeechLanguage;
  readonly listening: {
    /** Why this page cannot listen continuously (no live recogniser configured); undefined when it can. */
    readonly unavailable: () => string | undefined;
    /** Open the microphone and the live recogniser; `stop` releases both and reports nothing more. */
    readonly open: (callbacks: ListeningCallbacks) => { readonly stop: () => void };
  };
  /** This device's send mode where the machine offers it; read for each turn. */
  readonly sendMode: () => SendMode;
  /** This device's duplex; read each time the microphone may open or close. */
  readonly duplex: () => Duplex;
  /** Whether a run of this session is going by the fleet board, when the page has heard; undefined when not known. */
  readonly boardStreaming: (scope: SpeechScope) => boolean | undefined;
  readonly redraw: () => void;
}

interface ActiveConversation {
  readonly scope: SpeechScope;
  readonly cwd: string | undefined;
  readonly composer: SessionComposer;
  situation: ConversationSituation;
  /** Every turn while the mode is on. */
  readonly turns: ConversationTurn[];
  /** The turns, the drafts written and the sends, for the Voice page's preview. */
  readonly log: ConversationLogEntry[];
  /** Where the turns since the last reply begin: those go to the model. */
  sinceReply: number;
  /** The open proposal's words. */
  proposal: string | undefined;
  /** The last proposal written into the draft, for the draft rule. */
  lastWritten: string | undefined;
  /** What came of the last answer's tool calls (and a send since), told to the model with the next turn. */
  toolOutcomes: string[];
  /** The outcomes the model call on its way carries; told again if a newer turn supersedes it. */
  outcomesInFlight: string[];
  failure: ComposerStatusLine | undefined;
  /** A one-step status note ("Resumed; listening"). */
  note: ComposerStatusLine | undefined;
  speechGeneration: number;
  listener: { readonly stop: () => void } | undefined;
  /** When the microphone last opened, to tell a service that keeps closing at once from one that ends a long session. */
  listenerOpenedAt: number;
  /** The microphone itself failed: it stays closed until the conversation starts again or the page comes back. */
  micBroken: boolean;
  liveText: string;
  micGeneration: number;
  aux: AbortController | undefined;
}

interface StepPayload {
  readonly answer?: { readonly speak: string; readonly draft?: string };
  /** Where the answer's draft goes, decided when the answer arrived. */
  readonly placement?: ProposalPlace;
  readonly outcome?: SessionRunOutcome;
  readonly utterance?: string;
  readonly line?: ComposerStatusLine;
  /** The draft the composer was asked to send. */
  readonly sent?: string;
  /** A fixed line said after the model's words. */
  readonly spoken?: string;
  /** The failure is the microphone's own (or its token or socket): it stays closed. */
  readonly micFailed?: boolean;
}

const CONVERSATION_SOURCE: ReadingSource = { kind: "conversation" };
const MAX_STATUS_CHARS = 60;

/** Lines the conversation says itself, without the model; the same one persona (never this plugin's name, never "the agent"). */
const SPOKEN: Readonly<Record<SpeechLanguage, {
  runEnded: Readonly<Record<"stopped" | "interrupted" | "unknown", string>>;
  draftKept: string;
  notSent: string;
  sent: string;
  tapSend: string;
  commandNotSent: string;
}>> = {
  zh: {
    runEnded: { stopped: "这次运行被停止了。", interrupted: "这次运行被打断了。", unknown: "不知道这次运行是怎么结束的。" },
    draftKept: "你的草稿里有你自己写的内容，我就没动它。",
    notSent: "所以我没有发送。",
    sent: "已发送。",
    tapSend: "点发送按钮发送。",
    commandNotSent: "你的草稿以命令开头，所以我没有发送。",
  },
  en: {
    runEnded: { stopped: "The run was stopped.", interrupted: "The run was interrupted.", unknown: "Could not tell how the run ended." },
    draftKept: "Your draft has your own text, so I left it as it is.",
    notSent: "So I sent nothing.",
    sent: "Sent.",
    tapSend: "Tap Send to send it.",
    commandNotSent: "Your draft starts with a command, so I did not send it.",
  },
};

/** A service that closes the socket this soon after it opened is refusing, not ending a long session: reopening would only loop. */
const QUICK_CLOSE_MS = 3000;

function problem(text: string): ComposerStatusLine {
  return { text, severity: "problem" };
}

function info(text: string): ComposerStatusLine {
  return { text, severity: "info" };
}

const NO_GRANT_LINE = problem("Conversation needs a model granted in config (plugins.voice.models)");
const NO_CWD_LINE = problem("Cannot read this session's reply here");
const NOTHING_LINE = info("Nothing to report yet; listening");
const RESUMED_LINE = info("Resumed; listening");
const DICTATING_LINE = info("Listening paused while you dictate");
const CLOSED_LINE = problem("Could not hear you: the speech service keeps closing the connection");

/** Why a send did not go: its status line, and the fixed line said aloud (a `SPOKEN` key) where the reader should hear it. */
interface SendRefusal {
  readonly line: ComposerStatusLine;
  readonly spoken?: "commandNotSent";
}

/** What the composer's `send()` answered, when it did not send; a value newer than this plugin is "not sent". */
const SEND_REFUSALS: Readonly<Record<string, SendRefusal>> = {
  left: { line: problem("You left this session; nothing was sent") },
  empty: { line: problem("The draft is empty; nothing was sent") },
  "not-stored": { line: problem("This browser could not store the message; it is still in the composer") },
  command: { line: problem("Your draft starts with a command, so I did not send it"), spoken: "commandNotSent" },
};
const NOT_SENT_LINE = problem("The message was not sent");

const REFUSALS: Readonly<Record<string, (model: string) => string>> = {
  "not-granted": (model) => `The model ${model} is not granted in config (plugins.voice.models)`,
  "unknown-model": (model) => `This machine does not know the model ${model}`,
  "no-auth": (model) => `The model ${model} has no login or key on this machine`,
  "not-ready": () => "This machine is still starting; try again",
  busy: () => "The model is busy with another request; try again",
};

const TRANSCRIPT_LINES: Readonly<Record<string, ComposerStatusLine>> = {
  "not-ready": problem("This machine is still starting; try again"),
  unreadable: problem("This session's transcript cannot be read"),
  unsupported: problem("Conversation needs a newer PI WEB on this machine"),
};

const NOTHING_SAID_LINE = problem("The model's answer had nothing to say or do");

/** Why a tool call was not acted on (server/conversation.ts `IgnoredToolCall`), as the preview says it; a newer reason is shown as it came. */
const IGNORED_REASONS: Readonly<Record<string, string>> = {
  "bad-arguments": "the request was not usable",
  repeated: "it was asked twice in one answer",
  "send-before-draft": "it came before the draft it would send",
  "not-offered": "this send mode does not offer it",
  "unreadable-arguments": "the request could not be read",
};

/** What a tool call that was not acted on did not do, in the preview's words (no tool names there). */
const IGNORED_SUBJECTS: Readonly<Record<string, string>> = {
  set_draft: "Draft not written",
  send_draft: "Draft not sent",
};

const KEPT_OUT_NOT_SENT = "Draft not sent: the draft holds text you typed.";

/** What came of the model's last answer, as the next turn's context tells the model (server/conversation.ts `toolOutcomes`). */
const TOOL_OUTCOMES = {
  written: "set_draft: the draft was written.",
  keptOut: "set_draft: your draft was not written, because the composer holds the owner's own text; they were told, and can put yours in themselves.",
  keptOutNotSent: "send_draft: nothing was sent, because the draft holds the owner's own text.",
  keptWritten: "The owner put your draft into the composer.",
  noSend: "Nothing was sent: Send cannot be pressed from here; the owner was told to tap Send.",
  sent: (text: string) => `Sent as the owner's message: ${text}`,
  refused: (line: ComposerStatusLine) => `Send refused: ${line.text}.`,
  ignored: (tool: string, line: string) => `Tool call ignored (${tool}): ${line}`,
};

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

/** The ignored tool calls of an answer: the preview's line, and the tool it names for the model. */
function ignoredCalls(answer: unknown): { readonly tool: string; readonly line: string }[] {
  const ignored = field(answer, "ignored");
  if (!Array.isArray(ignored)) return [];
  return ignored.map((entry: unknown) => {
    const rawTool = field(entry, "tool");
    const tool = typeof rawTool === "string" ? rawTool : "a tool";
    const reason = field(entry, "reason");
    const why = typeof reason === "string" ? IGNORED_REASONS[reason] ?? reason : "no reason given";
    return { tool, line: `${IGNORED_SUBJECTS[tool] ?? "Not done"}: ${why}.` };
  });
}

/** What an answer's checked tool calls do. */
function auxAction(draft: string | undefined, send: boolean): AuxAction {
  if (draft !== undefined) return send ? "propose-and-send" : "propose";
  return send ? "send" : "speak";
}

/**
 * The server half's answer (server/conversation.ts `ConversationAnswer`), read
 * defensively, as the event it is; `placement` says where a draft would go now.
 */
function answerEvent(answer: unknown, placement: () => Exclude<ProposalPlace, "none">): { readonly event: ConversationEvent; readonly payload: StepPayload } {
  const kind = field(answer, "kind");
  const failed = (line: ComposerStatusLine) => ({ event: { kind: "step-failed" } satisfies ConversationEvent, payload: { line } });
  if (kind === "answered") {
    const speak = field(answer, "speak");
    const rawDraft = field(answer, "draft");
    const draft = typeof rawDraft === "string" && rawDraft.trim() !== "" ? rawDraft : undefined;
    const action = auxAction(draft, field(answer, "send") === true);
    if (typeof speak === "string") {
      if (speak.trim() === "" && action === "speak") return failed(NOTHING_SAID_LINE);
      const where = draft === undefined ? "none" : placement();
      return { event: { kind: "aux-answered", action, placement: where }, payload: { answer: draft === undefined ? { speak } : { speak, draft }, placement: where } };
    }
  }
  if (kind === "nothing-to-report") return { event: { kind: "nothing-to-report" }, payload: {} };
  if (kind === "no-grant") return failed(NO_GRANT_LINE);
  const model = field(answer, "model");
  const reason = field(answer, "reason");
  if (kind === "refused" && typeof reason === "string" && Object.hasOwn(REFUSALS, reason)) {
    return failed(problem(REFUSALS[reason]?.(typeof model === "string" ? model : "") ?? reason));
  }
  const message = field(answer, "message");
  if ((kind === "failed" || kind === "misconfigured") && typeof message === "string") return failed(problem(message));
  if (typeof kind === "string" && Object.hasOwn(TRANSCRIPT_LINES, kind)) return failed(TRANSCRIPT_LINES[kind] ?? problem(kind));
  return failed(problem("The machine's answer about the conversation was not understood"));
}

/** The Voice page's model line, and whether Start conversation waits for a change in config. */
export interface ModelReadiness {
  readonly line: ComposerStatusLine;
  readonly blocksStart: boolean;
  /**
   * Whether this machine's Voice can offer `send_draft` (Auto send): true when
   * its model answer says so, false when it named a model without saying so
   * (an older server half), undefined when there is no model to ask.
   */
  readonly autoSend: boolean | undefined;
}

/** Refusals only the owner's config can lift; a machine still starting, or a reason newer than this plugin, lets Start try. */
const CONFIG_REFUSALS: readonly string[] = ["not-granted", "unknown-model", "no-auth"];

/** What `conversation.status` (server/conversation.ts `ConversationStatus`) answered, read defensively, as the page says it. */
export function modelReadiness(answer: unknown): ModelReadiness {
  const kind = field(answer, "kind");
  const model = field(answer, "model");
  const name = typeof model === "string" ? model : "";
  const reasoning = field(answer, "reasoning");
  const autoSend = field(answer, "autoSend") === true;
  if (kind === "ready") return { line: info(`Model: ${name}, reasoning ${typeof reasoning === "string" ? reasoning : "off"}`), blocksStart: false, autoSend };
  if (kind === "no-grant") return { line: problem("No model is granted to Voice. Add plugins.voice.models in config."), blocksStart: true, autoSend: undefined };
  const reason = field(answer, "reason");
  if (kind === "refused" && typeof reason === "string") {
    return { line: problem(REFUSALS[reason]?.(name) ?? `The model ${name} cannot be called on this machine now (${reason})`), blocksStart: CONFIG_REFUSALS.includes(reason), autoSend };
  }
  const message = field(answer, "message");
  if (kind === "misconfigured" && typeof message === "string") return { line: problem(message), blocksStart: true, autoSend: undefined };
  return { line: problem("The machine's answer about the conversation model was not understood"), blocksStart: false, autoSend: undefined };
}

function scopeKey(scope: SpeechScope): string {
  return JSON.stringify([scope.machineId, scope.sessionId]);
}

function excerpt(text: string): string {
  return text.length > MAX_STATUS_CHARS ? `${text.slice(0, MAX_STATUS_CHARS)}…` : text;
}

function pageVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible";
}

export function createConversation(context: PluginActivationContext, deps: ConversationDeps): Conversation {
  let active: ActiveConversation | undefined;
  const runs = new Set<string>();
  /** Dictate holds the microphone: the conversation's listener stays closed until it lets go. */
  let dictating = false;

  function describeError(error: unknown): string {
    return context.ui?.describeError(error) ?? (error instanceof Error ? error.message : String(error));
  }

  function agentRunning(scope: SpeechScope): boolean {
    return runs.has(scopeKey(scope)) || deps.boardStreaming(scope) === true;
  }

  /** The reader's last spoken language, else the model's, else the voice's. */
  function language(c: ActiveConversation): SpeechLanguage {
    const owner = [...c.turns].reverse().find((turn) => turn.role === "owner") ?? c.turns.at(-1);
    return owner === undefined ? deps.voiceLanguage() : speechLanguage(owner.text);
  }

  function runEndLine(c: ActiveConversation, outcome: SessionRunOutcome | undefined): string {
    const lang = language(c);
    if (outcome === "failed") return runFailedSentence(lang);
    return SPOKEN[lang].runEnded[outcome === "stopped" || outcome === "interrupted" ? outcome : "unknown"];
  }

  function step(c: ActiveConversation, event: ConversationEvent, payload: StepPayload = {}): void {
    if (active !== c) return;
    const before = c.situation.state;
    const { next, effect } = conversationStep({ ...c.situation, agentRunning: agentRunning(c.scope), canSend: c.composer.send !== undefined, duplex: deps.duplex() }, event);
    if (next === before && effect === "none") {
      syncMic(c);
      return;
    }
    c.note = undefined;
    if (next !== "failed") c.failure = undefined;
    c.situation = { ...c.situation, state: next };
    executors[effect](c, payload);
    syncMic(c);
    deps.redraw();
  }

  function stopSpeech(c: ActiveConversation): void {
    c.speechGeneration += 1;
    if (deps.player.isReading(c.scope, CONVERSATION_SOURCE)) deps.player.stopRequested();
  }

  function speak(c: ActiveConversation, text: string): void {
    c.speechGeneration += 1;
    const generation = c.speechGeneration;
    if (text.trim() === "") {
      queueMicrotask(() => { if (active === c && generation === c.speechGeneration) step(c, { kind: "playback-done" }); });
      return;
    }
    deps.player.read({
      scope: c.scope,
      source: CONVERSATION_SOURCE,
      words: () => Promise.resolve({ kind: "speak", text }),
      onEnd: (end) => {
        if (active !== c || generation !== c.speechGeneration) return;
        if (end.kind === "failed") step(c, { kind: "step-failed" }, { line: problem(end.line.text) });
        else step(c, { kind: "playback-done" });
      },
    });
  }

  /** A turn without words (an answer that only called a tool) is neither kept nor shown. */
  function addTurn(c: ActiveConversation, turn: ConversationTurn): void {
    if (turn.text.trim() === "") return;
    c.turns.push(turn);
    c.log.push({ kind: turn.role, text: turn.text });
  }

  function failSoon(c: ActiveConversation, line: ComposerStatusLine): void {
    queueMicrotask(() => { step(c, { kind: "step-failed" }, { line }); });
  }

  function askAux(c: ActiveConversation, operation: "conversation.brief" | "conversation.turn", utterance: string | undefined): void {
    c.aux?.abort();
    const call = context.callOperation;
    if (call === undefined) {
      failSoon(c, TRANSCRIPT_LINES["unsupported"] ?? NO_CWD_LINE);
      return;
    }
    if (c.cwd === undefined) {
      failSoon(c, NO_CWD_LINE);
      return;
    }
    const controller = new AbortController();
    c.aux = controller;
    const outcomes = [...c.outcomesInFlight, ...c.toolOutcomes];
    const input = {
      sessionId: c.scope.sessionId,
      cwd: c.cwd,
      turns: c.turns.slice(c.sinceReply).map((turn) => ({ role: turn.role, text: turn.text })),
      draft: c.composer.draft,
      ...(utterance === undefined ? {} : { utterance, sendMode: deps.sendMode(), toolOutcomes: outcomes }),
    };
    c.outcomesInFlight = utterance === undefined ? [] : outcomes;
    c.toolOutcomes = [];
    call(operation, input).then((answer) => {
      if (controller.signal.aborted) return;
      c.aux = undefined;
      c.outcomesInFlight = [];
      for (const { tool, line } of ignoredCalls(answer)) {
        c.log.push({ kind: "ignored", text: line });
        c.toolOutcomes.push(TOOL_OUTCOMES.ignored(tool, line));
      }
      const { event, payload } = answerEvent(answer, () => proposalPlacement(c.composer.draft, c.lastWritten));
      step(c, event, payload);
    }, (error: unknown) => {
      if (controller.signal.aborted) return;
      c.aux = undefined;
      c.outcomesInFlight = [];
      step(c, { kind: "step-failed" }, { line: problem(`Conversation failed: ${describeError(error)}`) });
    });
  }

  function speakAnswer(c: ActiveConversation, payload: StepPayload): void {
    const words = payload.answer?.speak ?? "";
    addTurn(c, { role: "voice", text: words });
    speak(c, words);
  }

  function writeProposal(c: ActiveConversation, words: string): void {
    c.composer.replaceDraft(words);
    c.lastWritten = words;
    c.log.push({ kind: "draft-written", text: words });
    c.situation = { ...c.situation, proposal: "in-draft" };
  }

  /** A refusal said aloud keeps the model's words of that answer to say first. */
  function refuseSend(c: ActiveConversation, refusal: SendRefusal, answer: StepPayload["answer"]): void {
    c.toolOutcomes.push(TOOL_OUTCOMES.refused(refusal.line));
    if (refusal.spoken === undefined) {
      step(c, { kind: "send-refused", spoken: false }, { line: refusal.line });
      return;
    }
    step(c, { kind: "send-refused", spoken: true }, { line: refusal.line, spoken: SPOKEN[language(c)][refusal.spoken], ...(answer === undefined ? {} : { answer }) });
  }

  /** `set_draft`: write the draft, or keep it out when the reader's own text is there; the model's words become its turn. */
  function placeProposal(c: ActiveConversation, payload: StepPayload): void {
    const words = payload.answer?.draft ?? "";
    c.proposal = words;
    if (payload.placement === "in-draft") writeProposal(c, words);
    else c.situation = { ...c.situation, proposal: "kept-out" };
    c.toolOutcomes.push(payload.placement === "in-draft" ? TOOL_OUTCOMES.written : TOOL_OUTCOMES.keptOut);
    addTurn(c, { role: "voice", text: payload.answer?.speak ?? "" });
  }

  /** Press Send for the draft on screen; `sent` is what that draft holds, for the preview and the status line. */
  function sendDraft(c: ActiveConversation, sent: string, payload: StepPayload): void {
    const send = c.composer.send;
    if (send === undefined) {
      c.toolOutcomes.push(TOOL_OUTCOMES.refused(NOT_SENT_LINE));
      failSoon(c, NOT_SENT_LINE);
      return;
    }
    send().then((result) => {
      if (result === "sent") step(c, { kind: "sent" }, { sent, ...(payload.answer === undefined ? {} : { answer: payload.answer }) });
      else refuseSend(c, SEND_REFUSALS[result] ?? { line: NOT_SENT_LINE }, payload.answer);
    }, (error: unknown) => {
      refuseSend(c, { line: problem(`The message was not sent: ${describeError(error)}`) }, payload.answer);
    });
  }

  /** The model's words, then Voice's own line. */
  function spokenWith(payload: StepPayload, ...lines: readonly string[]): string {
    return [payload.answer?.speak ?? "", ...lines].filter((line) => line.trim() !== "").join(" ");
  }

  const executors: Readonly<Record<ConversationEffect, (c: ActiveConversation, payload: StepPayload) => void>> = {
    brief: (c) => {
      c.sinceReply = c.turns.length;
      askAux(c, "conversation.brief", undefined);
    },
    "stop-playback": (c) => { stopSpeech(c); },
    "speak-run-end": (c, payload) => { speak(c, runEndLine(c, payload.outcome)); },
    "speak-answer": speakAnswer,
    propose: (c, payload) => {
      placeProposal(c, payload);
      speak(c, payload.placement === "in-draft" ? spokenWith(payload) : spokenWith(payload, SPOKEN[language(c)].draftKept));
    },
    "propose-and-send": (c, payload) => {
      placeProposal(c, payload);
      sendDraft(c, payload.answer?.draft ?? "", payload);
    },
    "propose-tap-send": (c, payload) => {
      placeProposal(c, payload);
      c.toolOutcomes.push(TOOL_OUTCOMES.noSend);
      speak(c, spokenWith(payload, SPOKEN[language(c)].tapSend));
    },
    "keep-out-not-sent": (c, payload) => {
      placeProposal(c, payload);
      c.log.push({ kind: "ignored", text: KEPT_OUT_NOT_SENT });
      c.toolOutcomes.push(TOOL_OUTCOMES.keptOutNotSent);
      speak(c, spokenWith(payload, SPOKEN[language(c)].draftKept, SPOKEN[language(c)].notSent));
    },
    "ask-aux": (c, payload) => {
      stopSpeech(c);
      const utterance = payload.utterance ?? "";
      askAux(c, "conversation.turn", utterance);
      addTurn(c, { role: "owner", text: utterance });
    },
    "write-kept-proposal": (c) => {
      if (c.proposal === undefined) return;
      writeProposal(c, c.proposal);
      c.toolOutcomes.push(TOOL_OUTCOMES.keptWritten);
    },
    "proposal-sent": (c) => {
      stopSpeech(c);
      c.proposal = undefined;
      c.situation = { ...c.situation, proposal: "none" };
    },
    send: (c, payload) => {
      addTurn(c, { role: "voice", text: payload.answer?.speak ?? "" });
      sendDraft(c, c.composer.draft, payload);
    },
    "say-sent": (c, payload) => {
      const sent = payload.sent ?? "";
      c.log.push({ kind: "sent", text: sent });
      c.toolOutcomes.push(TOOL_OUTCOMES.sent(sent));
      c.proposal = undefined;
      c.situation = { ...c.situation, proposal: "none" };
      speak(c, spokenWith(payload, SPOKEN[language(c)].sent));
      c.note = info(`Sent: ${excerpt(sent)}`);
    },
    "say-tap-send": (c, payload) => {
      addTurn(c, { role: "voice", text: payload.answer?.speak ?? "" });
      c.toolOutcomes.push(TOOL_OUTCOMES.noSend);
      speak(c, spokenWith(payload, SPOKEN[language(c)].tapSend));
    },
    "say-not-sent": (c, payload) => {
      speak(c, spokenWith(payload, payload.spoken ?? ""));
      c.note = payload.line;
    },
    "report-nothing": (c) => { c.note = NOTHING_LINE; },
    pause: (c) => {
      stopSpeech(c);
      c.aux?.abort();
    },
    "say-resumed": (c) => {
      c.micBroken = false;
      c.note = RESUMED_LINE;
    },
    end: (c) => {
      stopSpeech(c);
      c.aux?.abort();
      active = undefined;
      closeMic(c);
    },
    "report-failure": (c, payload) => {
      stopSpeech(c);
      c.aux?.abort();
      c.outcomesInFlight = [];
      if (payload.micFailed === true) c.micBroken = true;
      c.failure = payload.line ?? problem("Conversation stopped");
    },
    none: () => undefined,
  };

  function syncMic(c: ActiveConversation): void {
    const wanted = active === c && !dictating && micWanted(c.situation.state, deps.duplex(), c.micBroken);
    if (wanted && c.listener === undefined) openMic(c);
    else if (!wanted && c.listener !== undefined) closeMic(c);
  }

  function closeMic(c: ActiveConversation): void {
    c.micGeneration += 1;
    const listener = c.listener;
    c.listener = undefined;
    c.liveText = "";
    listener?.stop();
  }

  function micFailed(c: ActiveConversation, line: ComposerStatusLine): void {
    closeMic(c);
    step(c, { kind: "step-failed" }, { line, micFailed: true });
  }

  function openMic(c: ActiveConversation): void {
    c.micGeneration += 1;
    const generation = c.micGeneration;
    const current = (): boolean => active === c && generation === c.micGeneration;
    c.listenerOpenedAt = Date.now();
    c.liveText = "";
    c.listener = deps.listening.open({
      onInterim: (text) => {
        if (!current()) return;
        c.liveText = text;
        if (text !== "") step(c, { kind: "voice-heard" });
        deps.redraw();
      },
      onUtterance: (text) => {
        if (!current()) return;
        c.liveText = "";
        step(c, { kind: "utterance", spokenYes: isSpokenYes(text) }, { utterance: text });
      },
      onFailed: (message) => {
        if (current()) micFailed(c, problem(`Could not hear you: ${message}`));
      },
      onEnded: () => {
        if (!current()) return;
        if (Date.now() - c.listenerOpenedAt < QUICK_CLOSE_MS) {
          micFailed(c, CLOSED_LINE);
          return;
        }
        closeMic(c);
        syncMic(c);
        deps.redraw();
      },
    });
  }

  function statusLine(c: ActiveConversation): ComposerStatusLine {
    if (dictating && c.situation.state !== "failed" && micWanted(c.situation.state, deps.duplex(), c.micBroken)) return DICTATING_LINE;
    if (c.note !== undefined) return c.note;
    const heard = c.listener !== undefined && c.liveText !== "" ? info(`Listening… ${excerpt(c.liveText)}`) : undefined;
    switch (c.situation.state) {
      case "off": return info("Conversation ended");
      case "listening":
      case "waiting-for-agent":
        return heard ?? info("Listening…");
      case "briefing":
      case "thinking":
        return heard ?? info("Thinking…");
      case "speaking": return info("Speaking…");
      case "confirming":
        if (heard !== undefined) return heard;
        if (c.situation.proposal === "kept-out") return info("Your draft has your own text; Use pi's draft replaces it");
        return c.composer.send === undefined
          ? info("The draft is ready: edit it and tap Send")
          : info("The draft is ready: tap Send, or say \"send it\" (发送)");
      case "sending": return info("Sending…");
      case "paused": return info("Paused: the app went to the background");
      case "failed": return c.failure ?? problem("Conversation stopped");
    }
  }

  const onVisibilityChange = (): void => {
    if (active !== undefined) step(active, { kind: pageVisible() ? "page-visible" : "page-hidden" });
  };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibilityChange);

  function activeFor(scope: SpeechScope | undefined): ActiveConversation | undefined {
    return active !== undefined && sameScope(active.scope, scope) ? active : undefined;
  }

  return {
    offered: () => context.callOperation !== undefined && context.ui !== undefined && context.sessions !== undefined && deps.listening.unavailable() === undefined,
    isOn: (scope) => activeFor(scope) !== undefined,
    start: (composer, scope, cwd) => {
      deps.unlockSpeech();
      if (active !== undefined) step(active, { kind: "stop" });
      const c: ActiveConversation = {
        scope,
        cwd,
        composer,
        situation: { state: "off", proposal: "none", agentRunning: false, canSend: false, duplex: deps.duplex() },
        turns: [],
        log: [],
        sinceReply: 0,
        proposal: undefined,
        lastWritten: undefined,
        toolOutcomes: [],
        outcomesInFlight: [],
        failure: undefined,
        note: undefined,
        speechGeneration: 0,
        listener: undefined,
        listenerOpenedAt: 0,
        micBroken: false,
        liveText: "",
        micGeneration: 0,
        aux: undefined,
      };
      active = c;
      step(c, { kind: "start" });
    },
    end: (scope) => {
      const c = activeFor(scope);
      if (c !== undefined) step(c, { kind: "stop" });
    },
    log: (scope) => activeFor(scope)?.log,
    stopSpeaking: (scope) => {
      const c = activeFor(scope);
      if (c !== undefined) step(c, { kind: "stop-speaking" });
    },
    useProposal: (scope) => {
      const c = activeFor(scope);
      if (c !== undefined) step(c, { kind: "use-proposal" });
    },
    duplexChanged: () => {
      if (active !== undefined) syncMic(active);
    },
    controls: (scope) => {
      const c = activeFor(scope);
      return c === undefined ? undefined : { speaking: c.situation.state === "speaking", keptOut: c.situation.state === "confirming" && c.situation.proposal === "kept-out" };
    },
    dictationHoldsMic: (holds) => {
      if (dictating === holds) return;
      dictating = holds;
      if (active !== undefined) syncMic(active);
      deps.redraw();
    },
    status: (scope) => {
      const c = activeFor(scope);
      return c === undefined ? undefined : statusLine(c);
    },
    runStarted: (scope) => {
      runs.add(scopeKey(scope));
      const c = activeFor(scope);
      if (c !== undefined) step(c, { kind: "run-started" });
    },
    runEnded: (scope, outcome) => {
      runs.delete(scopeKey(scope));
      const c = activeFor(scope);
      if (c !== undefined) step(c, { kind: "run-ended", outcome }, { outcome });
    },
    sessionLeft: (scope) => {
      const c = activeFor(scope);
      if (c !== undefined) step(c, { kind: "stop" });
    },
    dispose: () => {
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibilityChange);
      if (active !== undefined) step(active, { kind: "stop" });
    },
  };
}
