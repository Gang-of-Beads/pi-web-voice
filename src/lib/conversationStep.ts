import type { SessionRunOutcome } from "@gang-of-beads/pi-web-plugin-api/plugin-api";

/**
 * Conversation mode's decisions, as pure classifiers: where the conversation
 * goes on each event and what that does (`conversationStep`), whether the
 * microphone is open (`micWanted`), whether a proposal may replace the
 * draft (`proposalPlacement`), and whether words heard are a spoken yes
 * (`isSpokenYes`). Their executors are Records in
 * conversation.ts, so every branch is named here and nowhere else.
 */

export type ConversationState =
  | "off"
  /** Hearing the reader, the agent idle; nothing to say. */
  | "listening"
  /** Hearing the reader while a run of this session goes. */
  | "waiting-for-agent"
  /** The auxiliary model is putting the reply that just ended into words. */
  | "briefing"
  | "speaking"
  /** The auxiliary model is answering what the reader said. */
  | "thinking"
  /** A proposal is open: in the draft for the reader to send, or waiting to replace a draft that held other text. */
  | "confirming"
  /** The plugin pressed Send for the draft; waiting for the composer's answer. */
  | "sending"
  | "paused"
  | "failed";

/**
 * What the auxiliary model's answer does, from its checked tool calls
 * (server/conversation.ts `auxActions`): only speaks, writes the draft
 * (`set_draft`), sends it (`send_draft`), or writes it and sends it.
 */
export type AuxAction = "speak" | "propose" | "send" | "propose-and-send";

/** Draft: the model writes the draft and the reader sends it. Auto send: the model may also send it (`send_draft`). Per device. */
export type SendMode = "draft" | "auto";

/**
 * While the conversation speaks, per device: `auto-pause` closes the
 * microphone (no audio is sent) and opens it again when the speech ends or is
 * stopped; `barge-in` keeps it open, and the reader's first words stop the
 * speech and are heard.
 */
export type Duplex = "auto-pause" | "barge-in";

/** Where the open proposal is: none, written into the draft, or kept out because the draft held the reader's own text. */
export type ProposalPlace = "none" | "in-draft" | "kept-out";

export interface ConversationSituation {
  readonly state: ConversationState;
  readonly proposal: ProposalPlace;
  /** A run of this session is going, as far as this page knows. */
  readonly agentRunning: boolean;
  /** The composer can press Send for the plugin (`send()`; absent on older hosts). */
  readonly canSend: boolean;
  readonly duplex: Duplex;
}

export type ConversationEvent =
  /** "Start conversation" on the Voice page. */
  | { readonly kind: "start" }
  /** A run of this session started, from any device; in `confirming` it is the reader's Send. */
  | { readonly kind: "run-started" }
  | { readonly kind: "run-ended"; readonly outcome: SessionRunOutcome }
  /** `placement` is where the answer's draft would go now (`proposalPlacement`); `none` when it wrote none. */
  | { readonly kind: "aux-answered"; readonly action: AuxAction; readonly placement: ProposalPlace }
  /** The brief found no text reply to report. */
  | { readonly kind: "nothing-to-report" }
  /** The spoken answer ended. */
  | { readonly kind: "playback-done" }
  /** "Stop speaking" on the Voice page. */
  | { readonly kind: "stop-speaking" }
  /** The recogniser heard the reader's first words (interim text). */
  | { readonly kind: "voice-heard" }
  /** An utterance ended (a settled phrase, then silence); `spokenYes` is whether its words are a yes-phrase. */
  | { readonly kind: "utterance"; readonly spokenYes: boolean }
  /** "Use pi's draft" on the Voice page, for a proposal kept out of the reader's own draft. */
  | { readonly kind: "use-proposal" }
  /** The composer sent the draft (after a spoken yes or `send_draft`). */
  | { readonly kind: "sent" }
  /** The composer did not send it (left, empty, not stored, a command); the line says why, and `spoken` whether it is said aloud. */
  | { readonly kind: "send-refused"; readonly spoken: boolean }
  | { readonly kind: "page-hidden" }
  | { readonly kind: "page-visible" }
  /** The session was left, or the reader ended the conversation (End on the page). */
  | { readonly kind: "stop" }
  /** A step failed (listening, model, speech, transcript read, token); the line names it. */
  | { readonly kind: "step-failed" };

export type ConversationEffect =
  | "brief"
  | "stop-playback"
  | "speak-run-end"
  | "speak-answer"
  | "propose"
  | "propose-and-send"
  | "propose-tap-send"
  | "keep-out-not-sent"
  | "ask-aux"
  | "write-kept-proposal"
  | "proposal-sent"
  | "send"
  | "say-sent"
  | "say-tap-send"
  | "say-not-sent"
  | "report-nothing"
  | "pause"
  | "say-resumed"
  | "end"
  | "report-failure"
  | "none";

