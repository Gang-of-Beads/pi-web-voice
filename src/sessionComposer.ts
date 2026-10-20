import type { ComposerRuntimeContext, PluginPanelComposer, PluginPanelSendResult } from "@gang-of-beads/pi-web-plugin-api/plugin-api";
import type { SpeechScope } from "./lib/readAloudPlayer.js";

/**
 * The composer a conversation writes its draft into and presses Send on, for
 * one session. The conversation reaches the composer only through this file.
 *
 * It is the Voice page's `context.composer` for the session: it works whether
 * or not the composer is drawn (a phone shows the page full screen), and stays
 * valid while that session is on screen after the page closes. A host older
 * than `context.composer` gives the page none; then it is the contexts the
 * plugin's own Dictate control receives, so a session counts only after the
 * composer has drawn it.
 */
export interface SessionComposer {
  readonly draft: string;
  replaceDraft(text: string): void;
  /** Sends the draft on screen and its attachments; absent where the host cannot press Send for the plugin. */
  readonly send: (() => Promise<PluginPanelSendResult>) | undefined;
}

export interface SessionComposers {
  /** Every composer context the Dictate control receives (the older hosts' path). */
  note(composer: ComposerRuntimeContext): void;
  /** The Voice page's composer for the session it was drawn for. */
  notePage(scope: SpeechScope, composer: PluginPanelComposer): void;
  /** The composer of this session, always through its newest context; undefined until the page or the composer has shown the session. */
  forSession(scope: SpeechScope): SessionComposer | undefined;
  /**
   * On the older hosts' path, ask the composer to draw again: a control
   * context's draft is what the composer held when it drew, and the host does
   * not draw it per keystroke, so without this the draft rule could miss text
   * the reader typed since. A page composer's `draft()` is live.
   */
  redraw(): void;
}

function scopeKey(composer: Pick<ComposerRuntimeContext, "machineId" | "sessionId">): string | undefined {
  const { machineId, sessionId } = composer;
  return machineId === undefined || sessionId === undefined ? undefined : JSON.stringify([machineId, sessionId]);
}

export function createSessionComposers(): SessionComposers {
  const pages = new Map<string, PluginPanelComposer>();
  const newest = new Map<string, ComposerRuntimeContext>();
  let drawn: ComposerRuntimeContext | undefined;
  return {
    note: (composer) => {
      drawn = composer;
      const key = scopeKey(composer);
      if (key !== undefined && composer.signal?.aborted !== true) newest.set(key, composer);
    },
    notePage: (scope, composer) => {
      const key = scopeKey(scope);
      if (key !== undefined) pages.set(key, composer);
    },
    forSession: (scope) => {
      const key = scopeKey(scope);
      if (key === undefined) return undefined;
      if (pages.has(key)) {
        const page = (): PluginPanelComposer | undefined => pages.get(key);
        return {
          get draft() { return page()?.draft() ?? ""; },
          replaceDraft: (text) => { page()?.setDraft(text); },
          send: () => page()?.send() ?? Promise.resolve("left"),
        };
      }
      if (!newest.has(key)) return undefined;
      const current = (): ComposerRuntimeContext | undefined => newest.get(key);
      return {
        get draft() { return current()?.draft ?? ""; },
        replaceDraft: (text) => { current()?.replaceDraft(text); },
        get send() { return current()?.send; },
      };
    },
    redraw: () => { if (pages.size === 0) drawn?.requestUpdate(); },
  };
}
