import type { PiWebSpeechToTextConfig, WholeClipAuthorization } from "./voiceConfig.js";
import { chooseDictationRoute, type DictationRoute } from "./dictationRoute.js";
import type { SpeechCredential } from "./speechTokenRequest.js";
import type { SpeechStreamProtocol } from "./speechStreamProtocols.js";
import { isDictationConfigured, transcribeAudio, type TranscriptionResult } from "./speechToText.js";
import {
  advanceVoiceCapture,
  DEFAULT_VOICE_CAPTURE_CONFIG,
  isVoiceCaptureActive,
  toggleVoiceCapture,
  type VoiceCaptureConfig,
  type VoiceCaptureState,
} from "./voiceCapture.js";

/**
 * Ties the microphone, the tap/VAD state machine and transcription together.
 *
 * The browser pieces are injected rather than reached for directly, so the
 * sequencing — which is where this can go wrong — is testable without a
 * microphone: releasing the device when capture ends, not transcribing a
 * recording the user abandoned, and never leaving the button stuck in
 * "Listening…" when something fails.
 */

/** How long a failure stays visible before the control returns to idle. */
const ERROR_LINGER_MS = 8_000;

export interface VoiceRecorder {
  /** Begin capturing. Rejects if permission is refused or no device exists. */
  start(onFrame: (level: number, elapsedMs: number) => void): Promise<void>;
  /** Stop capturing and return what was recorded. */
  stop(): Promise<Blob>;
  /** Release the device without producing audio. */
  cancel(): void;
}

/**
 * A browser rejects `fetch` called with any receiver but the window, and
 * storing it on a dependency object turns every call into a method call on
 * that object.
 */
export function transcriberFetch(): typeof globalThis.fetch {
  return globalThis.fetch.bind(globalThis);
}

/** A live transcriber, injected so tests can speak without a microphone. */
export interface LiveDictationSession {
  start: (socketUrl: string) => Promise<void>;
  stop: () => void;
}

export interface VoiceControllerDeps {
  recorder: VoiceRecorder;
  createLiveDictation?: (onText: (text: string) => void, onError: (message: string) => void, protocol: SpeechStreamProtocol) => LiveDictationSession;
  /** Mints the short-lived token a whole-clip upload to Azure Speech carries. */
  requestToken?: () => Promise<SpeechCredential>;
  transcribe?: typeof transcribeAudio;
  fetch?: typeof globalThis.fetch;
  captureConfig?: VoiceCaptureConfig;
}

export interface VoiceControllerCallbacks {
  /** Called whenever the state changes, so the UI can re-render. */
  onState: (state: VoiceCaptureState) => void;
  /** Called with a finished transcript. The caller inserts it; it is never sent. */
  onTranscript: (text: string) => void;
  /**
   * Called with everything heard so far, repeatedly, while dictation runs.
   *
   * Each report supersedes the last, so a caller must replace the span it owns
   * rather than append. Sharing one callback with onTranscript is what made a
   * cumulative report accumulate on screen.
   */
  onLiveTranscript?: (text: string) => void;
}

export class VoiceController {
  private state: VoiceCaptureState = { kind: "idle" };
  /** Captured when listening starts, for an utterance that ends on its own. */
  private activeConfig: PiWebSpeechToTextConfig | undefined;
  private live: LiveDictationSession | undefined;
  /** The token the current whole-clip recording will be uploaded with, if its route needs one. */
  private bearerToken: string | undefined;
  private elapsedMs = 0;
  /** Bumped by each start and each transcription, so an awaited one that a cancel superseded gives up. */
  private captureAttempt = 0;

  constructor(
    private readonly deps: VoiceControllerDeps,
    private readonly callbacks: VoiceControllerCallbacks,
  ) {}

  getState(): VoiceCaptureState {
    return this.state;
  }

