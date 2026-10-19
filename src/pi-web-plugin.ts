import type { ComposerRuntimeContext, PiWebPlugin, PluginSettings } from "@gang-of-beads/pi-web-plugin-api/plugin-api";
import { createBrowserVoiceRecorder } from "./lib/browserVoiceRecorder.js";
import { LiveDictation, type LiveDictationDeps } from "./lib/liveDictation.js";
import { captureMicrophoneSamples } from "./lib/microphoneSamples.js";
import { socketTokenRequester, speechTokenRequester } from "./lib/speechTokenRequest.js";
import { SPEECH_TOKEN_OPERATIONS } from "./lib/speechSocketClients.js";
import { VoiceController, type VoiceControllerCallbacks } from "./lib/voiceController.js";
import { draftWithDictation } from "./lib/dictationDraft.js";
import { isVoiceCaptureActive, type VoiceCaptureState } from "./lib/voiceCapture.js";
import { conversationEndSilenceMs, parseReadAloudSettings, parseVoiceSettings } from "./voiceSettings.js";
import { chooseDictationRoute, type DictationRoute } from "./lib/dictationRoute.js";
import type { ListeningCallbacks } from "./conversation.js";
import { createReadAloud } from "./readAloud.js";
import { dictationEnabled, dictationLabel, dictationOffered, dictationStatus } from "./composerVoice.js";
import type { PiWebSpeechToTextConfig } from "./lib/voiceConfig.js";

/**
 * Voice as a plugin.
 *
 * Everything dictation needs now arrives through published seams: the control
 * is a composer contribution, its live report is a composer status line, its
 * text lands through the same insert path the keyboard uses, and its
 * configuration is the plugin's own namespaced block rather than a pair of
 * keys the core contract had to name. Reading replies aloud (readAloud.ts)
 * adds the Voice control beside Dictate, a Read aloud button on replies, and
 * the Voice page in Go to, where conversation mode starts.
 */

/**
 * One dictation and the composer context it was started from. The context is
 * bound to the machine and session the composer showed at that click, so the
 * run's text and its status stay with that session when the composer moves on.
 * A run is found by its context's scope as the context reports it now: a
 * session that was still starting reports its real id once it has one, and
 * stays the same session.
 */
interface DictationRun {
  readonly composer: ComposerRuntimeContext;
  readonly controller: VoiceController;
  state: VoiceCaptureState;
}

function composerScopeKey(composer: Pick<ComposerRuntimeContext, "machineId" | "sessionId">): string {
  return JSON.stringify([composer.machineId ?? null, composer.sessionId ?? null]);
}

const CONVERSATION_RUNNING_REASON = "Not available during a conversation";

