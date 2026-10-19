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
  /** Mode on, the agent idle, waiting for Talk. */
  | "ready"
  | "waiting-for-agent"
  /** The auxiliary model is summarising the reply that just ended. */
  | "briefing"
  | "speaking"
  | "listening"
  /** The auxiliary model is answering what the reader said. */
  | "thinking"
  /** A proposal is open: in the draft for the reader to send, or waiting to replace a draft that held other text. */
  | "confirming"
  /** The plugin pressed Send for the draft after a spoken yes; waiting for the composer's answer. */
  | "sending"
  | "paused"
  | "failed";

/** What the auxiliary model meant by its answer; see the system prompt (server/conversation.ts). */
export type AuxIntent = "report" | "answer" | "propose" | "revise" | "cancel";

/** Where the open proposal is: none, written into the draft, or kept out because the draft held the reader's own text. */
export type ProposalPlace = "none" | "in-draft" | "kept-out";

export interface ConversationSituation {
  readonly state: ConversationState;
  /** Where a Talk that heard nothing goes back to. */
  readonly beforeListening: ConversationState;
  readonly proposal: ProposalPlace;
  /** A run of this session is going, as far as this page knows. */
  readonly agentRunning: boolean;
  /** The composer can press Send for the plugin (`send()`; absent on older hosts). */
  readonly canSend: boolean;
  /** Hands-free on this device: the microphone stays open while Voice speaks, and listens again after it. */
  readonly handsFree: boolean;
}

export type ConversationEvent =
  /** "Start conversation" in the Voice dialog. */
  | { readonly kind: "start" }
  /** A run of this session started, from any device; in `confirming` it is the reader's Send. */
  | { readonly kind: "run-started" }
  | { readonly kind: "run-ended"; readonly outcome: SessionRunOutcome }
  | { readonly kind: "aux-answered"; readonly intent: AuxIntent }
  /** The brief found no text reply to report. */
  | { readonly kind: "nothing-to-report" }
  /** The spoken answer ended, or speech was stopped. */
  | { readonly kind: "playback-done" }
  /** The Voice control, which is Talk in conversation mode. */
  | { readonly kind: "talk-tapped" }
  /** The microphone closed; `heard` is whether any words came of it, `spokenYes` whether they were a yes-phrase. */
  | { readonly kind: "utterance-final"; readonly heard: boolean; readonly spokenYes: boolean }
  /** Hands-free: the reader's voice was heard while Voice spoke (barge-in). */
  | { readonly kind: "voice-heard" }
  /** The composer sent the draft. */
  | { readonly kind: "sent" }
  /** The composer did not send it (left, empty, not stored); the line says why. */
  | { readonly kind: "send-refused" }
  | { readonly kind: "page-hidden" }
  | { readonly kind: "page-visible" }
  /** The session was left, or the reader ended the conversation. */
  | { readonly kind: "stop" }
  /** A step failed (dictation, model, speech, transcript read, token); the line names it. */
  | { readonly kind: "step-failed" };

export type ConversationEffect =
  | "brief"
  | "stop-playback"
  | "speak-run-end"
  | "speak-answer"
  | "cancel-proposal"
  | "propose"
  | "listen"
  | "finish-listening"
  | "ask-aux"
  | "write-kept-proposal"
  | "proposal-sent"
  | "send"
  | "say-sent"
  | "say-tap-send"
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