  /**
   * Handle a tap on the dictation control.
   *
   * Unconfigured installs never reach the microphone: the control should not be
   * shown at all, and this refuses as a second line of defence.
   */
  async toggle(config: PiWebSpeechToTextConfig | undefined): Promise<void> {
    if (!isDictationConfigured(config)) {
      this.setState({ kind: "unavailable", reason: "Dictation is not configured." });
      return;
    }

    const next = toggleVoiceCapture(this.state);
    if (next.kind === "listening" && !isVoiceCaptureActive(this.state)) {
      this.activeConfig = config;
      const route = chooseDictationRoute(config);
      await this.routeStarters[route.kind](route, config);
      return;
    }
    if (next.kind === "idle") {
      // Abandoned before saying anything: release the device, keep nothing.
      this.cancel();
      return;
    }
    if (next.kind === "transcribing") {
      // Live text is already in the composer, so stopping is the whole ending.
      if (this.live !== undefined) {
        this.closeLive();
        this.setState({ kind: "idle" });
        return;
      }
      await this.finish(config);
      return;
    }
    this.setState(next);
  }

  /**
   * Drop the capture and keep nothing: release the microphone, report idle. A
   * tap that abandons the dictation, a roll that heard nothing, a retired
   * failure and - because the text would be inserted into a composer that is
   * already gone - the composer's abort and the plugin's dispose all end here.
   * A start that a newer one superseded releases the recorder itself instead,
   * because by then the state this method would report is not that start's.
   */
  cancel(): void {
    this.captureAttempt += 1;
    this.closeLive();
    this.deps.recorder.cancel();
    if (this.state.kind !== "idle") this.setState({ kind: "idle" });
  }

  private readonly routeStarters: Readonly<Record<DictationRoute["kind"], (route: DictationRoute, config: PiWebSpeechToTextConfig) => Promise<void>>> = {
    live: async (route) => {
      if (route.kind === "live") await this.startLive(route.protocol, route.socketUrl);
    },
    "whole-clip": async (route, config) => {
      if (route.kind === "whole-clip") await this.startListening(config, route.authorization);
    },
    refused: (route) => {
      if (route.kind === "refused") this.setState({ kind: "unavailable", reason: route.reason });
      return Promise.resolve();
    },
    unconfigured: () => {
      this.setState({ kind: "unavailable", reason: "Dictation is not configured." });
      return Promise.resolve();
    },
  };

  private closeLive(): void {
    const live = this.live;
    if (live === undefined) return;
    this.live = undefined;
    live.stop();
  }

  private async startLive(protocol: SpeechStreamProtocol, socketUrl: string): Promise<void> {
    const create = this.deps.createLiveDictation;
    if (create === undefined) {
      this.setState({ kind: "unavailable", reason: "This page cannot stream dictation." });
      return;
    }

    this.captureAttempt += 1;
    const attempt = this.captureAttempt;
    this.elapsedMs = 0;
    this.setState({ kind: "listening" });
    this.live = create(
      (text) => { (this.callbacks.onLiveTranscript ?? this.callbacks.onTranscript)(text); },
      (message) => { if (attempt === this.captureAttempt) this.failLive(message); },
      protocol,
    );
    try {
      await this.live.start(socketUrl);
    } catch (error) {
      if (attempt === this.captureAttempt) this.failLive(`Live transcription failed: ${errorText(error)}`);
    }
  }

  private failLive(message: string): void {
    this.closeLive();
    this.setState({ kind: "error", message });
  }

  private async startListening(config: PiWebSpeechToTextConfig, authorization: WholeClipAuthorization): Promise<void> {
    this.captureAttempt += 1;
    const attempt = this.captureAttempt;
    this.elapsedMs = 0;
    this.bearerToken = undefined;
    this.setState({ kind: "listening" });
    if (authorization === "speech-token") {
      const token = await this.requestBearerToken();
      if (!this.isCurrentAttempt(attempt)) return;
      if (token.kind === "refused") {
        this.setState({ kind: "error", message: token.message });
        return;
      }
      this.bearerToken = token.token;
    }
    try {
      await this.deps.recorder.start((level, frameMs) => { this.onFrame(level, frameMs); });
    } catch (error) {
      if (!this.isCurrentAttempt(attempt)) return;
      // Permission is the common refusal and deserves its own wording; anything
      // else still surfaces rather than leaving the button mid-flight.
      this.setState(isPermissionError(error)
        ? { kind: "denied" }
        : { kind: "error", message: `Microphone unavailable: ${errorText(error)}` });
      return;
    }
    // A cancel or a newer start ended this attempt while the device opened, so
    // the recorder is released here rather than through cancel(), whose idle it
    // would now overwrite.
    if (!isVoiceCaptureActive(this.state)) this.deps.recorder.cancel();
  }

