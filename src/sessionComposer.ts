import type { ComposerRuntimeContext } from "@gang-of-beads/pi-web-plugin-api/plugin-api";
import type { SpeechScope } from "./lib/readAloudPlayer.js";

/**
 * The composer a conversation writes its draft into and presses Send on, for
 * one session. The conversation reaches the composer only through this file.
 *
 * shortcut: the composer comes from the contexts the plugin's own Dictate
 * control receives, so a session counts only after the composer has drawn it,
 * and on a phone with the Voice page full screen `send()` answers "left". When
 * the host gives pages a composer for the session on screen, replace this
 * file's body with that.
 */
export interface SessionComposer {
  readonly draft: string;
  replaceDraft(text: string): void;
  /** Absent where the host cannot press Send for the plugin. */
  readonly send: ComposerRuntimeContext["send"];
}

export interface SessionComposers {
  /** Every composer context the Dictate control receives. */
  note(composer: ComposerRuntimeContext): void;
  /** The composer of this session, always through its newest context; undefined until the composer has shown the session. */
  forSession(scope: SpeechScope): SessionComposer | undefined;
  /**
   * Ask the composer to draw again: a context's draft is what the composer held
   * when it drew, and the host does not draw it per keystroke, so without this
   * the draft rule could miss text the reader typed since.
   */
  redraw(): void;
}

function scopeKey(composer: Pick<ComposerRuntimeContext, "machineId" | "sessionId">): string | undefined {
  const { machineId, sessionId } = composer;
  return machineId === undefined || sessionId === undefined ? undefined : JSON.stringify([machineId, sessionId]);
}

export function createSessionComposers(): SessionComposers {
  const newest = new Map<string, ComposerRuntimeContext>();
  let drawn: ComposerRuntimeContext | undefined;
  return {
    note: (composer) => {
      drawn = composer;
      const key = scopeKey(composer);
      if (key !== undefined && composer.signal?.aborted !== true) newest.set(key, composer);
    },
    forSession: (scope) => {
      const key = scopeKey(scope);
      if (key === undefined || !newest.has(key)) return undefined;
      const current = (): ComposerRuntimeContext | undefined => newest.get(key);
      return {
        get draft() { return current()?.draft ?? ""; },
        replaceDraft: (text) => { current()?.replaceDraft(text); },
        get send() { return current()?.send; },
      };
    },
    redraw: () => { drawn?.requestUpdate(); },
  };
}
