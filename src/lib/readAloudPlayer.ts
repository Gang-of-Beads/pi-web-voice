import type { ComposerStatusLine } from "@gang-of-beads/pi-web-plugin-api/plugin-api";
import { playbackStep, type PlaybackEffect, type PlaybackEvent, type PlaybackPresence } from "./playbackStep.js";
import { cutForSpeech, speakableText, speechChunks, speechLanguage } from "./speakableText.js";

/**
 * One reading at a time, for the whole page.
 *
 * A reading belongs to the session it was started for: its status line shows
 * in that session's composer only, and a run starting there or the reader
 * leaving it ends it. Every event goes through `playbackStep`, and each effect
 * has one executor here, so what stops speech is decided in one place.
 */

export interface SpeechScope {
  readonly machineId: string;
  readonly sessionId: string;
}

export function sameScope(left: SpeechScope | undefined, right: SpeechScope | undefined): boolean {
  return left !== undefined && right !== undefined && left.machineId === right.machineId && left.sessionId === right.sessionId;
}

/** What is read: the session's last reply (auto-read, Read the last reply), one message row, or conversation mode's spoken answer. */
export type ReadingSource = { readonly kind: "reply" } | { readonly kind: "message"; readonly messageId: string } | { readonly kind: "conversation" };

/** How a reading ended: read to its end (or to its status line), stopped by anything, or failed with the line the composer shows. */
export type ReadingEnd = { readonly kind: "finished" } | { readonly kind: "stopped" } | { readonly kind: "failed"; readonly line: ComposerStatusLine };

/** The words to read, or the status line that says why there are none. */
export type ReadingWords =
  | { readonly kind: "speak"; readonly text: string }
  | { readonly kind: "notice"; readonly line: ComposerStatusLine };

export interface ReadingRequest {
  readonly scope: SpeechScope;
  readonly source: ReadingSource;
  /** Asked once the previous reading has stopped. */
  readonly words: (signal: AbortSignal) => Promise<ReadingWords>;
  /** Redraw what shows this reading besides the composer (a message row). */
  readonly onChange?: () => void;
  /** Told once, when the reading is over. */
  readonly onEnd?: (end: ReadingEnd) => void;
}

/** Plays one synthesised piece; resolves when it ends or the signal aborts. */
export type PlayPiece = (signal: AbortSignal) => Promise<void>;

/** Synthesises one piece of text. */
export type Synthesize = (text: string, signal: AbortSignal) => Promise<PlayPiece>;

export interface SpeechEngine {
  /** Called inside the reader's tap, the moment a browser allows sound to start. */
  unlock(): void;
  /** Ready to speak one reading: Azure mints its token here. Rejects with words the reader can be told. */
  open(signal: AbortSignal): Promise<Synthesize>;
}

/** The browser refused to play without a tap (autoplay rules). */
export function isPlaybackBlocked(error: unknown): boolean {
  return typeof error === "object" && error !== null && "name" in error && error.name === "NotAllowedError";
}

/**
 * Speak pieces in order, fetching the next while the current one plays, so
 * the gap between pieces is the fetch the listener did not wait for.
 */
export async function speakPieces(pieces: readonly string[], synthesize: Synthesize, signal: AbortSignal): Promise<void> {
  const first = pieces[0];
  if (first === undefined) return;
  let next = synthesize(first, signal);
  for (let index = 0; index < pieces.length; index += 1) {
    const play = await next;
    if (signal.aborted) return;
    const following = pieces[index + 1];
    if (following !== undefined) {
      next = synthesize(following, signal);
      next.catch(() => undefined);
    }
    await play(signal);
    if (signal.aborted) return;
  }
}

type PlayerState =
  | { readonly kind: "idle" }
  | { readonly kind: "reading"; readonly request: ReadingRequest; readonly controller: AbortController }
  | { readonly kind: "notice"; readonly scope: SpeechScope; readonly line: ComposerStatusLine };

export interface ReadAloudPlayerDeps {
  readonly engine: () => SpeechEngine;
  readonly maxChars: () => number;
  /** Redraw what shows the reading. */
  readonly onChange: () => void;
  readonly describeError: (error: unknown) => string;
}

const READING_LINE: ComposerStatusLine = { text: "Reading the reply…", severity: "info" };
const BACKGROUND_STOPPED_LINE: ComposerStatusLine = { text: "Stopped: the app went to the background", severity: "info" };
const BLOCKED_LINE: ComposerStatusLine = { text: "Tap Read the last reply to allow speech on this device", severity: "problem" };
const NO_WORDS_LINE: ComposerStatusLine = { text: "This reply has no words to read", severity: "info" };
const STOPPED_LINE: ComposerStatusLine = { text: "Speech stopped", severity: "problem" };

interface StepPayload {
  readonly request?: ReadingRequest;
  readonly line?: ComposerStatusLine;
}

export class ReadAloudPlayer {
  private state: PlayerState = { kind: "idle" };

  constructor(private readonly deps: ReadAloudPlayerDeps) {}

  read(request: ReadingRequest): void {
    this.step({ kind: "newer-reply" }, { request });
  }