export interface ConversationStep {
  readonly next: ConversationState;
  readonly effect: ConversationEffect;
}

const STAY = (state: ConversationState): ConversationStep => ({ next: state, effect: "none" });

/** States in which an utterance that ends is a turn for the model (wherever MIC_OPEN lets the microphone be open; in speaking only under barge-in). */
const HEARING: readonly ConversationState[] = ["listening", "waiting-for-agent", "briefing", "thinking", "confirming", "failed", "speaking"];

/**
 * There is no Talk: the microphone is open whenever `micWanted` says so, and
 * an utterance that ends there is the reader's turn. A turn while the model
 * is still answering (or briefing) supersedes that answer.
 *
 * | State | Event | Next | Effect |
 * |---|---|---|---|
 * | off | start | briefing (agent idle) / waiting-for-agent (agent running) | brief / none |
 * | listening, waiting-for-agent | run-started | waiting-for-agent | stop-playback |
 * | confirming | run-started (the reader pressed Send) | waiting-for-agent | proposal-sent |
 * | listening, waiting-for-agent | run-ended completed | briefing | brief |
 * | waiting-for-agent | run-ended otherwise | speaking | speak-run-end (a fixed line, no model call) |
 * | briefing | aux-answered | speaking | speak-answer |
 * | briefing | nothing-to-report | listening | report-nothing |
 * | speaking | playback-done | after speech (`afterSpeech`) | none |
 * | speaking | stop-speaking | after speech | stop-playback |
 * | speaking, barge-in | voice-heard | after speech | stop-playback |
 * | confirming, proposal in the draft | utterance, a spoken yes | sending / speaking without `send()` | send / say-tap-send |
 * | listening, waiting-for-agent, briefing, thinking, confirming, failed, speaking | utterance | thinking | ask-aux (stops speech, supersedes an answer on its way) |
 * | confirming, proposal kept out | use-proposal | confirming | write-kept-proposal |
 * | sending | sent | waiting-for-agent | say-sent |
 * | sending | send-refused, said aloud (a command) | speaking | say-not-sent |
 * | sending | send-refused otherwise | failed | report-failure |
 * | thinking | aux-answered speak | speaking | speak-answer |
 * | thinking | aux-answered propose | confirming | propose (writes the draft, or keeps it out) |
 * | thinking | aux-answered send | sending / speaking without `send()` | send / say-tap-send |
 * | thinking | aux-answered propose-and-send, the draft free | sending / speaking without `send()` | propose-and-send / propose-tap-send |
 * | thinking | aux-answered propose-and-send, the reader's text in the draft | confirming | keep-out-not-sent |
 * | any but off, paused | page-hidden | paused | pause |
 * | paused | page-visible | waiting-for-agent (agent running) / listening | say-resumed |
 * | any but off | stop | off | end |
 * | any but off | step-failed | failed | report-failure |
 * | anything else | | unchanged | none |
 */