const plugin: PiWebPlugin = {
  apiVersion: 2,
  name: "Voice",
  activate: (context) => {
    let config: PiWebSpeechToTextConfig | undefined = parseVoiceSettings(context.settings);
    let readAloudSettings = parseReadAloudSettings(context.settings);
    let endSilenceMs = conversationEndSilenceMs(context.settings);
    const runs = new Set<DictationRun>();

    function runOf(composer: ComposerRuntimeContext): DictationRun | undefined {
      const key = composerScopeKey(composer);
      return [...runs].find((run) => composerScopeKey(run.composer) === key);
    }

    const unsubscribe = context.on?.("settings-changed", (event: { settings: PluginSettings }) => {
      config = parseVoiceSettings(event.settings);
      readAloudSettings = parseReadAloudSettings(event.settings);
      endSilenceMs = conversationEndSilenceMs(event.settings);
    });
    const callOperation = context.callOperation ?? (() => Promise.reject(new Error("This host does not offer plugin requests.")));
    const requestToken = speechTokenRequester(callOperation);

    function liveDictation(protocol: Extract<DictationRoute, { kind: "live" }>["protocol"], deps: Pick<LiveDictationDeps, "onText" | "onError" | "utterances" | "onEnded">): LiveDictation {
      return new LiveDictation({
        requestToken: socketTokenRequester(callOperation, SPEECH_TOKEN_OPERATIONS[protocol]),
        openSocket: (url, protocols) => new WebSocket(url, [...protocols]),
        captureAudio: captureMicrophoneSamples,
        newRequestId: () => crypto.randomUUID().replaceAll("-", ""),
        ...deps,
      }, protocol);
    }

    function createController(callbacks: VoiceControllerCallbacks): VoiceController {
      return new VoiceController({
        recorder: createBrowserVoiceRecorder(),
        requestToken,
        createLiveDictation: (onText, onError, protocol) => liveDictation(protocol, { onText, onError }),
      }, callbacks);
    }

    /** Conversation mode listens only through a live recogniser: every utterance must end by itself, with words to show as they come. */
    function cannotListenThrough(route: Exclude<DictationRoute, { kind: "live" }>): string {
      if (route.kind === "refused") return `Conversation listens through live transcription: ${route.reason}`;
      return "Conversation listens through live transcription; set plugins.voice.settings.endpoint and plugins.voice.settings.streaming.";
    }

    function listeningUnavailable(): string | undefined {
      const route = chooseDictationRoute(config);
      return route.kind === "live" ? undefined : cannotListenThrough(route);
    }

    function openListening(callbacks: ListeningCallbacks): { readonly stop: () => void } {
      // A conversation's microphone is the only recogniser: a dictation still running stops first, keeping what it heard.
      for (const run of runs) void run.controller.stop();
      const route = chooseDictationRoute(config);
      if (route.kind !== "live") {
        const reason = cannotListenThrough(route);
        queueMicrotask(() => { callbacks.onFailed(reason); });
        return { stop: () => undefined };
      }
      const live = liveDictation(route.protocol, {
        onText: callbacks.onInterim,
        onError: callbacks.onFailed,
        utterances: { endSilenceMs, onUtterance: callbacks.onUtterance },
        onEnded: callbacks.onEnded,
      });
      void live.start(route.socketUrl);
      return { stop: () => { live.stop(); } };
    }

    const readAloud = createReadAloud(context, {
      settings: () => readAloudSettings,
      requestToken,
      listening: { unavailable: listeningUnavailable, open: openListening },
    });

    function startRun(composer: ComposerRuntimeContext): DictationRun {
      const previous = runOf(composer);
      if (previous !== undefined) runs.delete(previous);
      let dictationBase: string | undefined;
      const run: DictationRun = {
        composer,
        state: { kind: "idle" },
        controller: createController({
          onState: (next) => {
            run.state = next;
            if (next.kind !== "listening") dictationBase = undefined;
            if (next.kind === "idle") runs.delete(run);
            composer.requestUpdate();
          },
          onTranscript: (text) => {
            dictationBase = undefined;
            composer.insertText(text);
          },
          onLiveTranscript: (text) => {
            dictationBase ??= composer.draft;
            composer.replaceDraft(draftWithDictation(dictationBase, text));
          },
        }),
      };
      composer.signal?.addEventListener("abort", () => { void run.controller.stop(); }, { once: true });
      runs.add(run);
      return run;
    }

    function runFor(composer: ComposerRuntimeContext): DictationRun {
      const current = runOf(composer);
      return current !== undefined && isVoiceCaptureActive(current.state) ? current : startRun(composer);
    }

    return {
      contributions: {
        composer: [{
          id: "dictate",
          slot: "trailing",
          title: "Dictate",
          icon: context.svg`<svg class="prompt-action-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="9" y="3" width="6" height="11" rx="3"></rect><path d="M5 11a7 7 0 0 0 14 0"></path><path d="M12 18v3"></path></svg>`,
          available: () => dictationOffered(config),
          enabled: (composer) => !readAloud.conversationRunning() && dictationEnabled(runOf(composer)?.state ?? { kind: "idle" }, composer),
          disabledReason: () => (readAloud.conversationRunning() ? CONVERSATION_RUNNING_REASON : undefined),
          status: (composer) => {
            const run = runOf(composer);
            return run === undefined ? undefined : dictationStatus(run.state);
          },
          run: async (composer) => {
            if (!dictationOffered(config) || composer.signal?.aborted === true) return;
            // A host that draws no disabled state still runs nothing beside a conversation.
            if (readAloud.conversationRunning()) {
              composer.notify(CONVERSATION_RUNNING_REASON, "info");
              return;
            }
            readAloud.micOpened();
            await runFor(composer).controller.toggle(config);
          },
        }, readAloud.composer],
        messageActions: [readAloud.messageAction],
        workspacePanels: [readAloud.page],
      },
      dispose: () => {
        unsubscribe?.();
        readAloud.dispose();
        for (const run of runs.values()) void run.controller.stop();
        runs.clear();
      },
    };
  },
};

export { dictationLabel };
export default plugin;