  runStarted(scope: SpeechScope): void {
    this.step({ kind: "run-started", playingSession: sameScope(this.scope(), scope) });
  }

  runStopped(scope: SpeechScope): void {
    this.step({ kind: "run-stopped", playingSession: sameScope(this.scope(), scope) });
  }

  sessionLeft(scope: SpeechScope): void {
    this.step({ kind: "session-left", playingSession: sameScope(this.scope(), scope) });
  }

  micOpened(): void {
    this.step({ kind: "mic-opened" });
  }

  stopRequested(): void {
    this.step({ kind: "stop-requested" });
  }

  pageHidden(): void {
    this.step({ kind: "page-hidden" });
  }

  /** A status line for a session that is not about playing (a run whose end could not be read). */
  notice(scope: SpeechScope, line: ComposerStatusLine): void {
    this.stop();
    this.setState({ kind: "notice", scope, line });
  }

  /** Whether a reading for this session (and this source, when given) is being prepared or played. */
  isReading(scope: SpeechScope | undefined, source?: ReadingSource): boolean {
    if (this.state.kind !== "reading" || !sameScope(this.state.request.scope, scope)) return false;
    return source === undefined || sameSource(this.state.request.source, source);
  }

  status(scope: SpeechScope | undefined): ComposerStatusLine | undefined {
    if (this.state.kind === "reading") return sameScope(this.state.request.scope, scope) ? READING_LINE : undefined;
    if (this.state.kind === "notice") return sameScope(this.state.scope, scope) ? this.state.line : undefined;
    return undefined;
  }

  dispose(): void {
    this.stop();
    this.state = { kind: "idle" };
  }

  private scope(): SpeechScope | undefined {
    if (this.state.kind === "reading") return this.state.request.scope;
    if (this.state.kind === "notice") return this.state.scope;
    return undefined;
  }

  private step(event: PlaybackEvent, payload: StepPayload = {}): void {
    const presence: PlaybackPresence = this.state.kind;
    this.effects[playbackStep(event, presence)](payload);
  }

  private readonly effects: Readonly<Record<PlaybackEffect, (payload: StepPayload) => void>> = {
    "stop-and-clear": () => {
      this.stop();
      this.setState({ kind: "idle" });
    },
    "replace-queue": (payload) => {
      this.stop();
      if (payload.request !== undefined) this.start(payload.request);
    },
    "pause-reported": () => { this.endWith(BACKGROUND_STOPPED_LINE); },
    "stop-and-report": (payload) => { this.endWith(payload.line ?? STOPPED_LINE); },
    ignore: () => undefined,
  };

  private endWith(line: ComposerStatusLine): void {
    const scope = this.scope();
    this.stop();
    this.setState(scope === undefined ? { kind: "idle" } : { kind: "notice", scope, line });
  }

  private stop(): void {
    if (this.state.kind === "reading") this.state.controller.abort();
  }

  private start(request: ReadingRequest): void {
    const controller = new AbortController();
    this.setState({ kind: "reading", request, controller });
    void this.perform(request, controller.signal);
  }

  private async perform(request: ReadingRequest, signal: AbortSignal): Promise<void> {
    const end = await this.play(request, signal);
    request.onEnd?.(signal.aborted ? { kind: "stopped" } : end);
  }

  private async play(request: ReadingRequest, signal: AbortSignal): Promise<ReadingEnd> {
    const finished: ReadingEnd = { kind: "finished" };
    let playing = false;
    try {
      const words = await request.words(signal);
      if (signal.aborted) return finished;
      if (words.kind === "notice") {
        this.setState({ kind: "notice", scope: request.scope, line: words.line });
        return finished;
      }
      const lang = speechLanguage(words.text);
      const pieces = speechChunks(cutForSpeech(speakableText(words.text, lang), this.deps.maxChars(), lang));
      if (pieces.length === 0) {
        this.setState({ kind: "notice", scope: request.scope, line: NO_WORDS_LINE });
        return finished;
      }
      const synthesize = await this.deps.engine().open(signal);
      if (signal.aborted) return finished;
      playing = true;
      await speakPieces(pieces, synthesize, signal);
      if (!signal.aborted) this.setState({ kind: "idle" });
      return finished;
    } catch (error) {
      if (signal.aborted) return finished;
      const line: ComposerStatusLine = isPlaybackBlocked(error)
        ? BLOCKED_LINE
        : { text: `${playing ? "Speech stopped" : "Cannot read aloud"}: ${this.deps.describeError(error)}`, severity: "problem" };
      this.step({ kind: "chunk-failed" }, { line });
      return { kind: "failed", line };
    }
  }

  private setState(next: PlayerState): void {
    const previous = this.state;
    this.state = next;
    if (previous.kind === "reading") previous.request.onChange?.();
    if (next.kind === "reading" && next !== previous) next.request.onChange?.();
    this.deps.onChange();
  }
}

function sameSource(left: ReadingSource, right: ReadingSource): boolean {
  return left.kind === "message" ? right.kind === "message" && left.messageId === right.messageId : right.kind === left.kind;
}