export function conversationStep(situation: ConversationSituation, event: ConversationEvent): ConversationStep {
  const { state } = situation;
  if (state === "off") {
    if (event.kind !== "start") return STAY(state);
    return situation.agentRunning ? { next: "waiting-for-agent", effect: "none" } : { next: "briefing", effect: "brief" };
  }
  switch (event.kind) {
    case "stop": return { next: "off", effect: "end" };
    case "step-failed": return { next: "failed", effect: "report-failure" };
    case "page-hidden": return state === "paused" ? STAY(state) : { next: "paused", effect: "pause" };
    case "page-visible":
      if (state !== "paused") return STAY(state);
      return { next: situation.agentRunning ? "waiting-for-agent" : "listening", effect: "say-resumed" };
    case "start": return STAY(state);
    case "run-started":
      if (state === "waiting-for-agent" || state === "listening") return { next: "waiting-for-agent", effect: "stop-playback" };
      return state === "confirming" ? { next: "waiting-for-agent", effect: "proposal-sent" } : STAY(state);
    case "run-ended":
      if (state !== "waiting-for-agent" && state !== "listening") return STAY(state);
      if (event.outcome === "completed") return { next: "briefing", effect: "brief" };
      return state === "waiting-for-agent" ? { next: "speaking", effect: "speak-run-end" } : STAY(state);
    case "aux-answered":
      if (state === "briefing") return { next: "speaking", effect: "speak-answer" };
      return state === "thinking" ? auxAnswered(situation, event.action, event.placement) : STAY(state);
    case "nothing-to-report":
      return state === "briefing" ? { next: "listening", effect: "report-nothing" } : STAY(state);
    case "playback-done":
      return state === "speaking" ? { next: afterSpeech(situation), effect: "none" } : STAY(state);
    case "stop-speaking":
      return state === "speaking" ? { next: afterSpeech(situation), effect: "stop-playback" } : STAY(state);
    case "voice-heard":
      return state === "speaking" && situation.duplex === "barge-in" ? { next: afterSpeech(situation), effect: "stop-playback" } : STAY(state);
    case "use-proposal":
      return state === "confirming" && situation.proposal === "kept-out" ? { next: "confirming", effect: "write-kept-proposal" } : STAY(state);
    case "sent":
      return state === "sending" ? { next: "waiting-for-agent", effect: "say-sent" } : STAY(state);
    case "send-refused":
      if (state !== "sending") return STAY(state);
      return event.spoken ? { next: "speaking", effect: "say-not-sent" } : { next: "failed", effect: "report-failure" };
    case "utterance":
      if (!HEARING.includes(state)) return STAY(state);
      if (event.spokenYes && state === "confirming" && situation.proposal === "in-draft") {
        return situation.canSend ? { next: "sending", effect: "send" } : { next: "speaking", effect: "say-tap-send" };
      }
      return { next: "thinking", effect: "ask-aux" };
  }
}

/** Speech that ended or was cut leaves an open proposal to confirm, else the reader is heard while a run goes or not. */
function afterSpeech(situation: ConversationSituation): ConversationState {
  if (situation.proposal !== "none") return "confirming";
  return situation.agentRunning ? "waiting-for-agent" : "listening";
}

/** A turn's answer: a draft follows the draft rule, and a send needs the composer's `send()` and never sends the reader's own text in place of the draft. */
function auxAnswered(situation: ConversationSituation, action: AuxAction, placement: ProposalPlace): ConversationStep {
  switch (action) {
    case "speak": return { next: "speaking", effect: "speak-answer" };
    case "propose": return { next: "confirming", effect: "propose" };
    case "send": return situation.canSend ? { next: "sending", effect: "send" } : { next: "speaking", effect: "say-tap-send" };
    case "propose-and-send":
      if (placement === "kept-out") return { next: "confirming", effect: "keep-out-not-sent" };
      return situation.canSend ? { next: "sending", effect: "propose-and-send" } : { next: "speaking", effect: "propose-tap-send" };
  }
}

/** Whether each state keeps the microphone open; while speaking it depends on the duplex. */
const MIC_OPEN: Readonly<Record<ConversationState, (duplex: Duplex) => boolean>> = {
  off: () => false,
  listening: () => true,
  "waiting-for-agent": () => true,
  briefing: () => true,
  speaking: (duplex) => duplex === "barge-in",
  thinking: () => true,
  confirming: () => true,
  sending: () => false,
  paused: () => false,
  failed: () => true,
};

/**
 * The microphone streams to the recogniser while the conversation is on,
 * except while it speaks in auto-pause, while it presses Send, while the page
 * is hidden, and after the microphone itself failed (`micBroken`: opening it
 * again would only fail again; End and Start, or the page coming back, try
 * afresh).
 */
export function micWanted(state: ConversationState, duplex: Duplex, micBroken: boolean): boolean {
  return !micBroken && MIC_OPEN[state](duplex);
}

/** The fixed yes-phrases a spoken send accepts, compared after `spokenPhrase`; nothing else sends. */
export const SPOKEN_YES_PHRASES: readonly string[] = ["发送", "发吧", "确认", "send", "send it", "yes send"];

/** Lowercase, punctuation dropped, spaces collapsed: "Yes, send." and "yes send" are one phrase. */
function spokenPhrase(text: string): string {
  return text.toLowerCase().replace(/[\p{P}\p{S}]/gu, " ").replace(/\s+/gu, " ").trim();
}

/** Whether the words are exactly one of the yes-phrases: checked here, never by the model. */
export function isSpokenYes(text: string): boolean {
  const phrase = spokenPhrase(text);
  return SPOKEN_YES_PHRASES.includes(phrase);
}

/**
 * A proposal replaces the draft only when the draft is empty or still the
 * plugin's previous proposal; the reader's own words are never overwritten.
 */
export function proposalPlacement(draft: string, previousProposal: string | undefined): Exclude<ProposalPlace, "none"> {
  return draft.trim() === "" || draft === previousProposal ? "in-draft" : "kept-out";
}
