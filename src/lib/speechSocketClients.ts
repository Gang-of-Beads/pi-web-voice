import { decodeAzureFrame, encodeAzureAudioFrame, encodeAzureTextFrame } from "./azureSpeechFrames.js";
import { decodeSpeechStreamEvent, type SpeechStreamEvent, type SpeechStreamProtocol } from "./speechStreamProtocols.js";
import { encodePcm16Base64, pcm16Bytes } from "./pcmAudio.js";

/**
 * What differs between the streaming services once a socket url is chosen:
 * how the page's short-lived token rides on the handshake (a browser cannot
 * set socket headers), the sample rate, how audio is framed, and how a message
 * reads. `LiveDictation` sequences token, socket and microphone the same way
 * for all of them.
 *
 * The OpenAI shapes follow the `openai` SDK's Realtime types (7.19:
 * `input_audio_buffer.append` with base64 24 kHz PCM16, the
 * `openai-insecure-api-key.` subprotocol for an `ek_` client secret,
 * `intent=transcription`). The Deepgram shapes (`bearer` subprotocol for a
 * granted token, `linear16` query, `CloseStream`) could not be checked
 * against anything on this machine; see the README.
 */
export interface SpeechSocketClient {
  /** The PCM16 sample rate the service is sent. */
  readonly sampleRate: number;
  /** The url and subprotocols that carry the token. */
  handshake(url: string, token: string, requestId: string): { readonly url: string; readonly protocols: readonly string[] };
  /** Sent once the socket opens, before any audio. */
  greeting(requestId: string): string | undefined;
  audio(requestId: string, samples: Int16Array): string | Uint8Array<ArrayBuffer>;
  /** Sent before closing: the audio is over, so the tail of a phrase is still recognised. */
  farewell(requestId: string): string | Uint8Array<ArrayBuffer> | undefined;
  read(data: unknown): SpeechSocketMessage;
}

/** One socket message: a transcript event, the service ending its turn (the socket must be opened again to go on), or nothing. */
export type SpeechSocketMessage =
  | { readonly kind: "event"; readonly event: SpeechStreamEvent }
  | { readonly kind: "turn-ended" }
  | { readonly kind: "none" };

const NOTHING: SpeechSocketMessage = { kind: "none" };

function eventMessage(event: SpeechStreamEvent | undefined): SpeechSocketMessage {
  return event === undefined ? NOTHING : { kind: "event", event };
}

function parseJson(data: unknown): unknown {
  if (typeof data !== "string") return undefined;
  try {
    return JSON.parse(data);
  } catch {
    return undefined;
  }
}

function joinQuery(url: string, query: string): string {
  return query === "" ? url : `${url}${url.includes("?") ? "&" : "?"}${query}`;
}

const azureSpeech: SpeechSocketClient = {
  sampleRate: 16_000,
  // The Bearer scheme's space MUST be percent-encoded: URLSearchParams
  // serialises a space as `+`, and Azure rejects that handshake with HTTP 400.
  // The base url may already carry a query (the configured language).
  handshake: (url, token, requestId) => ({
    url: joinQuery(url, `Authorization=${encodeURIComponent(`Bearer ${token}`)}&${new URLSearchParams({ "X-ConnectionId": requestId }).toString()}`),
    protocols: [],
  }),
  greeting: (requestId) => encodeAzureTextFrame("speech.config", requestId, { context: { system: { name: "pi-web" } } }),
  audio: (requestId, samples) => encodeAzureAudioFrame(requestId, pcm16Bytes(samples)),
  // An empty chunk is how the protocol says the utterance is over.
  farewell: (requestId) => encodeAzureAudioFrame(requestId, new Uint8Array(0)),
  read: (data) => {
    if (typeof data !== "string") return NOTHING;
    const frame = decodeAzureFrame(data);
    if (frame?.path === "turn.end") return { kind: "turn-ended" };
    if (frame?.body === undefined) return NOTHING;
    // The frame's path is what the decoder keys on, so it is put back in the
    // shape the protocol decoder expects rather than decoded twice.
    return eventMessage(decodeSpeechStreamEvent("azure-speech", { ...frame.body, Type: frame.path }));
  },
};

const openAiRealtime: SpeechSocketClient = {
  sampleRate: 24_000,
  // The session (transcription model, language, server VAD) is fixed when the
  // server half mints the client secret, so the socket only says what it is for.
  handshake: (url, token) => ({
    url: /[?&](intent|model|call_id)=/u.test(url) ? url : joinQuery(url, "intent=transcription"),
    protocols: ["realtime", `openai-insecure-api-key.${token}`],
  }),
  greeting: () => undefined,
  audio: (_requestId, samples) => JSON.stringify({ type: "input_audio_buffer.append", audio: encodePcm16Base64(samples) }),
  farewell: () => undefined,
  read: (data) => eventMessage(decodeSpeechStreamEvent("openai-realtime", parseJson(data))),
};

const deepgram: SpeechSocketClient = {
  sampleRate: 16_000,
  handshake: (url, token) => ({
    url: joinQuery(url, "encoding=linear16&sample_rate=16000&channels=1&interim_results=true"),
    protocols: ["bearer", token],
  }),
  greeting: () => undefined,
  audio: (_requestId, samples) => new Uint8Array(pcm16Bytes(samples)),
  farewell: () => JSON.stringify({ type: "CloseStream" }),
  read: (data) => eventMessage(decodeSpeechStreamEvent("deepgram", parseJson(data))),
};

export const SPEECH_SOCKET_CLIENTS: Readonly<Record<SpeechStreamProtocol, SpeechSocketClient>> = {
  "azure-speech": azureSpeech,
  "openai-realtime": openAiRealtime,
  deepgram,
};

/** The plugin operation that mints each protocol's token: Azure's ten-minute token, or a token the server half gets from the configured service. */
export const SPEECH_TOKEN_OPERATIONS: Readonly<Record<SpeechStreamProtocol, "speech.token" | "speech.streamToken">> = {
  "azure-speech": "speech.token",
  "openai-realtime": "speech.streamToken",
  deepgram: "speech.streamToken",
};
