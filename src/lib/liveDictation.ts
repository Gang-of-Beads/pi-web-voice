import type { SpeechStreamProtocol } from "./speechStreamProtocols.js";
import { SPEECH_SOCKET_CLIENTS, type SpeechSocketClient } from "./speechSocketClients.js";
import { SpeechTranscriptBuffer, SPEECH_DELTA_MODES } from "./speechTranscriptBuffer.js";
import { downsampleTo, floatToPcm16 } from "./pcmAudio.js";

/**
 * One live dictation: token, socket, microphone, and the text they produce.
 *
 * The audio goes from the page straight to the service, because putting a
 * relay in the path would add a hop to every syllable for nothing. What the
 * page does not hold is the account key: it asks this server for a
 * short-lived token first, so the credential it carries expires on its own.
 *
 * Everything the protocols disagree about - handshake, framing, event names,
 * whether a delta appends or replaces - is already decided elsewhere
 * (speechSocketClients.ts). This only sequences them.
 */
export interface LiveDictationDeps {
  /** Fetches a short-lived credential for the protocol's socket. */
  requestToken: () => Promise<{ token: string }>;
  openSocket: (url: string, protocols: readonly string[]) => WebSocket;
  /** Starts the microphone; resolves with a stop function. */
  captureAudio: (onSamples: (samples: Float32Array, sampleRate: number) => void) => Promise<() => void>;
  onText: (text: string) => void;
  onError: (message: string) => void;
  newRequestId: () => string;
  /**
   * Continuous listening (conversation mode): an utterance ends when a settled
   * phrase is followed by `endSilenceMs` with nothing more heard; its settled
   * text goes to `onUtterance` and the next utterance starts empty. Without
   * it, text only accumulates until `stop` (dictation).
   */
  utterances?: { readonly endSilenceMs: number; readonly onUtterance: (text: string) => void };
  /** The service closed the socket, or ended its turn, while still wanted; it must be opened again to go on. */
  onEnded?: () => void;
}

/** The sample rate Azure's conversation endpoint expects. */
export const AZURE_SAMPLE_RATE = SPEECH_SOCKET_CLIENTS["azure-speech"].sampleRate;

export class LiveDictation {
  private readonly deps: LiveDictationDeps;
  private readonly protocol: SpeechStreamProtocol;
  private readonly client: SpeechSocketClient;
  private socket: WebSocket | undefined;
  private stopCapture: (() => void) | undefined;
  private buffer: SpeechTranscriptBuffer;
  private requestId = "";
  /** Bumped by every start and stop, so a start still waiting for its token after a stop never opens a socket. */
  private generation = 0;
  private utteranceTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(deps: LiveDictationDeps, protocol: SpeechStreamProtocol = "azure-speech") {
    this.deps = deps;
    this.protocol = protocol;
    this.client = SPEECH_SOCKET_CLIENTS[protocol];
    this.buffer = new SpeechTranscriptBuffer(SPEECH_DELTA_MODES[protocol]);
  }

  /**
   * Closing is not immediate, and a socket that fails on the way down still has
   * its handlers attached. Without dropping them a dictation the user already
   * finished can put "The dictation connection failed." on screen afterwards,
   * beside a composer they are no longer dictating into.
   */
  private static closeQuietly(socket: WebSocket | undefined): void {
    if (socket === undefined) return;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    if (socket.readyState === WebSocket.CONNECTING) {
      socket.onopen = () => { socket.close(); };
      return;
    }
    socket.onopen = null;
    socket.close();
  }