  private isCurrentAttempt(attempt: number): boolean {
    return attempt === this.captureAttempt && isVoiceCaptureActive(this.state);
  }

  /**
   * An upload to Azure Speech without a token is refused there with a bare
   * 401, so a token that cannot be had is reported with its reason and the
   * recording never starts.
   */
  private async requestBearerToken(): Promise<{ kind: "issued"; token: string } | { kind: "refused"; message: string }> {
    const request = this.deps.requestToken;
    if (request === undefined) return { kind: "refused", message: "Could not get a dictation token: this page cannot ask for one." };
    try {
      return { kind: "issued", token: (await request()).token };
    } catch (error) {
      return { kind: "refused", message: `Could not get a dictation token: ${errorText(error)}` };
    }
  }

  /** Fed by the recorder; drives the VAD rules. */
  private onFrame(level: number, frameMs: number): void {
    if (!isVoiceCaptureActive(this.state)) return;
    this.elapsedMs += frameMs;
    const next = advanceVoiceCapture(
      this.state,
      { level, elapsedMs: frameMs },
      this.elapsedMs,
      this.deps.captureConfig ?? DEFAULT_VOICE_CAPTURE_CONFIG,
    );
    if (next === this.state) return;

    if (next.kind === "transcribing") {
      // Speech ended on its own; the config was checked when capture started.
      void this.finish(this.activeConfig);
      return;
    }
    if (next.kind === "idle") {
      this.cancel();
      return;
    }
    this.setState(next);
  }

  private async finish(config: PiWebSpeechToTextConfig | undefined): Promise<void> {
    // Everything below awaits, and a cancel meanwhile means this attempt's
    // ending has already been reported: it must not resurrect a state, and its
    // text must not land in a composer that moved on.
    this.captureAttempt += 1;
    const attempt = this.captureAttempt;
    this.setState({ kind: "transcribing" });
    let audio: Blob;
    try {
      audio = await this.deps.recorder.stop();
    } catch (error) {
      if (attempt === this.captureAttempt) this.setState({ kind: "error", message: `Recording failed: ${errorText(error)}` });
      return;
    }
    // activeConfig is only ever a config the toggle already validated, so this
    // branch is defensive and no test reaches it.
    if (!isDictationConfigured(config)) {
      if (attempt === this.captureAttempt) this.setState({ kind: "unavailable", reason: "Dictation is not configured." });
      return;
    }

    const transcribe = this.deps.transcribe ?? transcribeAudio;
    const result: TranscriptionResult = await transcribe(audio, config, {
      fetch: this.deps.fetch ?? transcriberFetch(),
      ...(this.bearerToken === undefined ? {} : { bearerToken: this.bearerToken }),
    });
    if (attempt !== this.captureAttempt) return;
    if (!result.ok) {
      this.setState({ kind: "error", message: result.message });
      return;
    }
    // The caller decides what to do with the text. It is never auto-sent: the
    // user should read what was heard before it goes anywhere.
    this.callbacks.onTranscript(result.text);
    this.setState({ kind: "idle" });
  }

  private setState(state: VoiceCaptureState): void {
    this.state = state;
    this.callbacks.onState(state);
    // A failure is worth reading, not worth keeping: leaving it there made the
    // control look broken until the next tap, and a tap is exactly what clears
    // it anyway. Nothing acted on the message, so it retires by itself. Only a
    // failure does: `unavailable` carries a reason worth leaving up, and a slow
    // transcription is work in progress, not a notice to read. A service error
    // already closed its socket; closing again is cheap next to claiming idle
    // while a session still holds the microphone.
    if (state.kind === "error" || state.kind === "denied") {
      setTimeout(() => {
        // Nothing cancels this timer, so a newer state has to: an old failure
        // must not tear down a session that has come back since.
        if (this.state !== state) return;
        this.cancel();
      }, ERROR_LINGER_MS);
    }
  }
}

function isPermissionError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const name = "name" in error ? error.name : undefined;
  return name === "NotAllowedError" || name === "SecurityError";
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
