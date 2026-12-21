import type { ComposerRuntimeContext, ComposerStatusLine, PluginPanelComposer } from "@gang-of-beads/pi-web-plugin-api/plugin-api";
import { isVoiceCaptureActive, type VoiceCaptureState } from "./lib/voiceCapture.js";
import type { SpeechScope } from "./lib/readAloudPlayer.js";

/**
 * Dictation from the Voice page.
 *
 * Dictate is a control in PI WEB's composer. A frontend from a plugin draws the page without that
 * composer, so the control is drawn nowhere there, and PI WEB says so (`context.presents`). The
 * Voice page then offers the same dictation itself: one key, the same states on its own line, and
 * the words written into the session's draft through the page's composer, which is the draft such
 * a frontend shows in its own field.
 */

/**
 * Where one dictation writes and who draws its state: what a run needs of the composer control's
 * context, which the Voice page's composer answers as well.
 */
export type DictationTarget = Pick<ComposerRuntimeContext, "machineId" | "sessionId" | "draft" | "insertText" | "replaceDraft" | "requestUpdate" | "signal">;

/**
 * The Voice page's composer for the session it shows, as a dictation's target. `left` ends when the
 * reader leaves that session: the page's composer writes nothing from then on, so the run stops
 * listening instead of transcribing into nowhere.
 */
export function pageDictationTarget(scope: SpeechScope, composer: Pick<PluginPanelComposer, "draft" | "insertText" | "setDraft">, requestUpdate: () => void, left: AbortSignal): DictationTarget {
  return {
    machineId: scope.machineId,
    sessionId: scope.sessionId,
    get draft() { return composer.draft(); },
    insertText: (text) => { composer.insertText(text); },
    replaceDraft: (text) => { composer.setDraft(text); },
    requestUpdate,
    signal: left,
  };
}

/** The page's Dictate key and the line under it. */
export interface PageDictationView {
  readonly label: "Dictate" | "Stop dictating";
  /** Transcribing is the only state the key cannot be pressed in: it is busy with itself. */
  readonly disabled: boolean;
  readonly line: ComposerStatusLine | undefined;
}

export function pageDictationView(state: VoiceCaptureState, line: ComposerStatusLine | undefined): PageDictationView {
  return { label: isVoiceCaptureActive(state) ? "Stop dictating" : "Dictate", disabled: state.kind === "transcribing", line };
}

/** What the plugin answers the page about dictation. */
export interface PageDictation {
  /** Whether the page offers dictation itself: a service is configured and the page presents no composer control. */
  offered(): boolean;
  view(scope: SpeechScope): PageDictationView;
  toggle(target: DictationTarget): Promise<void>;
}
