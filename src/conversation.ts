import type { ComposerRuntimeContext, ComposerStatusLine, ContributionPresentation, PluginActivationContext, SessionRunOutcome } from "@gang-of-beads/pi-web-plugin-api/plugin-api";
import { conversationStep, isSpokenYes, micWanted, proposalPlacement, type AuxAction, type ConversationEffect, type ConversationEvent, type ConversationSituation, type ProposalPlace, type SendMode } from "./lib/conversationStep.js";
import { sameScope, type ReadAloudPlayer, type ReadingSource, type SpeechScope } from "./lib/readAloudPlayer.js";
import { runFailedSentence, speechLanguage, type SpeechLanguage } from "./lib/speakableText.js";
import type { VoiceController, VoiceControllerCallbacks } from "./lib/voiceController.js";
import type { VoiceCaptureState } from "./lib/voiceCapture.js";
import type { PiWebSpeechToTextConfig } from "./lib/voiceConfig.js";
import { dictationStatus } from "./composerVoice.js";
import type { ConversationTurn } from "./server/conversation.js";

/**
 * Conversation mode, the page half: the auxiliary model reports the reply
 * that ended, the reader talks back with Talk (the Voice control), and the
 * model writes an instruction they agree on into the composer draft through
 * its `set_draft` tool, visible and editable. The reader sends it with Send,
 * or by saying a fixed yes-phrase after Talk; in Auto send the model may also
 * call `send_draft`. Either way the plugin presses Send for the draft on
 * screen (the composer's `send()`), and the host marks the message as sent
 * with Voice. The model's text is only spoken.
 *
 * One conversation per page, for the session on screen. Its turns and what it
 * wrote or sent (the Voice page's preview) live only in this page while the
 * mode is on: leaving the session or ending the mode drops them; closing the
 * Voice page does not. Every event goes through `conversationStep`; each
 * effect has one executor here.
 */

/** One entry of the Voice page's preview: what was said, and what Voice wrote into the draft or sent. */
export interface ConversationLogEntry {
  /** `ignored`: a tool call of the model's that Voice did not act on, and why. */
  readonly kind: "owner" | "voice" | "draft-written" | "sent" | "ignored";
  readonly text: string;
}

export interface Conversation {
  /** Whether this page can hold a conversation at all (the host's members and dictation to listen with). */
  offered(): boolean;
  isOn(scope: SpeechScope | undefined): boolean;
  start(composer: ComposerRuntimeContext, scope: SpeechScope, cwd: string | undefined): void;
  end(scope: SpeechScope | undefined): void;
  /** The preview of the conversation on this session, oldest first; undefined when none is on. */
  log(scope: SpeechScope | undefined): readonly ConversationLogEntry[] | undefined;
  /** The Voice control while the mode is on. */
  talk(composer: ComposerRuntimeContext): void;
  /** Keep the newest composer context for the conversation's session (its draft, its write paths). */
  noteComposer(composer: ComposerRuntimeContext): void;
  presentation(scope: SpeechScope | undefined): ContributionPresentation | undefined;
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
  readonly dictation: {
    readonly offered: () => boolean;
    readonly config: () => PiWebSpeechToTextConfig | undefined;
    readonly create: (callbacks: VoiceControllerCallbacks) => VoiceController;
  };
  /** This device's send mode where the machine offers it; read for each turn. */
  readonly sendMode: () => SendMode;
  /** Hands-free on this device (offered for its device class and switched on). */
  readonly handsFree: () => boolean;
  /** Whether a run of this session is going by the fleet board, when the page has heard; undefined when not known. */
  readonly boardStreaming: (scope: SpeechScope) => boolean | undefined;
  readonly redraw: () => void;
}