/**
 * `listen` stops any speech before the microphone opens (half-duplex: the
 * speaker never feeds the microphone). `micWanted` opens and closes the
 * microphone from the state, so no effect here touches it directly.
 *
 * | State | Event | Next | Effect |
 * |---|---|---|---|
 * | off | start | briefing (agent idle) / waiting-for-agent (agent running) | brief / none |
 * | waiting-for-agent, ready | run-started | waiting-for-agent | stop-playback |
 * | confirming | run-started (the reader pressed Send) | waiting-for-agent | proposal-sent |
 * | waiting-for-agent, ready | run-ended completed | briefing | brief |
 * | waiting-for-agent | run-ended otherwise | speaking | speak-run-end (a fixed line, no model call) |
 * | briefing | aux-answered | speaking | speak-answer |
 * | briefing | nothing-to-report | ready | report-nothing |
 * | speaking | playback-done | confirming (a proposal is open) / ready; hands-free: listening | none |
 * | speaking (hands-free) | voice-heard | listening | stop-playback (barge-in) |
 * | speaking, ready, waiting-for-agent, failed | talk-tapped | listening | listen |
 * | confirming, proposal in the draft | talk-tapped | listening | listen |
 * | confirming, proposal kept out | talk-tapped | confirming | write-kept-proposal |
 * | listening | talk-tapped | listening | finish-listening (the utterance ends) |
 * | listening | utterance-final, nothing heard | the state before listening (see `returnState`) | none |
 * | listening, after confirming with the proposal in the draft | utterance-final, a spoken yes | sending / speaking without `send()` | send / say-tap-send |
 * | listening | utterance-final, other words heard | thinking | ask-aux |
 * | sending | sent | waiting-for-agent | say-sent |
 * | sending | send-refused | failed | report-failure |
 * | thinking | aux-answered propose / revise | confirming | propose |
 * | thinking | aux-answered cancel | speaking | cancel-proposal |
 * | thinking | aux-answered report / answer | speaking | speak-answer |
 * | any but off, paused | page-hidden | paused | pause |
 * | paused | page-visible | waiting-for-agent (agent running) / ready | say-resumed |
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
      return { next: situation.agentRunning ? "waiting-for-agent" : "ready", effect: "say-resumed" };
    case "start": return STAY(state);
    case "run-started":
      if (state === "waiting-for-agent" || state === "ready") return { next: "waiting-for-agent", effect: "stop-playback" };
      return state === "confirming" ? { next: "waiting-for-agent", effect: "proposal-sent" } : STAY(state);
    case "run-ended":
      if (state !== "waiting-for-agent" && state !== "ready") return STAY(state);
      if (event.outcome === "completed") return { next: "briefing", effect: "brief" };
      return state === "waiting-for-agent" ? { next: "speaking", effect: "speak-run-end" } : STAY(state);
    case "aux-answered":
      if (state === "briefing") return { next: "speaking", effect: "speak-answer" };
      if (state !== "thinking") return STAY(state);
      if (event.intent === "propose" || event.intent === "revise") return { next: "confirming", effect: "propose" };
      return { next: "speaking", effect: event.intent === "cancel" ? "cancel-proposal" : "speak-answer" };
    case "nothing-to-report":
      return state === "briefing" ? { next: "ready", effect: "report-nothing" } : STAY(state);
    case "playback-done":
      if (state !== "speaking") return STAY(state);
      if (situation.handsFree) return { next: "listening", effect: "none" };
      return { next: situation.proposal === "none" ? "ready" : "confirming", effect: "none" };
    case "voice-heard":
      return state === "speaking" && situation.handsFree ? { next: "listening", effect: "stop-playback" } : STAY(state);
    case "sent":
      return state === "sending" ? { next: "waiting-for-agent", effect: "say-sent" } : STAY(state);
    case "send-refused":
      return state === "sending" ? { next: "failed", effect: "report-failure" } : STAY(state);
    case "talk-tapped": return talkTapped(situation);
    case "utterance-final":
      if (state !== "listening") return STAY(state);
      if (!event.heard) return { next: returnState(situation), effect: "none" };
      if (event.spokenYes && returnState(situation) === "confirming" && situation.proposal === "in-draft") {
        return situation.canSend ? { next: "sending", effect: "send" } : { next: "speaking", effect: "say-tap-send" };
      }
      return { next: "thinking", effect: "ask-aux" };
  }
}

/**
 * Where listening returns to when nothing was heard, and what a yes answers:
 * the state before it, except that a failure the tap cleared is `ready`, and
 * speech that Talk (or hands-free) cut is over, so it is `confirming` when a
 * proposal is open and `ready` otherwise.
 */
function returnState(situation: ConversationSituation): ConversationState {
  if (situation.beforeListening === "failed") return "ready";
  if (situation.beforeListening === "speaking") return situation.proposal === "none" ? "ready" : "confirming";
  return situation.beforeListening;
}

function talkTapped(situation: ConversationSituation): ConversationStep {
  switch (situation.state) {
    case "speaking":
    case "ready":
    case "waiting-for-agent":
    case "failed":
      return { next: "listening", effect: "listen" };
    case "confirming":
      return situation.proposal === "kept-out" ? { next: "confirming", effect: "write-kept-proposal" } : { next: "listening", effect: "listen" };
    case "listening":
      return { next: "listening", effect: "finish-listening" };
    default:
      return STAY(situation.state);
  }
}

/** The microphone is open while the conversation listens, and hands-free also while Voice speaks (for barge-in). */
export function micWanted(state: ConversationState, handsFree: boolean): boolean {
  return state === "listening" || (handsFree && state === "speaking");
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
