import type { SessionRunAskedBy, SessionRunOutcome } from "@gang-of-beads/pi-web-plugin-api/plugin-api";

/**
 * The two decisions reading aloud makes, as pure classifiers: what an event
 * does to speech that is playing, and what a run that ended on screen should
 * say. Their executors are Records in the player, so every branch is named
 * here and nowhere else.
 */

/**
 * What can happen around speech. `playingSession` is whether the event is
 * about the session the current reading (or its status line) belongs to.
 */
export type PlaybackEvent =
  | { readonly kind: "run-started"; readonly playingSession: boolean }
  | { readonly kind: "run-stopped"; readonly playingSession: boolean }
  | { readonly kind: "newer-reply" }
  | { readonly kind: "mic-opened" }
  | { readonly kind: "stop-requested" }
  | { readonly kind: "session-left"; readonly playingSession: boolean }
  | { readonly kind: "page-hidden" }
  | { readonly kind: "chunk-failed" };

export type PlaybackEffect = "stop-and-clear" | "replace-queue" | "pause-reported" | "stop-and-report" | "ignore";

/** Whether speech is being prepared or played, a status line about the last reading stands, or neither. */
export type PlaybackPresence = "reading" | "notice" | "idle";

/**
 * `stop-and-clear` also takes down a standing status line.
 *
 * | Event | reading | notice | idle |
 * |---|---|---|---|
 * | a run starts on the playing session | stop-and-clear | stop-and-clear | ignore |
 * | the reader stops a run on the playing session | stop-and-clear | ignore | ignore |
 * | a newer reply (a later completed run, another row tapped) | replace-queue | replace-queue | replace-queue |
 * | the microphone opens (Dictate) | stop-and-clear | ignore | ignore |
 * | Voice tapped | stop-and-clear | stop-and-clear | ignore |
 * | the playing session is left | stop-and-clear | stop-and-clear | ignore |
 * | the page is hidden | pause-reported | ignore | ignore |
 * | a chunk failed to synthesise or play | stop-and-report | ignore | ignore |
 * | the same events about another session | ignore | ignore | ignore |
 */
export function playbackStep(event: PlaybackEvent, presence: PlaybackPresence): PlaybackEffect {
  if (event.kind === "newer-reply") return "replace-queue";
  if (presence === "idle") return "ignore";
  const reading = presence === "reading";
  switch (event.kind) {
    case "run-started":
    case "session-left":
      return event.playingSession ? "stop-and-clear" : "ignore";
    case "run-stopped":
      return reading && event.playingSession ? "stop-and-clear" : "ignore";
    case "stop-requested":
      return "stop-and-clear";
    case "mic-opened":
      return reading ? "stop-and-clear" : "ignore";
    case "page-hidden":
      return reading ? "pause-reported" : "ignore";
    case "chunk-failed":
      return reading ? "stop-and-report" : "ignore";
  }
}

/** What this device knows when a run on the session on screen ends. */
export interface RunEndSituation {
  readonly outcome: SessionRunOutcome;
  /** Absent on hosts older than the member: unknown. */
  readonly askedBy: SessionRunAskedBy | undefined;
  /** This device's "Read replies aloud". */
  readonly readReplies: boolean;
  readonly pageVisible: boolean;
}

export type RunEndReading = "read-reply" | "say-failed" | "report-unknown" | "silent";

/**
 * Only a visible page with "Read replies aloud" on speaks, and never for a run
 * another device asked for (`unknown` speaks: a terminal prompt, or a host
 * that cannot tell).
 *
 * | Outcome | Reading |
 * |---|---|
 * | completed | read-reply |
 * | failed | say-failed (one line) |
 * | unknown, or a value newer than this plugin | report-unknown (status line, nothing spoken) |
 * | stopped, interrupted | silent |
 */
export function runEndReading(situation: RunEndSituation): RunEndReading {
  if (!situation.readReplies || !situation.pageVisible || situation.askedBy === "another-device") return "silent";
  switch (situation.outcome) {
    case "completed": return "read-reply";
    case "failed": return "say-failed";
    case "stopped":
    case "interrupted": return "silent";
    default: return "report-unknown";
  }
}