interface ActiveConversation {
  readonly scope: SpeechScope;
  readonly cwd: string | undefined;
  composer: ComposerRuntimeContext;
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
  failure: ComposerStatusLine | undefined;
  /** A one-step status note ("Resumed; tap Talk"). */
  note: ComposerStatusLine | undefined;
  speech: string | undefined;
  speechGeneration: number;
  listener: VoiceController | undefined;
  listenerState: VoiceCaptureState;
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
}

const CONVERSATION_SOURCE: ReadingSource = { kind: "conversation" };
const MAX_STATUS_CHARS = 60;

/** Lines Voice says itself, without the model. */
const SPOKEN: Readonly<Record<SpeechLanguage, {
  runEnded: Readonly<Record<"stopped" | "interrupted" | "unknown", string>>;
  draftKept: string;
  notSent: string;
  sent: string;
  tapSend: string;
}>> = {
  zh: {
    runEnded: { stopped: "这次运行被停止了。", interrupted: "这次运行被打断了。", unknown: "不知道这次运行是怎么结束的。" },
    draftKept: "你的草稿里已有内容，点 Voice 替换。",
    notSent: "所以没有发送。",
    sent: "已发送。",
    tapSend: "点发送按钮发送。",
  },
  en: {
    runEnded: { stopped: "The run was stopped.", interrupted: "The run was interrupted.", unknown: "Could not tell how the run ended." },
    draftKept: "Your draft already has text; tap Voice to replace it.",
    notSent: "So nothing was sent.",
    sent: "Sent.",
    tapSend: "Tap Send to send it.",
  },
};

function problem(text: string): ComposerStatusLine {
  return { text, severity: "problem" };
}

function info(text: string): ComposerStatusLine {
  return { text, severity: "info" };
}

const NO_GRANT_LINE = problem("Conversation needs a model granted to Voice in config");
const NO_CWD_LINE = problem("Cannot read this session's reply here");
const NOTHING_LINE = info("No reply to report yet; tap Talk to speak");
const RESUMED_LINE = info("Resumed; tap Talk");

/** What the composer's `send()` answered, when it did not send; a value newer than this plugin is "not sent". */
const SEND_REFUSALS: Readonly<Record<string, ComposerStatusLine>> = {
  left: problem("You left this session; nothing was sent"),
  empty: problem("The draft is empty; nothing was sent"),
  "not-stored": problem("This browser could not store the message; it is still in the composer"),
};
const NOT_SENT_LINE = problem("The message was not sent");

const REFUSALS: Readonly<Record<string, (model: string) => string>> = {
  "not-granted": (model) => `The model ${model} is not granted to Voice in config`,
  "unknown-model": (model) => `This machine does not know the model ${model}`,
  "no-auth": (model) => `The model ${model} has no login or key on this machine`,
  "not-ready": () => "This machine is still starting; try again",
  busy: () => "The model is busy with another Voice request; try again",
};

const TRANSCRIPT_LINES: Readonly<Record<string, ComposerStatusLine>> = {
  "not-ready": problem("This machine is still starting; try again"),
  unreadable: problem("This session's transcript cannot be read"),
  unsupported: problem("Conversation needs a newer PI WEB on this machine"),
};

const NOTHING_SAID_LINE = problem("The model's answer had nothing to say or do");

/** Why a tool call was not acted on (server/conversation.ts `IgnoredToolCall`), as the preview says it; a newer reason is shown as it came. */
const IGNORED_REASONS: Readonly<Record<string, string>> = {
  "bad-arguments": "its arguments were not usable",
  repeated: "it was called more than once in one answer",
  "send-before-draft": "it came before the draft it would send was written",
  "not-offered": "Voice did not offer it in this send mode",
  "unreadable-arguments": "its arguments could not be read",
};

const KEPT_OUT_NOT_SENT = "send_draft: not sent, because the draft holds text you typed.";

