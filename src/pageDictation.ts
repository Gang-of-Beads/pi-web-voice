import type { ComposerRuntimeContext, ComposerStatusLine, PluginPanelComposer } from "@gang-of-beads/pi-web-plugin-api/plugin-api";
import { isVoiceCaptureActive, type VoiceCaptureState } from "./lib/voiceCapture.js";
import type { SpeechScope } from "./lib/readAloudPlayer.js";

/** A host without composer controls can offer dictation on the Voice page, targeting the same session draft. */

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