  async start(socketUrl: string): Promise<void> {
    this.buffer = new SpeechTranscriptBuffer(SPEECH_DELTA_MODES[this.protocol]);
    this.generation += 1;
    const generation = this.generation;
    let credential: { token: string };
    try {
      credential = await this.deps.requestToken();
    } catch (error) {
      if (generation === this.generation) this.deps.onError(`Could not get a dictation token: ${messageOf(error)}`);
      return;
    }
    if (generation !== this.generation) return;

    this.requestId = this.deps.newRequestId();
    const handshake = this.client.handshake(socketUrl, credential.token, this.requestId);
    const socket = this.deps.openSocket(handshake.url, handshake.protocols);
    this.socket = socket;
    socket.onmessage = (event: MessageEvent<unknown>) => { this.receive(event.data); };
    socket.onerror = () => { this.deps.onError("The dictation connection failed."); };
    socket.onclose = () => { this.ended(socket); };
    socket.onopen = () => {
      const greeting = this.client.greeting(this.requestId);
      if (greeting !== undefined) socket.send(greeting);
      void this.beginCapture(socket);
    };
  }

  stop(): void {
    this.generation += 1;
    this.clearUtteranceTimer();
    this.stopCapture?.();
    this.stopCapture = undefined;
    const socket = this.socket;
    this.socket = undefined;
    // Saying the audio is over keeps the tail of a sentence: without it the
    // last words survive only if the service's own silence detection happened
    // to fire first, so stopping mid-sentence lost words.
    const farewell = this.client.farewell(this.requestId);
    if (socket?.readyState === WebSocket.OPEN && farewell !== undefined) {
      try {
        socket.send(farewell);
      } catch {
        // A socket that refuses the farewell is already gone; closing is all
        // that is left to do, and the words are lost either way.
      }
    }
    LiveDictation.closeQuietly(socket);
    // Only settled text survives a stop: a half-formed guess that happened to
    // be on screen is not something the speaker said.
    const settled = this.buffer.settledText();
    if (settled !== "") this.deps.onText(settled);
  }

  private async beginCapture(socket: WebSocket): Promise<void> {
    try {
      const stopCapture = await this.deps.captureAudio((samples, sampleRate) => {
        if (socket.readyState !== WebSocket.OPEN) return;
        const resampled = downsampleTo(samples, sampleRate, this.client.sampleRate);
        socket.send(this.client.audio(this.requestId, floatToPcm16(resampled)));
      });
      if (this.socket === socket) this.stopCapture = stopCapture;
      else stopCapture();
    } catch (error) {
      this.deps.onError(`Could not use the microphone: ${messageOf(error)}`);
      this.stop();
    }
  }

  private receive(data: unknown): void {
    const message = this.client.read(data);
    if (message.kind === "turn-ended") {
      const socket = this.socket;
      if (socket !== undefined) this.ended(socket);
      return;
    }
    if (message.kind === "none") return;
    const { event } = message;
    if (event.kind === "error") {
      this.deps.onError(event.message);
      return;
    }
    this.buffer.apply(event);
    this.deps.onText(this.buffer.text());
    const utterances = this.deps.utterances;
    if (utterances === undefined) return;
    this.clearUtteranceTimer();
    if (event.kind === "final") this.utteranceTimer = setTimeout(() => { this.endUtterance(); }, utterances.endSilenceMs);
  }

  /** A settled phrase was followed by silence: hand over what was settled and start the next utterance empty. */
  private endUtterance(): void {
    this.utteranceTimer = undefined;
    const text = this.buffer.settledText().trim();
    this.buffer = new SpeechTranscriptBuffer(SPEECH_DELTA_MODES[this.protocol]);
    this.deps.onText("");
    if (text !== "") this.deps.utterances?.onUtterance(text);
  }

  private clearUtteranceTimer(): void {
    if (this.utteranceTimer !== undefined) clearTimeout(this.utteranceTimer);
    this.utteranceTimer = undefined;
  }

  /** The service closed the socket (or ended its turn) while this dictation still had it. */
  private ended(socket: WebSocket): void {
    if (this.socket !== socket) return;
    if (this.utteranceTimer !== undefined) this.endUtterance();
    if (this.socket !== socket) return;
    this.stop();
    this.deps.onEnded?.();
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