/** What Voice did with the model's last answer, as the next turn's context tells the model (server/conversation.ts `toolOutcomes`). */
const TOOL_OUTCOMES = {
  written: "set_draft: the draft was written.",
  keptOut: "set_draft: your draft was not written, because the composer holds the owner's own text; Voice told them to tap Voice to replace it with yours.",
  keptOutNotSent: "send_draft: nothing was sent, because the draft holds the owner's own text.",
  keptWritten: "The owner tapped Voice, and your draft was written.",
  noSend: "Nothing was sent: Voice cannot press Send here; the owner was told to tap Send.",
  sent: (text: string) => `Sent to the agent: ${text}`,
  refused: (line: ComposerStatusLine) => `Send refused: ${line.text}.`,
  ignored: (line: string) => `Tool call ignored: ${line}`,
};

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

/** The ignored tool calls of an answer, as preview lines. */
function ignoredLines(answer: unknown): string[] {
  const ignored = field(answer, "ignored");
  if (!Array.isArray(ignored)) return [];
  return ignored.map((entry: unknown) => {
    const tool = field(entry, "tool");
    const reason = field(entry, "reason");
    const why = typeof reason === "string" ? IGNORED_REASONS[reason] ?? reason : "no reason given";
    return `${typeof tool === "string" ? tool : "a tool"}: ${why}.`;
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
  return { line: problem("The machine's answer about Voice's model was not understood"), blocksStart: false, autoSend: undefined };
}

function scopeKey(scope: SpeechScope): string {
  return JSON.stringify([scope.machineId, scope.sessionId]);
}

function composerScope(composer: Pick<ComposerRuntimeContext, "machineId" | "sessionId">): SpeechScope | undefined {
  const { machineId, sessionId } = composer;
  return machineId === undefined || sessionId === undefined ? undefined : { machineId, sessionId };
}

function excerpt(text: string): string {
  return text.length > MAX_STATUS_CHARS ? `${text.slice(0, MAX_STATUS_CHARS)}…` : text;
}

function pageVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible";
}

export function createConversation(context: PluginActivationContext, deps: ConversationDeps): Conversation {
  const { svg } = context;
  let active: ActiveConversation | undefined;
  const runs = new Set<string>();

  const icons = {
    talk: svg`<svg class="prompt-action-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="9" y="3" width="6" height="11" rx="3"></rect><path d="M5 11a7 7 0 0 0 14 0"></path><path d="M12 18v3"></path></svg>`,
    stop: svg`<svg class="prompt-action-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="6" y="6" width="12" height="12" rx="2"></rect></svg>`,
  };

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
    const { next, effect } = conversationStep({ ...c.situation, agentRunning: agentRunning(c.scope), canSend: c.composer.send !== undefined, handsFree: deps.handsFree() }, event);
    if (next === before && effect === "none") {
      syncMic(c);
      return;
    }
    c.note = undefined;
    if (next !== "failed") c.failure = undefined;
    c.situation = { ...c.situation, state: next, beforeListening: next === "listening" && before !== "listening" ? before : c.situation.beforeListening };
    executors[effect](c, payload);
    syncMic(c);
    deps.redraw();
  }

  function stopSpeech(c: ActiveConversation): void {
    c.speechGeneration += 1;
    c.speech = undefined;
    if (deps.player.isReading(c.scope, CONVERSATION_SOURCE)) deps.player.voiceTapped();
  }

  function speak(c: ActiveConversation, text: string): void {
    c.speechGeneration += 1;
    const generation = c.speechGeneration;
    if (text.trim() === "") {
      c.speech = undefined;
      queueMicrotask(() => { if (active === c && generation === c.speechGeneration) step(c, { kind: "playback-done" }); });
      return;
    }
    c.speech = text;
    deps.player.read({
      scope: c.scope,
      source: CONVERSATION_SOURCE,
      words: () => Promise.resolve({ kind: "speak", text }),
      onEnd: (end) => {
        if (active !== c || generation !== c.speechGeneration) return;
        c.speech = undefined;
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
    const input = {
      sessionId: c.scope.sessionId,
      cwd: c.cwd,
      turns: c.turns.slice(c.sinceReply).map((turn) => ({ role: turn.role, text: turn.text })),
      draft: c.composer.draft,
      ...(utterance === undefined ? {} : { utterance, sendMode: deps.sendMode(), toolOutcomes: c.toolOutcomes }),
    };
    c.toolOutcomes = [];
    call(operation, input).then((answer) => {
      if (controller.signal.aborted) return;
      c.aux = undefined;
      for (const line of ignoredLines(answer)) {
        c.log.push({ kind: "ignored", text: line });
        c.toolOutcomes.push(TOOL_OUTCOMES.ignored(line));
      }
      const { event, payload } = answerEvent(answer, () => proposalPlacement(c.composer.draft, c.lastWritten));
      step(c, event, payload);
    }, (error: unknown) => {
      if (controller.signal.aborted) return;
      c.aux = undefined;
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

  function refuseSend(c: ActiveConversation, line: ComposerStatusLine): void {
    c.toolOutcomes.push(TOOL_OUTCOMES.refused(line));
    step(c, { kind: "send-refused" }, { line });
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
      else refuseSend(c, SEND_REFUSALS[result] ?? NOT_SENT_LINE);
    }, (error: unknown) => {
      refuseSend(c, problem(`The message was not sent: ${describeError(error)}`));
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
    listen: (c) => {
      stopSpeech(c);
      c.liveText = "";
    },
    "finish-listening": (c) => { void c.listener?.toggle(deps.dictation.config()); },
    "ask-aux": (c, payload) => {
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
      c.note = info(`Sent to the agent: ${excerpt(sent)}`);
    },
    "say-tap-send": (c, payload) => {
      addTurn(c, { role: "voice", text: payload.answer?.speak ?? "" });
      c.toolOutcomes.push(TOOL_OUTCOMES.noSend);
      speak(c, spokenWith(payload, SPOKEN[language(c)].tapSend));
    },
    "report-nothing": (c) => { c.note = NOTHING_LINE; },
    pause: (c) => {
      stopSpeech(c);
      c.aux?.abort();
    },
    "say-resumed": (c) => { c.note = RESUMED_LINE; },
    end: (c) => {
      stopSpeech(c);
      c.aux?.abort();
      active = undefined;
      closeMic(c);
    },
    "report-failure": (c, payload) => {
      stopSpeech(c);
      c.aux?.abort();
      c.failure = payload.line ?? problem("Conversation stopped");
    },
    none: () => undefined,
  };

  function syncMic(c: ActiveConversation): void {
    const wanted = active === c && micWanted(c.situation.state, deps.handsFree());
    if (wanted && c.listener === undefined) openMic(c);
    else if (!wanted && c.listener !== undefined) closeMic(c);
  }

  function closeMic(c: ActiveConversation): void {
    c.micGeneration += 1;
    const listener = c.listener;
    c.listener = undefined;
    c.listenerState = { kind: "idle" };
    listener?.cancel();
  }

  function openMic(c: ActiveConversation): void {
    c.micGeneration += 1;
    const generation = c.micGeneration;
    let heard = "";
    const listener = deps.dictation.create({
      onState: (state) => {
        if (generation !== c.micGeneration) return;
        c.listenerState = state;
        if (state.kind === "idle") {
          c.micGeneration += 1;
          c.listener = undefined;
          const words = heard.trim();
          step(c, { kind: "utterance-final", heard: words !== "", spokenYes: isSpokenYes(words) }, { utterance: words });
          return;
        }
        if (state.kind === "speaking") step(c, { kind: "voice-heard" });
        const line = dictationStatus(state);
        if (line?.severity === "problem") {
          closeMic(c);
          step(c, { kind: "step-failed" }, { line: problem(`Could not hear you: ${line.text}`) });
          return;
        }
        deps.redraw();
      },
      onTranscript: (text) => {
        if (generation === c.micGeneration) heard = heard === "" ? text : `${heard} ${text}`;
      },
      onLiveTranscript: (text) => {
        if (generation !== c.micGeneration) return;
        heard = text;
        c.liveText = text;
        step(c, { kind: "voice-heard" });
        deps.redraw();
      },
    });
    c.listener = listener;
    void listener.toggle(deps.dictation.config());
  }

  function statusLine(c: ActiveConversation): ComposerStatusLine {
    if (c.note !== undefined) return c.note;
    switch (c.situation.state) {
      case "off": return info("Conversation ended");
      case "ready": return info("Conversation: tap Talk to speak");
      case "waiting-for-agent": return info("Conversation: waiting for the agent's reply");
      case "briefing": return info("Conversation: summarising the reply…");
      case "speaking": return info(`Speaking: ${excerpt(c.speech ?? "")}`);
      case "listening":
        return info(c.listenerState.kind === "transcribing" ? "Transcribing what you said…" : `Listening… ${excerpt(c.liveText)}`.trimEnd());
      case "thinking": return info("Conversation: thinking…");
      case "confirming":
        if (c.situation.proposal === "kept-out") return info("Your draft already has text: tap Voice to replace it with the proposal");
        return c.composer.send === undefined
          ? info("The draft is ready: edit it, tap Send to send it, or tap Talk to change it")
          : info("The draft is ready: tap Send, or tap Talk and say \"send it\" (发送); tap Talk to change it");
      case "sending": return info("Sending the draft…");
      case "paused": return info("Paused: the app went to the background");
      case "failed": return c.failure ?? problem("Conversation stopped");
    }
  }

  function presentationOf(c: ActiveConversation): ContributionPresentation {
    if (c.situation.state === "listening") return { title: "Done talking", icon: icons.talk, pressed: true };
    if (c.speech !== undefined) return { title: "Stop speaking", icon: icons.stop, pressed: false };
    if (c.situation.state === "confirming" && c.situation.proposal === "kept-out") return { title: "Replace the draft", icon: icons.talk, pressed: false };
    return { title: "Talk", icon: icons.talk, pressed: false };
  }

  const onVisibilityChange = (): void => {
    if (active !== undefined) step(active, { kind: pageVisible() ? "page-visible" : "page-hidden" });
  };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibilityChange);

  function activeFor(scope: SpeechScope | undefined): ActiveConversation | undefined {
    return active !== undefined && sameScope(active.scope, scope) ? active : undefined;
  }

  return {
    offered: () => context.callOperation !== undefined && context.ui !== undefined && context.sessions !== undefined && deps.dictation.offered(),
    isOn: (scope) => activeFor(scope) !== undefined,
    start: (composer, scope, cwd) => {
      deps.unlockSpeech();
      if (active !== undefined) step(active, { kind: "stop" });
      const c: ActiveConversation = {
        scope,
        cwd,
        composer,
        situation: { state: "off", beforeListening: "ready", proposal: "none", agentRunning: false, canSend: false, handsFree: false },
        turns: [],
        log: [],
        sinceReply: 0,
        proposal: undefined,
        lastWritten: undefined,
        toolOutcomes: [],
        failure: undefined,
        note: undefined,
        speech: undefined,
        speechGeneration: 0,
        listener: undefined,
        listenerState: { kind: "idle" },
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
    talk: (composer) => {
      const c = activeFor(composerScope(composer));
      if (c === undefined) return;
      c.composer = composer;
      deps.unlockSpeech();
      step(c, { kind: "talk-tapped" });
    },
    noteComposer: (composer) => {
      const c = activeFor(composerScope(composer));
      if (c !== undefined && composer.signal?.aborted !== true) c.composer = composer;
    },
    presentation: (scope) => {
      const c = activeFor(scope);
      return c === undefined ? undefined : presentationOf(c);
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
