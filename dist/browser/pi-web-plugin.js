// src/lib/browserVoiceRecorder.ts
var FRAME_INTERVAL_MS = 100;
function createBrowserVoiceRecorder() {
  let stream;
  let recorder;
  let audioContext;
  let frameTimer;
  let chunks = [];
  const release = () => {
    if (frameTimer !== void 0) {
      window.clearInterval(frameTimer);
      frameTimer = void 0;
    }
    stream?.getTracks().forEach((track) => {
      track.stop();
    });
    stream = void 0;
    void audioContext?.close().catch(() => void 0);
    audioContext = void 0;
    recorder = void 0;
  };
  return {
    async start(onFrame) {
      chunks = [];
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      recorder = new MediaRecorder(stream);
      recorder.addEventListener("dataavailable", (event) => {
        if (event.data.size > 0) chunks.push(event.data);
      });
      recorder.start();
      audioContext = new AudioContext();
      const source = audioContext.createMediaStreamSource(stream);
      const analyser = audioContext.createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser);
      const samples = new Uint8Array(analyser.fftSize);
      frameTimer = window.setInterval(() => {
        analyser.getByteTimeDomainData(samples);
        onFrame(peakLevel(samples), FRAME_INTERVAL_MS);
      }, FRAME_INTERVAL_MS);
    },
    stop() {
      const active = recorder;
      if (active === void 0) {
        release();
        return Promise.resolve(new Blob([]));
      }
      return new Promise((resolve) => {
        active.addEventListener("stop", () => {
          const type = chunks[0]?.type ?? "audio/webm";
          const audio = new Blob(chunks, { type });
          release();
          resolve(audio);
        }, { once: true });
        active.stop();
      });
    },
    cancel() {
      chunks = [];
      if (recorder?.state === "recording") recorder.stop();
      release();
    }
  };
}
function peakLevel(samples) {
  let peak = 0;
  for (const sample of samples) {
    const amplitude = Math.abs(sample - 128) / 128;
    if (amplitude > peak) peak = amplitude;
  }
  return peak;
}

// src/lib/azureSpeechFrames.ts
function decodeAzureFrame(frame) {
  const separator = /\r?\n\r?\n/u.exec(frame);
  if (separator === null) return void 0;
  const headerBlock = frame.slice(0, separator.index);
  const body = frame.slice(separator.index + separator[0].length);
  let path;
  for (const line of headerBlock.split(/\r?\n/u)) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    if (line.slice(0, colon).trim().toLowerCase() === "path") path = line.slice(colon + 1).trim();
  }
  if (path === void 0 || path === "") return void 0;
  return { path, body: parseBody(body) };
}
function encodeAzureTextFrame(path, requestId, body) {
  const headers = [
    `Path:${path}`,
    `X-RequestId:${requestId}`,
    `X-Timestamp:${(/* @__PURE__ */ new Date()).toISOString()}`,
    "Content-Type:application/json"
  ].join("\r\n");
  return `${headers}\r
\r
${JSON.stringify(body)}`;
}
function encodeAzureAudioFrame(requestId, samples) {
  const headers = [
    "Path:audio",
    `X-RequestId:${requestId}`,
    `X-Timestamp:${(/* @__PURE__ */ new Date()).toISOString()}`,
    "Content-Type:audio/x-wav"
  ].join("\r\n");
  const headerBytes = new TextEncoder().encode(`${headers}\r
\r
`);
  const frame = new Uint8Array(new ArrayBuffer(2 + headerBytes.length + samples.length));
  frame[0] = headerBytes.length >> 8 & 255;
  frame[1] = headerBytes.length & 255;
  frame.set(headerBytes, 2);
  frame.set(samples, 2 + headerBytes.length);
  return frame;
}
function parseBody(body) {
  if (body.trim() === "") return void 0;
  try {
    const parsed = JSON.parse(body);
    if (typeof parsed !== "object" || parsed === null) return void 0;
    const record = {};
    for (const [key, value] of Object.entries(parsed)) record[key] = value;
    return record;
  } catch {
    return void 0;
  }
}

// src/lib/speechTranscriptBuffer.ts
var SPEECH_DELTA_MODES = {
  "openai-realtime": "append",
  deepgram: "replace",
  // Azure re-sends the whole phrase in each hypothesis, like Deepgram.
  "azure-speech": "replace"
};
var SpeechTranscriptBuffer = class {
  constructor(mode) {
    this.settled = "";
    this.pending = "";
    this.mode = mode;
  }
  apply(event) {
    if (event.kind === "delta") {
      this.pending = this.mode === "append" ? this.pending + event.text : event.text;
      return;
    }
    if (event.kind === "final") {
      this.settled = this.settled === "" ? event.text : `${this.settled} ${event.text}`;
      this.pending = "";
      return;
    }
  }
  /**
   * Everything on screen: settled text, then the guess still forming.
   *
   * An appending service sends its own leading spaces, so joining with another
   * one produces a double space mid-sentence.
   */
  text() {
    if (this.pending === "") return this.settled;
    if (this.settled === "") return this.pending;
    return /^\s/u.test(this.pending) ? this.settled + this.pending : `${this.settled} ${this.pending}`;
  }
  /** Only what the service committed to. */
  settledText() {
    return this.settled;
  }
};

// src/lib/speechStreamProtocols.ts
function decodeSpeechStreamEvent(protocol, message) {
  if (!isRecord(message)) return void 0;
  if (protocol === "openai-realtime") return decodeOpenAiRealtime(message);
  if (protocol === "azure-speech") return decodeAzureSpeech(message);
  return decodeDeepgram(message);
}
function decodeAzureSpeech(message) {
  const type = stringAt(message, "Type");
  if (type === "speech.hypothesis") {
    const text2 = stringAt(message, "Text");
    return text2 === void 0 || text2 === "" ? void 0 : { kind: "delta", text: text2 };
  }
  if (type !== "speech.phrase") return void 0;
  const status = stringAt(message, "RecognitionStatus");
  if (status === "Error") return { kind: "error", message: "Speech recognition reported an error." };
  if (status !== "Success") return void 0;
  const text = stringAt(message, "DisplayText");
  return text === void 0 || text === "" ? void 0 : { kind: "final", text };
}
function decodeOpenAiRealtime(message) {
  const type = stringAt(message, "type");
  if (type === "conversation.item.input_audio_transcription.delta") {
    const text = stringAt(message, "delta");
    return text === void 0 || text === "" ? void 0 : { kind: "delta", text };
  }
  if (type === "conversation.item.input_audio_transcription.completed") {
    const text = stringAt(message, "transcript");
    return text === void 0 ? void 0 : { kind: "final", text };
  }
  if (type === "error" || type === "conversation.item.input_audio_transcription.failed") {
    const error = message["error"];
    const detail = isRecord(error) ? stringAt(error, "message") : void 0;
    return { kind: "error", message: detail ?? "Transcription failed." };
  }
  return void 0;
}
function decodeDeepgram(message) {
  if (stringAt(message, "type") !== "Results") return void 0;
  const channel = message["channel"];
  if (!isRecord(channel)) return void 0;
  const alternatives = channel["alternatives"];
  if (!Array.isArray(alternatives)) return void 0;
  const first = alternatives.at(0);
  const text = isRecord(first) ? stringAt(first, "transcript") : void 0;
  if (text === void 0 || text === "") return void 0;
  return message["is_final"] === true ? { kind: "final", text } : { kind: "delta", text };
}
function stringAt(record, key) {
  const value = record[key];
  return typeof value === "string" ? value : void 0;
}
function isRecord(value) {
  return typeof value === "object" && value !== null;
}
var BROWSER_RECOGNISER_REASON = "The browser's own recogniser is not supported; set streaming.protocol to azure-speech, openai-realtime or deepgram.";
function joinQuery(url, query) {
  return query === "" ? url : `${url}${url.includes("?") ? "&" : "?"}${query}`;
}
function withQuery(url, entries) {
  return joinQuery(url, entries.flatMap(([key, value]) => value === void 0 || value.trim() === "" ? [] : [`${key}=${encodeURIComponent(value.trim())}`]).join("&"));
}
var SOCKET_URLS = {
  "azure-speech": (url, _config, language) => withQuery(url, [["language", language]]),
  "openai-realtime": (url) => url,
  deepgram: (url, config, language) => withQuery(url, [["model", config.model], ["language", language]])
};
function resolveSpeechStreaming(config, languageHint) {
  if (config === void 0) return { kind: "unavailable", reason: "Live transcription is not configured." };
  if (config.protocol === "browser") return { kind: "unavailable", reason: BROWSER_RECOGNISER_REASON };
  const url = config.url?.trim();
  if (url === void 0 || url === "") {
    return { kind: "unavailable", reason: "Streaming transcription needs a socket url." };
  }
  return {
    kind: "socket",
    protocol: config.protocol,
    url: SOCKET_URLS[config.protocol](url, config, config.language ?? languageHint),
    deltaMode: SPEECH_DELTA_MODES[config.protocol]
  };
}

// src/lib/pcmAudio.ts
function floatToPcm16(samples) {
  const out = new Int16Array(samples.length);
  for (let index = 0; index < samples.length; index += 1) {
    const sample = Math.max(-1, Math.min(1, samples[index] ?? 0));
    out[index] = sample < 0 ? Math.round(sample * 32768) : Math.round(sample * 32767);
  }
  return out;
}
function downsampleTo(samples, fromRate, toRate) {
  if (fromRate === toRate) return samples;
  if (fromRate < toRate) throw new Error(`Cannot upsample audio from ${String(fromRate)} to ${String(toRate)}`);
  const ratio = fromRate / toRate;
  const length = Math.floor(samples.length / ratio);
  const out = new Float32Array(length);
  for (let index = 0; index < length; index += 1) {
    out[index] = samples[Math.floor(index * ratio)] ?? 0;
  }
  return out;
}
function pcm16Bytes(samples) {
  return new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
}
function encodePcm16Base64(samples) {
  if (samples.length === 0) return "";
  const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

// src/lib/speechSocketClients.ts
var NOTHING = { kind: "none" };
function eventMessage(event) {
  return event === void 0 ? NOTHING : { kind: "event", event };
}
function parseJson(data) {
  if (typeof data !== "string") return void 0;
  try {
    return JSON.parse(data);
  } catch {
    return void 0;
  }
}
var azureSpeech = {
  sampleRate: 16e3,
  // The Bearer scheme's space MUST be percent-encoded: URLSearchParams
  // serialises a space as `+`, and Azure rejects that handshake with HTTP 400.
  // The base url may already carry a query (the configured language).
  handshake: (url, token, requestId) => ({
    url: joinQuery(url, `Authorization=${encodeURIComponent(`Bearer ${token}`)}&${new URLSearchParams({ "X-ConnectionId": requestId }).toString()}`),
    protocols: []
  }),
  greeting: (requestId) => encodeAzureTextFrame("speech.config", requestId, { context: { system: { name: "pi-web" } } }),
  audio: (requestId, samples) => encodeAzureAudioFrame(requestId, pcm16Bytes(samples)),
  // An empty chunk is how the protocol says the utterance is over.
  farewell: (requestId) => encodeAzureAudioFrame(requestId, new Uint8Array(0)),
  read: (data) => {
    if (typeof data !== "string") return NOTHING;
    const frame = decodeAzureFrame(data);
    if (frame?.path === "turn.end") return { kind: "turn-ended" };
    if (frame?.body === void 0) return NOTHING;
    return eventMessage(decodeSpeechStreamEvent("azure-speech", { ...frame.body, Type: frame.path }));
  }
};
var openAiRealtime = {
  sampleRate: 24e3,
  // The session (transcription model, language, server VAD) is fixed when the
  // server half mints the client secret, so the socket only says what it is for.
  handshake: (url, token) => ({
    url: /[?&](intent|model|call_id)=/u.test(url) ? url : joinQuery(url, "intent=transcription"),
    protocols: ["realtime", `openai-insecure-api-key.${token}`]
  }),
  greeting: () => void 0,
  audio: (_requestId, samples) => JSON.stringify({ type: "input_audio_buffer.append", audio: encodePcm16Base64(samples) }),
  farewell: () => void 0,
  read: (data) => eventMessage(decodeSpeechStreamEvent("openai-realtime", parseJson(data)))
};
var DEEPGRAM_SAMPLE_RATE = 16e3;
var deepgram = {
  sampleRate: DEEPGRAM_SAMPLE_RATE,
  handshake: (url, token) => ({
    url: joinQuery(url, `encoding=linear16&sample_rate=${String(DEEPGRAM_SAMPLE_RATE)}&channels=1&interim_results=true`),
    protocols: ["bearer", token]
  }),
  greeting: () => void 0,
  audio: (_requestId, samples) => new Uint8Array(pcm16Bytes(samples)),
  farewell: () => JSON.stringify({ type: "CloseStream" }),
  read: (data) => eventMessage(decodeSpeechStreamEvent("deepgram", parseJson(data)))
};
var SPEECH_SOCKET_CLIENTS = {
  "azure-speech": azureSpeech,
  "openai-realtime": openAiRealtime,
  deepgram
};
var SPEECH_TOKEN_OPERATIONS = {
  "azure-speech": "speech.token",
  "openai-realtime": "speech.stream-token",
  deepgram: "speech.stream-token"
};

// src/lib/liveDictation.ts
var LiveDictation = class _LiveDictation {
  constructor(deps, protocol = "azure-speech") {
    this.requestId = "";
    /** Bumped by every start and stop, so a start still waiting for its token after a stop never opens a socket. */
    this.generation = 0;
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
  static closeQuietly(socket) {
    if (socket === void 0) return;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    if (socket.readyState === WebSocket.CONNECTING) {
      socket.onopen = () => {
        socket.close();
      };
      return;
    }
    socket.onopen = null;
    socket.close();
  }
  async start(socketUrl) {
    this.buffer = new SpeechTranscriptBuffer(SPEECH_DELTA_MODES[this.protocol]);
    this.generation += 1;
    const generation = this.generation;
    let credential;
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
    socket.onmessage = (event) => {
      this.receive(event.data);
    };
    socket.onerror = () => {
      this.deps.onError("The dictation connection failed.");
    };
    socket.onclose = () => {
      this.ended(socket);
    };
    socket.onopen = () => {
      const greeting = this.client.greeting(this.requestId);
      if (greeting !== void 0) socket.send(greeting);
      void this.beginCapture(socket);
    };
  }
  stop() {
    this.generation += 1;
    this.clearUtteranceTimer();
    this.stopCapture?.();
    this.stopCapture = void 0;
    const socket = this.socket;
    this.socket = void 0;
    const farewell = this.client.farewell(this.requestId);
    if (socket?.readyState === WebSocket.OPEN && farewell !== void 0) {
      try {
        socket.send(farewell);
      } catch {
      }
    }
    _LiveDictation.closeQuietly(socket);
    const settled = this.buffer.settledText();
    if (settled !== "") this.deps.onText(settled);
  }
  async beginCapture(socket) {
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
  receive(data) {
    const message = this.client.read(data);
    if (message.kind === "turn-ended") {
      const socket = this.socket;
      if (socket !== void 0) this.ended(socket);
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
    if (utterances === void 0) return;
    this.clearUtteranceTimer();
    if (event.kind === "final") this.utteranceTimer = setTimeout(() => {
      this.endUtterance();
    }, utterances.endSilenceMs);
  }
  /** A settled phrase was followed by silence: hand over what was settled and start the next utterance empty. */
  endUtterance() {
    this.utteranceTimer = void 0;
    const text = this.buffer.settledText().trim();
    this.buffer = new SpeechTranscriptBuffer(SPEECH_DELTA_MODES[this.protocol]);
    this.deps.onText("");
    if (text !== "") this.deps.utterances?.onUtterance(text);
  }
  clearUtteranceTimer() {
    if (this.utteranceTimer !== void 0) clearTimeout(this.utteranceTimer);
    this.utteranceTimer = void 0;
  }
  /** The service closed the socket (or ended its turn) while this dictation still had it. */
  ended(socket) {
    if (this.socket !== socket) return;
    if (this.utteranceTimer !== void 0) this.endUtterance();
    if (this.socket !== socket) return;
    this.stop();
    this.deps.onEnded?.();
  }
};
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

// src/lib/microphoneSamples.ts
var WORKLET_SOURCE = `
class SampleTap extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0]?.[0];
    if (channel && channel.length > 0) this.port.postMessage(new Float32Array(channel));
    return true;
  }
}
registerProcessor("sample-tap", SampleTap);
`;
async function captureMicrophoneSamples(onSamples) {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  const context = new AudioContext();
  const moduleUrl = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: "text/javascript" }));
  try {
    await context.audioWorklet.addModule(moduleUrl);
  } finally {
    URL.revokeObjectURL(moduleUrl);
  }
  const source = context.createMediaStreamSource(stream);
  const tap = new AudioWorkletNode(context, "sample-tap");
  tap.port.onmessage = (event) => {
    onSamples(event.data, context.sampleRate);
  };
  source.connect(tap);
  return () => {
    tap.port.onmessage = null;
    tap.disconnect();
    source.disconnect();
    for (const track of stream.getTracks()) track.stop();
    void context.close();
  };
}

// src/lib/speechTokenRequest.ts
function speechTokenRequester(callOperation) {
  return async () => parseSpeechCredential(await callOperation("speech.token"));
}
function parseSpeechCredential(value) {
  const { token, record } = parseTokenRecord(value, "Azure Speech is not configured on this machine.");
  const region = record["region"];
  if (typeof region !== "string" || region === "") throw new Error("The speech token response carried no region.");
  return { token, region };
}
function parseTokenRecord(value, unconfigured) {
  if (typeof value !== "object" || value === null) throw new Error("The speech token response was not an object.");
  const record = { ...value };
  const reason = record["reason"];
  if (record["configured"] === false) throw new Error(typeof reason === "string" && reason !== "" ? reason : unconfigured);
  const token = record["token"];
  if (typeof token !== "string" || token === "") throw new Error("The speech token response carried no token.");
  return { token, record };
}
function socketTokenRequester(callOperation, operation) {
  return async () => ({ token: parseTokenRecord(await callOperation(operation), "Live transcription is not configured on this machine.").token });
}

// src/lib/speechToText.ts
function isDictationConfigured(config) {
  return config !== void 0 && config.endpoint.trim() !== "";
}
async function transcribeAudio(audio, config, deps) {
  if (!isDictationConfigured(config)) return { ok: false, message: "Dictation is not configured." };
  if (audio.size === 0) return { ok: false, message: "Nothing was recorded." };
  const body = new FormData();
  body.append("file", audio, "speech.webm");
  if (config.model !== void 0 && config.model !== "") body.append("model", config.model);
  if (config.language !== void 0 && config.language !== "") body.append("language", config.language);
  let response;
  try {
    response = await deps.fetch(config.endpoint, {
      method: "POST",
      body,
      ...deps.bearerToken === void 0 ? {} : { headers: { Authorization: `Bearer ${deps.bearerToken}` } },
      ...deps.signal === void 0 ? {} : { signal: deps.signal }
    });
  } catch (error) {
    return { ok: false, message: `Could not reach the transcription service: ${errorText(error)}` };
  }
  if (!response.ok) {
    return { ok: false, message: `Transcription failed (${String(response.status)}).` };
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    return { ok: false, message: "The transcription service returned a response that could not be read." };
  }
  const text = extractTranscript(payload);
  if (text === void 0) return { ok: false, message: "The transcription service returned no text." };
  const trimmed = text.trim();
  if (trimmed === "") return { ok: false, message: "No speech was recognised." };
  return { ok: true, text: trimmed };
}
function extractTranscript(payload) {
  if (typeof payload === "string") return payload;
  const record = asRecord(payload);
  if (record === void 0) return void 0;
  for (const key of ["text", "transcript", "transcription"]) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  const segments = record["segments"];
  if (!Array.isArray(segments)) return void 0;
  const joined = segments.map((segment) => asRecord(segment)?.["text"]).filter((value) => typeof value === "string").join(" ");
  return joined.trim() === "" ? void 0 : joined;
}
function asRecord(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return void 0;
  const result = {};
  for (const [key, entry] of Object.entries(value)) result[key] = entry;
  return result;
}
function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

// src/lib/dictationRoute.ts
function chooseDictationRoute(config) {
  if (!isDictationConfigured(config)) return { kind: "unconfigured" };
  if (config.streaming === void 0) return { kind: "whole-clip", authorization: config.authorization ?? "none" };
  const plan = resolveSpeechStreaming(config.streaming, config.language);
  return plan.kind === "socket" ? { kind: "live", protocol: plan.protocol, socketUrl: plan.url } : { kind: "refused", reason: plan.reason };
}

// src/lib/voiceCapture.ts
var DEFAULT_VOICE_CAPTURE_CONFIG = {
  // Long enough to survive a breath between clauses, short enough that the
  // transcript does not lag the speaker.
  trailingSilenceMs: 900,
  speechThreshold: 0.02,
  maxUtteranceMs: 12e4
};
function advanceVoiceCapture(state, frame, elapsedTotalMs, config = DEFAULT_VOICE_CAPTURE_CONFIG) {
  if (state.kind !== "listening" && state.kind !== "speaking" && state.kind !== "trailing") return state;
  if (elapsedTotalMs >= config.maxUtteranceMs) {
    return state.kind === "listening" ? { kind: "idle" } : { kind: "transcribing" };
  }
  const isSpeech = frame.level >= config.speechThreshold;
  if (state.kind === "listening") {
    return isSpeech ? { kind: "speaking" } : state;
  }
  if (state.kind === "speaking") {
    return isSpeech ? state : { kind: "trailing", silenceMs: frame.elapsedMs };
  }
  if (isSpeech) return { kind: "speaking" };
  const silenceMs = state.silenceMs + frame.elapsedMs;
  return silenceMs >= config.trailingSilenceMs ? { kind: "transcribing" } : { kind: "trailing", silenceMs };
}
function toggleVoiceCapture(state) {
  switch (state.kind) {
    case "idle":
    case "denied":
    case "error":
      return { kind: "listening" };
    case "listening":
      return { kind: "idle" };
    case "speaking":
    case "trailing":
      return { kind: "transcribing" };
    case "transcribing":
    case "unavailable":
      return state;
  }
}
function isVoiceCaptureActive(state) {
  return state.kind === "listening" || state.kind === "speaking" || state.kind === "trailing";
}
function voiceCaptureLabel(state, options) {
  switch (state.kind) {
    case "idle":
      return options?.streaming === true ? "Dictate live" : "Dictate";
    case "listening":
      return "Listening\u2026";
    case "speaking":
      return "Listening\u2026";
    case "trailing":
      return "Listening\u2026";
    case "transcribing":
      return "Transcribing\u2026";
    case "denied":
      return "Microphone permission denied";
    case "unavailable":
      return state.reason;
    case "error":
      return state.message;
  }
}

// src/lib/voiceController.ts
var ERROR_LINGER_MS = 8e3;
function transcriberFetch() {
  return globalThis.fetch.bind(globalThis);
}
var VoiceController = class {
  constructor(deps, callbacks) {
    this.deps = deps;
    this.callbacks = callbacks;
    this.state = { kind: "idle" };
    this.elapsedMs = 0;
    /** Bumped by each start and each transcription, so an awaited one that a cancel superseded gives up. */
    this.captureAttempt = 0;
    this.routeStarters = {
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
      }
    };
  }
  getState() {
    return this.state;
  }
  /**
   * Handle a tap on the dictation control.
   *
   * Unconfigured installs never reach the microphone: the control should not be
   * shown at all, and this refuses as a second line of defence.
   */
  async toggle(config) {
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
      this.cancel();
      return;
    }
    if (next.kind === "transcribing") {
      if (this.live !== void 0) {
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
  cancel() {
    this.captureAttempt += 1;
    this.closeLive();
    this.deps.recorder.cancel();
    if (this.state.kind !== "idle") this.setState({ kind: "idle" });
  }
  closeLive() {
    const live = this.live;
    if (live === void 0) return;
    this.live = void 0;
    live.stop();
  }
  async startLive(protocol, socketUrl) {
    const create = this.deps.createLiveDictation;
    if (create === void 0) {
      this.setState({ kind: "unavailable", reason: "This page cannot stream dictation." });
      return;
    }
    this.captureAttempt += 1;
    const attempt = this.captureAttempt;
    this.elapsedMs = 0;
    this.setState({ kind: "listening" });
    this.live = create(
      (text) => {
        (this.callbacks.onLiveTranscript ?? this.callbacks.onTranscript)(text);
      },
      (message) => {
        if (attempt === this.captureAttempt) this.failLive(message);
      },
      protocol
    );
    try {
      await this.live.start(socketUrl);
    } catch (error) {
      if (attempt === this.captureAttempt) this.failLive(`Live transcription failed: ${errorText2(error)}`);
    }
  }
  failLive(message) {
    this.closeLive();
    this.setState({ kind: "error", message });
  }
  async startListening(config, authorization) {
    this.captureAttempt += 1;
    const attempt = this.captureAttempt;
    this.elapsedMs = 0;
    this.bearerToken = void 0;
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
      await this.deps.recorder.start((level, frameMs) => {
        this.onFrame(level, frameMs);
      });
    } catch (error) {
      if (!this.isCurrentAttempt(attempt)) return;
      this.setState(isPermissionError(error) ? { kind: "denied" } : { kind: "error", message: `Microphone unavailable: ${errorText2(error)}` });
      return;
    }
    if (!isVoiceCaptureActive(this.state)) this.deps.recorder.cancel();
  }
  isCurrentAttempt(attempt) {
    return attempt === this.captureAttempt && isVoiceCaptureActive(this.state);
  }
  /**
   * An upload to Azure Speech without a token is refused there with a bare
   * 401, so a token that cannot be had is reported with its reason and the
   * recording never starts.
   */
  async requestBearerToken() {
    const request = this.deps.requestToken;
    if (request === void 0) return { kind: "refused", message: "Could not get a dictation token: this page cannot ask for one." };
    try {
      return { kind: "issued", token: (await request()).token };
    } catch (error) {
      return { kind: "refused", message: `Could not get a dictation token: ${errorText2(error)}` };
    }
  }
  /** Fed by the recorder; drives the VAD rules. */
  onFrame(level, frameMs) {
    if (!isVoiceCaptureActive(this.state)) return;
    this.elapsedMs += frameMs;
    const next = advanceVoiceCapture(
      this.state,
      { level, elapsedMs: frameMs },
      this.elapsedMs,
      this.deps.captureConfig ?? DEFAULT_VOICE_CAPTURE_CONFIG
    );
    if (next === this.state) return;
    if (next.kind === "transcribing") {
      void this.finish(this.activeConfig);
      return;
    }
    if (next.kind === "idle") {
      this.cancel();
      return;
    }
    this.setState(next);
  }
  async finish(config) {
    this.captureAttempt += 1;
    const attempt = this.captureAttempt;
    this.setState({ kind: "transcribing" });
    let audio;
    try {
      audio = await this.deps.recorder.stop();
    } catch (error) {
      if (attempt === this.captureAttempt) this.setState({ kind: "error", message: `Recording failed: ${errorText2(error)}` });
      return;
    }
    if (!isDictationConfigured(config)) {
      if (attempt === this.captureAttempt) this.setState({ kind: "unavailable", reason: "Dictation is not configured." });
      return;
    }
    const transcribe = this.deps.transcribe ?? transcribeAudio;
    const result = await transcribe(audio, config, {
      fetch: this.deps.fetch ?? transcriberFetch(),
      ...this.bearerToken === void 0 ? {} : { bearerToken: this.bearerToken }
    });
    if (attempt !== this.captureAttempt) return;
    if (!result.ok) {
      this.setState({ kind: "error", message: result.message });
      return;
    }
    this.callbacks.onTranscript(result.text);
    this.setState({ kind: "idle" });
  }
  setState(state) {
    this.state = state;
    this.callbacks.onState(state);
    if (state.kind === "error" || state.kind === "denied") {
      setTimeout(() => {
        if (this.state !== state) return;
        this.cancel();
      }, ERROR_LINGER_MS);
    }
  }
};
function isPermissionError(error) {
  if (typeof error !== "object" || error === null) return false;
  const name = "name" in error ? error.name : void 0;
  return name === "NotAllowedError" || name === "SecurityError";
}
function errorText2(error) {
  return error instanceof Error ? error.message : String(error);
}

// src/lib/dictationDraft.ts
function draftWithDictation(typed, dictated) {
  if (dictated === "") return typed;
  if (typed === "") return dictated;
  const separator = typed.endsWith(" ") || typed.endsWith("\n") ? "" : " ";
  return `${typed}${separator}${dictated}`;
}

// src/voiceSettings.ts
var protocols = ["browser", "openai-realtime", "deepgram", "azure-speech"];
function parseVoiceSettings(settings) {
  if (settings === void 0) return void 0;
  const endpoint = settings["endpoint"];
  if (typeof endpoint !== "string" || endpoint.trim() === "") return void 0;
  const model = settings["model"];
  const language = settings["language"];
  const streaming = parseStreaming(settings["streaming"]);
  const azureSpeech2 = settings["azureSpeech"];
  return {
    endpoint,
    ...typeof model === "string" ? { model } : {},
    ...typeof language === "string" ? { language } : {},
    ...streaming === void 0 ? {} : { streaming },
    ...typeof azureSpeech2 === "object" && azureSpeech2 !== null ? { authorization: "speech-token" } : {}
  };
}
var DEFAULT_SPEECH_VOICE = "zh-CN-XiaoxiaoNeural";
var DEFAULT_SPEECH_MAX_CHARS = 700;
var VOICE_NAME = /^[A-Za-z]{2,3}-[A-Za-z0-9]+-[A-Za-z0-9:-]+$/u;
function parseReadAloudSettings(settings) {
  const azureSpeech2 = settings?.["azureSpeech"];
  const speech = settings?.["speech"];
  const record = typeof speech === "object" && speech !== null ? { ...speech } : {};
  const voice = record["voice"];
  const maxChars = record["maxChars"];
  return {
    engine: typeof azureSpeech2 === "object" && azureSpeech2 !== null ? "azure" : "browser",
    voice: typeof voice === "string" && VOICE_NAME.test(voice) ? voice : DEFAULT_SPEECH_VOICE,
    maxChars: typeof maxChars === "number" && Number.isInteger(maxChars) && maxChars > 0 ? maxChars : DEFAULT_SPEECH_MAX_CHARS
  };
}
var END_SILENCE_MS = { default: 1200, min: 400, max: 5e3 };
function endSilenceMs(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= END_SILENCE_MS.min && value <= END_SILENCE_MS.max ? value : void 0;
}
function conversationEndSilenceMs(settings) {
  const conversation = settings?.["conversation"];
  const value = typeof conversation === "object" && conversation !== null ? Reflect.get(conversation, "endSilenceMs") : void 0;
  return endSilenceMs(value) ?? END_SILENCE_MS.default;
}
function parseStreaming(value) {
  if (typeof value !== "object" || value === null) return void 0;
  const record = { ...value };
  const protocol = record["protocol"];
  if (typeof protocol !== "string" || !isProtocol(protocol)) return void 0;
  const url = record["url"];
  const model = record["model"];
  const language = record["language"];
  return {
    protocol,
    ...typeof url === "string" ? { url } : {},
    ...typeof model === "string" ? { model } : {},
    ...typeof language === "string" ? { language } : {}
  };
}
function isProtocol(value) {
  return protocols.some((candidate) => candidate === value);
}

// src/lib/conversationStep.ts
var STAY = (state) => ({ next: state, effect: "none" });
var HEARING = ["listening", "waiting-for-agent", "briefing", "thinking", "confirming", "failed", "speaking"];
function conversationStep(situation, event) {
  const { state } = situation;
  if (state === "off") {
    if (event.kind !== "start") return STAY(state);
    return situation.agentRunning ? { next: "waiting-for-agent", effect: "none" } : { next: "briefing", effect: "brief" };
  }
  switch (event.kind) {
    case "stop":
      return { next: "off", effect: "end" };
    case "step-failed":
      return { next: "failed", effect: "report-failure" };
    case "page-hidden":
      return state === "paused" ? STAY(state) : { next: "paused", effect: "pause" };
    case "page-visible":
      if (state !== "paused") return STAY(state);
      return { next: situation.agentRunning ? "waiting-for-agent" : "listening", effect: "say-resumed" };
    case "start":
      return STAY(state);
    case "run-started":
      if (state === "waiting-for-agent" || state === "listening") return { next: "waiting-for-agent", effect: "stop-playback" };
      return state === "confirming" ? { next: "waiting-for-agent", effect: "proposal-sent" } : STAY(state);
    case "run-ended":
      if (state !== "waiting-for-agent" && state !== "listening") return STAY(state);
      if (event.outcome === "completed") return { next: "briefing", effect: "brief" };
      return state === "waiting-for-agent" ? { next: "speaking", effect: "speak-run-end" } : STAY(state);
    case "aux-answered":
      if (state === "briefing") return { next: "speaking", effect: "speak-answer" };
      return state === "thinking" ? auxAnswered(situation, event.action, event.placement) : STAY(state);
    case "nothing-to-report":
      return state === "briefing" ? { next: "listening", effect: "report-nothing" } : STAY(state);
    case "playback-done":
      return state === "speaking" ? { next: afterSpeech(situation), effect: "none" } : STAY(state);
    case "stop-speaking":
      return state === "speaking" ? { next: afterSpeech(situation), effect: "stop-playback" } : STAY(state);
    case "voice-heard":
      return state === "speaking" && situation.duplex === "barge-in" ? { next: afterSpeech(situation), effect: "stop-playback" } : STAY(state);
    case "use-proposal":
      return state === "confirming" && situation.proposal === "kept-out" ? { next: "confirming", effect: "write-kept-proposal" } : STAY(state);
    case "sent":
      return state === "sending" ? { next: "waiting-for-agent", effect: "say-sent" } : STAY(state);
    case "send-refused":
      if (state !== "sending") return STAY(state);
      return event.spoken ? { next: "speaking", effect: "say-not-sent" } : { next: "failed", effect: "report-failure" };
    case "utterance":
      if (!HEARING.includes(state)) return STAY(state);
      if (event.spokenYes && state === "confirming" && situation.proposal === "in-draft") {
        return situation.canSend ? { next: "sending", effect: "send" } : { next: "speaking", effect: "say-tap-send" };
      }
      return { next: "thinking", effect: "ask-aux" };
  }
}
function afterSpeech(situation) {
  if (situation.proposal !== "none") return "confirming";
  return situation.agentRunning ? "waiting-for-agent" : "listening";
}
function auxAnswered(situation, action, placement) {
  switch (action) {
    case "speak":
      return { next: "speaking", effect: "speak-answer" };
    case "propose":
      return { next: "confirming", effect: "propose" };
    case "send":
      return situation.canSend ? { next: "sending", effect: "send" } : { next: "speaking", effect: "say-tap-send" };
    case "propose-and-send":
      if (placement === "kept-out") return { next: "confirming", effect: "keep-out-not-sent" };
      return situation.canSend ? { next: "sending", effect: "propose-and-send" } : { next: "speaking", effect: "propose-tap-send" };
  }
}
var MIC_OPEN = {
  off: () => false,
  listening: () => true,
  "waiting-for-agent": () => true,
  briefing: () => true,
  speaking: (duplex) => duplex === "barge-in",
  thinking: () => true,
  confirming: () => true,
  sending: () => false,
  paused: () => false,
  failed: () => true
};
function micWanted(state, duplex, micBroken) {
  return !micBroken && MIC_OPEN[state](duplex);
}
var SPOKEN_YES_PHRASES = ["\u53D1\u9001", "\u53D1\u5427", "\u786E\u8BA4", "send", "send it", "yes send"];
function spokenPhrase(text) {
  return text.toLowerCase().replace(/[\p{P}\p{S}]/gu, " ").replace(/\s+/gu, " ").trim();
}
function isSpokenYes(text) {
  const phrase = spokenPhrase(text);
  return SPOKEN_YES_PHRASES.includes(phrase);
}
function proposalPlacement(draft, previousProposal) {
  return draft.trim() === "" || draft === previousProposal ? "in-draft" : "kept-out";
}

// src/lib/playbackStep.ts
function playbackStep(event, presence) {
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
function runEndReading(situation) {
  if (!situation.readReplies || !situation.pageVisible || situation.askedBy === "another-device") return "silent";
  switch (situation.outcome) {
    case "completed":
      return "read-reply";
    case "failed":
      return "say-failed";
    case "stopped":
    case "interrupted":
      return "silent";
    default:
      return "report-unknown";
  }
}

// src/lib/speakableText.ts
var WORDS = {
  zh: {
    codeBlock: "\u4EE3\u7801\u5757\uFF0C\u7565\u3002",
    table: (rows) => `\u4E00\u4E2A${String(rows)}\u884C\u7684\u8868\u683C\u3002`,
    link: "\u4E00\u4E2A\u94FE\u63A5",
    longCode: "\u4EE3\u7801",
    sentenceEnd: "\u3002",
    rest: "\u5176\u4F59\u5185\u5BB9\u89C1\u5C4F\u5E55\u3002",
    runFailed: "\u8FD9\u6B21\u8FD0\u884C\u5931\u8D25\u4E86\u3002"
  },
  en: {
    codeBlock: "Code block omitted.",
    table: (rows) => `A table with ${String(rows)} ${rows === 1 ? "row" : "rows"}.`,
    link: "a link",
    longCode: "code",
    sentenceEnd: ".",
    rest: "The rest is on screen.",
    runFailed: "The run failed."
  }
};
function runFailedSentence(lang) {
  return WORDS[lang].runFailed;
}
var CJK = /[\u3400-\u9fff\uf900-\ufaff]/gu;
var LATIN_LETTER = /[A-Za-z]/gu;
function speechLanguage(text) {
  const cjk = text.match(CJK)?.length ?? 0;
  const latin = text.match(LATIN_LETTER)?.length ?? 0;
  const letters = cjk + latin;
  return letters > 0 && cjk / letters >= 0.3 ? "zh" : "en";
}
var FENCE = /^\s{0,3}(`{3,}|~{3,})/u;
var TABLE_ROW = /^\s*\|.*\|\s*$/u;
var TABLE_SEPARATOR = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/u;
var RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/u;
var BLOCK_MARKER = /^\s*(?:>\s*)*(?:#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?|\d{1,3}[.)]\s+)?/u;
var ENDS_SENTENCE = /[。！？；：.!?;:，,]$/u;
function speakableText(markdown, lang) {
  const words = WORDS[lang];
  const lines = markdown.replace(/\r\n?/gu, "\n").split("\n");
  const spoken = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    const fence = FENCE.exec(line);
    if (fence !== null) {
      const marker = fence[1] ?? "```";
      index += 1;
      while (index < lines.length && !(lines[index] ?? "").trimStart().startsWith(marker)) index += 1;
      index += 1;
      spoken.push(words.codeBlock);
      continue;
    }
    if (TABLE_ROW.test(line) && TABLE_SEPARATOR.test(lines[index + 1] ?? "")) {
      index += 2;
      let rows = 0;
      while (index < lines.length && TABLE_ROW.test(lines[index] ?? "")) {
        rows += 1;
        index += 1;
      }
      spoken.push(words.table(rows));
      continue;
    }
    index += 1;
    if (RULE.test(line)) continue;
    const marked = BLOCK_MARKER.exec(line)?.[0] ?? "";
    const text = speakableInline(line.slice(marked.length), words).trim();
    if (text === "") continue;
    spoken.push(marked.trim() !== "" && !ENDS_SENTENCE.test(text) ? `${text}${words.sentenceEnd}` : text);
  }
  return spoken.join("\n");
}
function speakableInline(line, words) {
  return line.replace(/!?\[([^\]]*)\]\([^)]*\)/gu, "$1").replace(/`+([^`]+)`+/gu, (_match, code) => code.trim().length > 40 ? words.longCode : code.trim()).replace(/\bhttps?:\/\/[^\s<>)\]]+/gu, words.link).replace(/<\/?[A-Za-z][^>]*>/gu, "").replace(/(\*\*|__|~~)(.+?)\1/gu, "$2").replace(/(^|[^\w*])\*(?!\s)([^*]+?)\*(?!\w)/gu, "$1$2").replace(/(^|[^\w])_(?!\s)([^_]+?)_(?!\w)/gu, "$1$2").replace(/\s+/gu, " ");
}
var SENTENCE = /(?:[^。！？；\n.!?;]|[.!?;](?!\s|$))*(?:[。！？；]+|[.!?;]+(?=\s|$)|\n|$)/gu;
function sentences(text) {
  return (text.match(SENTENCE) ?? []).map((sentence) => sentence.trim()).filter((sentence) => sentence !== "");
}
function cutForSpeech(text, maxChars, lang) {
  if (text.length <= maxChars) return text;
  let kept = "";
  for (const sentence of sentences(text)) {
    const next = kept === "" ? sentence : `${kept}
${sentence}`;
    if (next.length > maxChars) break;
    kept = next;
  }
  return `${kept === "" ? text.slice(0, maxChars) : kept}
${WORDS[lang].rest}`;
}
var CHUNK_MIN = 60;
var CHUNK_MAX = 200;
function speechChunks(text) {
  const chunks = [];
  let current = "";
  for (const piece of sentences(text).flatMap(splitLongSentence)) {
    if (current === "") current = piece;
    else if (current.length < CHUNK_MIN && current.length + 1 + piece.length <= CHUNK_MAX) current = `${current} ${piece}`;
    else {
      chunks.push(current);
      current = piece;
    }
  }
  if (current !== "") chunks.push(current);
  return chunks;
}
function splitLongSentence(sentence) {
  const pieces = [];
  let rest = sentence;
  while (rest.length > CHUNK_MAX) {
    const window2 = rest.slice(0, CHUNK_MAX);
    const breakAt = Math.max(...[...window2.matchAll(/[，,、：:]|\s/gu)].map((match) => match.index + 1), 0);
    const cut = breakAt > 0 ? breakAt : CHUNK_MAX;
    pieces.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest !== "") pieces.push(rest);
  return pieces;
}

// src/lib/readAloudPlayer.ts
function sameScope(left, right) {
  return left !== void 0 && right !== void 0 && left.machineId === right.machineId && left.sessionId === right.sessionId;
}
function isPlaybackBlocked(error) {
  return typeof error === "object" && error !== null && "name" in error && error.name === "NotAllowedError";
}
async function speakPieces(pieces, synthesize, signal) {
  const first = pieces[0];
  if (first === void 0) return;
  let next = synthesize(first, signal);
  for (let index = 0; index < pieces.length; index += 1) {
    const play = await next;
    if (signal.aborted) return;
    const following = pieces[index + 1];
    if (following !== void 0) {
      next = synthesize(following, signal);
      next.catch(() => void 0);
    }
    await play(signal);
    if (signal.aborted) return;
  }
}
var READING_LINE = { text: "Reading the reply\u2026", severity: "info" };
var BACKGROUND_STOPPED_LINE = { text: "Stopped: the app went to the background", severity: "info" };
var BLOCKED_LINE = { text: "Tap Read the last reply to allow speech on this device", severity: "problem" };
var NO_WORDS_LINE = { text: "This reply has no words to read", severity: "info" };
var STOPPED_LINE = { text: "Speech stopped", severity: "problem" };
var ReadAloudPlayer = class {
  constructor(deps) {
    this.deps = deps;
    this.state = { kind: "idle" };
    this.effects = {
      "stop-and-clear": () => {
        this.stop();
        this.setState({ kind: "idle" });
      },
      "replace-queue": (payload) => {
        this.stop();
        if (payload.request !== void 0) this.start(payload.request);
      },
      "pause-reported": () => {
        this.endWith(BACKGROUND_STOPPED_LINE);
      },
      "stop-and-report": (payload) => {
        this.endWith(payload.line ?? STOPPED_LINE);
      },
      ignore: () => void 0
    };
  }
  read(request) {
    this.step({ kind: "newer-reply" }, { request });
  }
  runStarted(scope) {
    this.step({ kind: "run-started", playingSession: sameScope(this.scope(), scope) });
  }
  runStopped(scope) {
    this.step({ kind: "run-stopped", playingSession: sameScope(this.scope(), scope) });
  }
  sessionLeft(scope) {
    this.step({ kind: "session-left", playingSession: sameScope(this.scope(), scope) });
  }
  micOpened() {
    this.step({ kind: "mic-opened" });
  }
  stopRequested() {
    this.step({ kind: "stop-requested" });
  }
  pageHidden() {
    this.step({ kind: "page-hidden" });
  }
  /** A status line for a session that is not about playing (a run whose end could not be read). */
  notice(scope, line) {
    this.stop();
    this.setState({ kind: "notice", scope, line });
  }
  /** Whether a reading for this session (and this source, when given) is being prepared or played. */
  isReading(scope, source) {
    if (this.state.kind !== "reading" || !sameScope(this.state.request.scope, scope)) return false;
    return source === void 0 || sameSource(this.state.request.source, source);
  }
  status(scope) {
    if (this.state.kind === "reading") return sameScope(this.state.request.scope, scope) ? READING_LINE : void 0;
    if (this.state.kind === "notice") return sameScope(this.state.scope, scope) ? this.state.line : void 0;
    return void 0;
  }
  dispose() {
    this.stop();
    this.state = { kind: "idle" };
  }
  scope() {
    if (this.state.kind === "reading") return this.state.request.scope;
    if (this.state.kind === "notice") return this.state.scope;
    return void 0;
  }
  step(event, payload = {}) {
    const presence = this.state.kind;
    this.effects[playbackStep(event, presence)](payload);
  }
  endWith(line) {
    const scope = this.scope();
    this.stop();
    this.setState(scope === void 0 ? { kind: "idle" } : { kind: "notice", scope, line });
  }
  stop() {
    if (this.state.kind === "reading") this.state.controller.abort();
  }
  start(request) {
    const controller = new AbortController();
    this.setState({ kind: "reading", request, controller });
    void this.perform(request, controller.signal);
  }
  async perform(request, signal) {
    const end = await this.play(request, signal);
    request.onEnd?.(signal.aborted ? { kind: "stopped" } : end);
  }
  async play(request, signal) {
    const finished = { kind: "finished" };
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
      const line = isPlaybackBlocked(error) ? BLOCKED_LINE : { text: `${playing ? "Speech stopped" : "Cannot read aloud"}: ${this.deps.describeError(error)}`, severity: "problem" };
      this.step({ kind: "chunk-failed" }, { line });
      return { kind: "failed", line };
    }
  }
  setState(next) {
    const previous = this.state;
    this.state = next;
    if (previous.kind === "reading") previous.request.onChange?.();
    if (next.kind === "reading" && next !== previous) next.request.onChange?.();
    this.deps.onChange();
  }
};
function sameSource(left, right) {
  return left.kind === "message" ? right.kind === "message" && left.messageId === right.messageId : right.kind === left.kind;
}

// src/conversation.ts
var ASSISTANT_LABEL = "pi";
var CONVERSATION_SOURCE = { kind: "conversation" };
var MAX_STATUS_CHARS = 60;
var SPOKEN = {
  zh: {
    runEnded: { stopped: "\u8FD9\u6B21\u8FD0\u884C\u88AB\u505C\u6B62\u4E86\u3002", interrupted: "\u8FD9\u6B21\u8FD0\u884C\u88AB\u6253\u65AD\u4E86\u3002", unknown: "\u4E0D\u77E5\u9053\u8FD9\u6B21\u8FD0\u884C\u662F\u600E\u4E48\u7ED3\u675F\u7684\u3002" },
    draftKept: "\u4F60\u7684\u8349\u7A3F\u91CC\u6709\u4F60\u81EA\u5DF1\u5199\u7684\u5185\u5BB9\uFF0C\u6211\u5C31\u6CA1\u52A8\u5B83\u3002",
    notSent: "\u6240\u4EE5\u6211\u6CA1\u6709\u53D1\u9001\u3002",
    sent: "\u5DF2\u53D1\u9001\u3002",
    tapSend: "\u70B9\u53D1\u9001\u6309\u94AE\u53D1\u9001\u3002",
    commandNotSent: "\u4F60\u7684\u8349\u7A3F\u4EE5\u547D\u4EE4\u5F00\u5934\uFF0C\u6240\u4EE5\u6211\u6CA1\u6709\u53D1\u9001\u3002"
  },
  en: {
    runEnded: { stopped: "The run was stopped.", interrupted: "The run was interrupted.", unknown: "Could not tell how the run ended." },
    draftKept: "Your draft has your own text, so I left it as it is.",
    notSent: "So I sent nothing.",
    sent: "Sent.",
    tapSend: "Tap Send to send it.",
    commandNotSent: "Your draft starts with a command, so I did not send it."
  }
};
var QUICK_CLOSE_MS = 3e3;
function problem(text) {
  return { text, severity: "problem" };
}
function info(text) {
  return { text, severity: "info" };
}
var NO_GRANT_LINE = problem("Conversation needs a model granted in config (plugins.voice.models)");
var NO_CWD_LINE = problem("Cannot read this session's reply here");
var NOTHING_LINE = info("Nothing to report yet; listening");
var RESUMED_LINE = info("Resumed; listening");
var DICTATING_LINE = info("Listening paused while you dictate");
var CLOSED_LINE = problem("Could not hear you: the speech service keeps closing the connection");
var SEND_REFUSALS = {
  left: { line: problem("You left this session; nothing was sent") },
  empty: { line: problem("The draft is empty; nothing was sent") },
  "not-stored": { line: problem("This browser could not store the message; it is still in the composer") },
  command: { line: problem("Your draft starts with a command, so I did not send it"), spoken: "commandNotSent" }
};
var NOT_SENT_LINE = problem("The message was not sent");
var REFUSALS = {
  "not-granted": (model) => `The model ${model} is not granted in config (plugins.voice.models)`,
  "unknown-model": (model) => `This machine does not know the model ${model}`,
  "no-auth": (model) => `The model ${model} has no login or key on this machine`,
  "not-ready": () => "This machine is still starting; try again",
  busy: () => "The model is busy with another request; try again"
};
var TRANSCRIPT_LINES = {
  "not-ready": problem("This machine is still starting; try again"),
  unreadable: problem("This session's transcript cannot be read"),
  unsupported: problem("Conversation needs a newer PI WEB on this machine")
};
var NOTHING_SAID_LINE = problem("The model's answer had nothing to say or do");
var IGNORED_REASONS = {
  "bad-arguments": "the request was not usable",
  repeated: "it was asked twice in one answer",
  "send-before-draft": "it came before the draft it would send",
  "not-offered": "this send mode does not offer it",
  "unreadable-arguments": "the request could not be read"
};
var IGNORED_SUBJECTS = {
  set_draft: "Draft not written",
  send_draft: "Draft not sent"
};
var KEPT_OUT_NOT_SENT = "Draft not sent: the draft holds text you typed.";
var TOOL_OUTCOMES = {
  written: "set_draft: the draft was written.",
  keptOut: "set_draft: your draft was not written, because the composer holds the owner's own text; they were told, and can put yours in themselves.",
  keptOutNotSent: "send_draft: nothing was sent, because the draft holds the owner's own text.",
  keptWritten: "The owner put your draft into the composer.",
  noSend: "Nothing was sent: Send cannot be pressed from here; the owner was told to tap Send.",
  sent: (text) => `Sent as the owner's message: ${text}`,
  refused: (line) => `Send refused: ${line.text}.`,
  ignored: (tool, line) => `Tool call ignored (${tool}): ${line}`
};
function field(value, key) {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : void 0;
}
function ignoredCalls(answer) {
  const ignored = field(answer, "ignored");
  if (!Array.isArray(ignored)) return [];
  return ignored.map((entry) => {
    const rawTool = field(entry, "tool");
    const tool = typeof rawTool === "string" ? rawTool : "a tool";
    const reason = field(entry, "reason");
    const why = typeof reason === "string" ? IGNORED_REASONS[reason] ?? reason : "no reason given";
    return { tool, line: `${IGNORED_SUBJECTS[tool] ?? "Not done"}: ${why}.` };
  });
}
function auxAction(draft, send) {
  if (draft !== void 0) return send ? "propose-and-send" : "propose";
  return send ? "send" : "speak";
}
function answerEvent(answer, placement) {
  const kind = field(answer, "kind");
  const failed = (line) => ({ event: { kind: "step-failed" }, payload: { line } });
  if (kind === "answered") {
    const speak = field(answer, "speak");
    const rawDraft = field(answer, "draft");
    const draft = typeof rawDraft === "string" && rawDraft.trim() !== "" ? rawDraft : void 0;
    const action = auxAction(draft, field(answer, "send") === true);
    if (typeof speak === "string") {
      if (speak.trim() === "" && action === "speak") return failed(NOTHING_SAID_LINE);
      const where = draft === void 0 ? "none" : placement();
      return { event: { kind: "aux-answered", action, placement: where }, payload: { answer: draft === void 0 ? { speak } : { speak, draft }, placement: where } };
    }
  }
  if (kind === "nothing-to-report") return { event: { kind: "nothing-to-report" }, payload: {} };
  if (kind === "no-grant") return failed(NO_GRANT_LINE);
  const model = field(answer, "model");
  const reason = field(answer, "reason");
  if (kind === "refused" && typeof reason === "string" && Object.hasOwn(REFUSALS, reason)) {
    return failed(problem(REFUSALS[reason]?.(typeof model === "string" ? model : "") ?? reason));
  }
  const message = field(answer, "message");
  if ((kind === "failed" || kind === "misconfigured") && typeof message === "string") return failed(problem(message));
  if (typeof kind === "string" && Object.hasOwn(TRANSCRIPT_LINES, kind)) return failed(TRANSCRIPT_LINES[kind] ?? problem(kind));
  return failed(problem("The machine's answer about the conversation was not understood"));
}
var CONFIG_REFUSALS = ["not-granted", "unknown-model", "no-auth"];
function modelReadiness(answer) {
  const kind = field(answer, "kind");
  const model = field(answer, "model");
  const name = typeof model === "string" ? model : "";
  const reasoning = field(answer, "reasoning");
  const autoSend = field(answer, "autoSend") === true;
  if (kind === "ready") return { line: info(`Model: ${name}, reasoning ${typeof reasoning === "string" ? reasoning : "off"}`), blocksStart: false, autoSend };
  if (kind === "no-grant") return { line: problem("No model is granted to Voice. Add plugins.voice.models in config."), blocksStart: true, autoSend: void 0 };
  const reason = field(answer, "reason");
  if (kind === "refused" && typeof reason === "string") {
    return { line: problem(REFUSALS[reason]?.(name) ?? `The model ${name} cannot be called on this machine now (${reason})`), blocksStart: CONFIG_REFUSALS.includes(reason), autoSend };
  }
  const message = field(answer, "message");
  if (kind === "misconfigured" && typeof message === "string") return { line: problem(message), blocksStart: true, autoSend: void 0 };
  return { line: problem("The machine's answer about the conversation model was not understood"), blocksStart: false, autoSend: void 0 };
}
function scopeKey(scope) {
  return JSON.stringify([scope.machineId, scope.sessionId]);
}
function excerpt(text) {
  return text.length > MAX_STATUS_CHARS ? `${text.slice(0, MAX_STATUS_CHARS)}\u2026` : text;
}
function pageVisible() {
  return typeof document === "undefined" || document.visibilityState === "visible";
}
function createConversation(context, deps) {
  let active;
  const runs = /* @__PURE__ */ new Set();
  let dictating = false;
  function describeError(error) {
    return context.ui?.describeError(error) ?? (error instanceof Error ? error.message : String(error));
  }
  function agentRunning(scope) {
    return runs.has(scopeKey(scope)) || deps.boardStreaming(scope) === true;
  }
  function language(c) {
    const owner = [...c.turns].reverse().find((turn) => turn.role === "owner") ?? c.turns.at(-1);
    return owner === void 0 ? deps.voiceLanguage() : speechLanguage(owner.text);
  }
  function runEndLine(c, outcome) {
    const lang = language(c);
    if (outcome === "failed") return runFailedSentence(lang);
    return SPOKEN[lang].runEnded[outcome === "stopped" || outcome === "interrupted" ? outcome : "unknown"];
  }
  function step(c, event, payload = {}) {
    if (active !== c) return;
    const before = c.situation.state;
    const { next, effect } = conversationStep({ ...c.situation, agentRunning: agentRunning(c.scope), canSend: c.composer.send !== void 0, duplex: deps.duplex() }, event);
    if (next === before && effect === "none") {
      syncMic(c);
      return;
    }
    c.note = void 0;
    if (next !== "failed") c.failure = void 0;
    c.situation = { ...c.situation, state: next };
    executors[effect](c, payload);
    syncMic(c);
    deps.redraw();
  }
  function stopSpeech(c) {
    c.speechGeneration += 1;
    if (deps.player.isReading(c.scope, CONVERSATION_SOURCE)) deps.player.stopRequested();
  }
  function speak(c, text) {
    c.speechGeneration += 1;
    const generation = c.speechGeneration;
    if (text.trim() === "") {
      queueMicrotask(() => {
        if (active === c && generation === c.speechGeneration) step(c, { kind: "playback-done" });
      });
      return;
    }
    deps.player.read({
      scope: c.scope,
      source: CONVERSATION_SOURCE,
      words: () => Promise.resolve({ kind: "speak", text }),
      onEnd: (end) => {
        if (active !== c || generation !== c.speechGeneration) return;
        if (end.kind === "failed") step(c, { kind: "step-failed" }, { line: problem(end.line.text) });
        else step(c, { kind: "playback-done" });
      }
    });
  }
  function addTurn(c, turn) {
    if (turn.text.trim() === "") return;
    c.turns.push(turn);
    c.log.push({ kind: turn.role, text: turn.text });
  }
  function failSoon(c, line) {
    queueMicrotask(() => {
      step(c, { kind: "step-failed" }, { line });
    });
  }
  function askAux(c, operation, utterance) {
    c.aux?.abort();
    const call = context.callOperation;
    if (call === void 0) {
      failSoon(c, TRANSCRIPT_LINES["unsupported"] ?? NO_CWD_LINE);
      return;
    }
    if (c.cwd === void 0) {
      failSoon(c, NO_CWD_LINE);
      return;
    }
    const controller = new AbortController();
    c.aux = controller;
    const outcomes = [...c.outcomesInFlight, ...c.toolOutcomes];
    const input = {
      sessionId: c.scope.sessionId,
      cwd: c.cwd,
      turns: c.turns.slice(c.sinceReply).map((turn) => ({ role: turn.role, text: turn.text })),
      draft: c.composer.draft,
      ...utterance === void 0 ? {} : { utterance, sendMode: deps.sendMode(), toolOutcomes: outcomes }
    };
    c.outcomesInFlight = utterance === void 0 ? [] : outcomes;
    c.toolOutcomes = [];
    call(operation, input).then((answer) => {
      if (controller.signal.aborted) return;
      c.aux = void 0;
      c.outcomesInFlight = [];
      for (const { tool, line } of ignoredCalls(answer)) {
        c.log.push({ kind: "ignored", text: line });
        c.toolOutcomes.push(TOOL_OUTCOMES.ignored(tool, line));
      }
      const { event, payload } = answerEvent(answer, () => proposalPlacement(c.composer.draft, c.lastWritten));
      step(c, event, payload);
    }, (error) => {
      if (controller.signal.aborted) return;
      c.aux = void 0;
      c.outcomesInFlight = [];
      step(c, { kind: "step-failed" }, { line: problem(`Conversation failed: ${describeError(error)}`) });
    });
  }
  function speakAnswer(c, payload) {
    const words = payload.answer?.speak ?? "";
    addTurn(c, { role: "voice", text: words });
    speak(c, words);
  }
  function writeProposal(c, words) {
    c.composer.replaceDraft(words);
    c.lastWritten = words;
    c.log.push({ kind: "draft-written", text: words });
    c.situation = { ...c.situation, proposal: "in-draft" };
  }
  function refuseSend(c, refusal, answer) {
    c.toolOutcomes.push(TOOL_OUTCOMES.refused(refusal.line));
    if (refusal.spoken === void 0) {
      step(c, { kind: "send-refused", spoken: false }, { line: refusal.line });
      return;
    }
    step(c, { kind: "send-refused", spoken: true }, { line: refusal.line, spoken: SPOKEN[language(c)][refusal.spoken], ...answer === void 0 ? {} : { answer } });
  }
  function placeProposal(c, payload) {
    const words = payload.answer?.draft ?? "";
    c.proposal = words;
    if (payload.placement === "in-draft") writeProposal(c, words);
    else c.situation = { ...c.situation, proposal: "kept-out" };
    c.toolOutcomes.push(payload.placement === "in-draft" ? TOOL_OUTCOMES.written : TOOL_OUTCOMES.keptOut);
    addTurn(c, { role: "voice", text: payload.answer?.speak ?? "" });
  }
  function sendDraft(c, sent, payload) {
    const send = c.composer.send;
    if (send === void 0) {
      c.toolOutcomes.push(TOOL_OUTCOMES.refused(NOT_SENT_LINE));
      failSoon(c, NOT_SENT_LINE);
      return;
    }
    send().then((result) => {
      if (result === "sent") step(c, { kind: "sent" }, { sent, ...payload.answer === void 0 ? {} : { answer: payload.answer } });
      else refuseSend(c, SEND_REFUSALS[result] ?? { line: NOT_SENT_LINE }, payload.answer);
    }, (error) => {
      refuseSend(c, { line: problem(`The message was not sent: ${describeError(error)}`) }, payload.answer);
    });
  }
  function spokenWith(payload, ...lines) {
    return [payload.answer?.speak ?? "", ...lines].filter((line) => line.trim() !== "").join(" ");
  }
  const executors = {
    brief: (c) => {
      c.sinceReply = c.turns.length;
      askAux(c, "conversation.brief", void 0);
    },
    "stop-playback": (c) => {
      stopSpeech(c);
    },
    "speak-run-end": (c, payload) => {
      speak(c, runEndLine(c, payload.outcome));
    },
    "speak-answer": speakAnswer,
    propose: (c, payload) => {
      placeProposal(c, payload);
      speak(c, payload.placement === "in-draft" ? spokenWith(payload) : spokenWith(payload, SPOKEN[language(c)].draftKept));
    },
    "propose-and-send": (c, payload) => {
      placeProposal(c, payload);
      sendDraft(c, payload.answer?.draft ?? "", payload);
    },
    "propose-tap-send": (c, payload) => {
      placeProposal(c, payload);
      c.toolOutcomes.push(TOOL_OUTCOMES.noSend);
      speak(c, spokenWith(payload, SPOKEN[language(c)].tapSend));
    },
    "keep-out-not-sent": (c, payload) => {
      placeProposal(c, payload);
      c.log.push({ kind: "ignored", text: KEPT_OUT_NOT_SENT });
      c.toolOutcomes.push(TOOL_OUTCOMES.keptOutNotSent);
      speak(c, spokenWith(payload, SPOKEN[language(c)].draftKept, SPOKEN[language(c)].notSent));
    },
    "ask-aux": (c, payload) => {
      stopSpeech(c);
      const utterance = payload.utterance ?? "";
      askAux(c, "conversation.turn", utterance);
      addTurn(c, { role: "owner", text: utterance });
    },
    "write-kept-proposal": (c) => {
      if (c.proposal === void 0) return;
      writeProposal(c, c.proposal);
      c.toolOutcomes.push(TOOL_OUTCOMES.keptWritten);
    },
    "proposal-sent": (c) => {
      stopSpeech(c);
      c.proposal = void 0;
      c.situation = { ...c.situation, proposal: "none" };
    },
    send: (c, payload) => {
      addTurn(c, { role: "voice", text: payload.answer?.speak ?? "" });
      sendDraft(c, c.composer.draft, payload);
    },
    "say-sent": (c, payload) => {
      const sent = payload.sent ?? "";
      c.log.push({ kind: "sent", text: sent });
      c.toolOutcomes.push(TOOL_OUTCOMES.sent(sent));
      c.proposal = void 0;
      c.situation = { ...c.situation, proposal: "none" };
      speak(c, spokenWith(payload, SPOKEN[language(c)].sent));
      c.note = info(`Sent: ${excerpt(sent)}`);
    },
    "say-tap-send": (c, payload) => {
      addTurn(c, { role: "voice", text: payload.answer?.speak ?? "" });
      c.toolOutcomes.push(TOOL_OUTCOMES.noSend);
      speak(c, spokenWith(payload, SPOKEN[language(c)].tapSend));
    },
    "say-not-sent": (c, payload) => {
      speak(c, spokenWith(payload, payload.spoken ?? ""));
      c.note = payload.line;
    },
    "report-nothing": (c) => {
      c.note = NOTHING_LINE;
    },
    pause: (c) => {
      stopSpeech(c);
      c.aux?.abort();
    },
    "say-resumed": (c) => {
      c.micBroken = false;
      c.note = RESUMED_LINE;
    },
    end: (c) => {
      stopSpeech(c);
      c.aux?.abort();
      active = void 0;
      closeMic(c);
    },
    "report-failure": (c, payload) => {
      stopSpeech(c);
      c.aux?.abort();
      c.outcomesInFlight = [];
      if (payload.micFailed === true) c.micBroken = true;
      c.failure = payload.line ?? problem("Conversation stopped");
    },
    none: () => void 0
  };
  function syncMic(c) {
    const wanted = active === c && !dictating && micWanted(c.situation.state, deps.duplex(), c.micBroken);
    if (wanted && c.listener === void 0) openMic(c);
    else if (!wanted && c.listener !== void 0) closeMic(c);
  }
  function closeMic(c) {
    c.micGeneration += 1;
    const listener = c.listener;
    c.listener = void 0;
    c.liveText = "";
    listener?.stop();
  }
  function micFailed(c, line) {
    closeMic(c);
    step(c, { kind: "step-failed" }, { line, micFailed: true });
  }
  function openMic(c) {
    c.micGeneration += 1;
    const generation = c.micGeneration;
    const current = () => active === c && generation === c.micGeneration;
    c.listenerOpenedAt = Date.now();
    c.liveText = "";
    c.listener = deps.listening.open({
      onInterim: (text) => {
        if (!current()) return;
        c.liveText = text;
        if (text !== "") step(c, { kind: "voice-heard" });
        deps.redraw();
      },
      onUtterance: (text) => {
        if (!current()) return;
        c.liveText = "";
        step(c, { kind: "utterance", spokenYes: isSpokenYes(text) }, { utterance: text });
      },
      onFailed: (message) => {
        if (current()) micFailed(c, problem(`Could not hear you: ${message}`));
      },
      onEnded: () => {
        if (!current()) return;
        if (Date.now() - c.listenerOpenedAt < QUICK_CLOSE_MS) {
          micFailed(c, CLOSED_LINE);
          return;
        }
        closeMic(c);
        syncMic(c);
        deps.redraw();
      }
    });
  }
  function statusLine(c) {
    if (dictating && c.situation.state !== "failed" && micWanted(c.situation.state, deps.duplex(), c.micBroken)) return DICTATING_LINE;
    if (c.note !== void 0) return c.note;
    const heard = c.listener !== void 0 && c.liveText !== "" ? info(`Listening\u2026 ${excerpt(c.liveText)}`) : void 0;
    switch (c.situation.state) {
      case "off":
        return info("Conversation ended");
      case "listening":
      case "waiting-for-agent":
        return heard ?? info("Listening\u2026");
      case "briefing":
      case "thinking":
        return heard ?? info("Thinking\u2026");
      case "speaking":
        return info("Speaking\u2026");
      case "confirming":
        if (heard !== void 0) return heard;
        if (c.situation.proposal === "kept-out") return info("Your draft has your own text; Use pi's draft replaces it");
        return c.composer.send === void 0 ? info("The draft is ready: edit it and tap Send") : info('The draft is ready: tap Send, or say "send it" (\u53D1\u9001)');
      case "sending":
        return info("Sending\u2026");
      case "paused":
        return info("Paused: the app went to the background");
      case "failed":
        return c.failure ?? problem("Conversation stopped");
    }
  }
  const onVisibilityChange = () => {
    if (active !== void 0) step(active, { kind: pageVisible() ? "page-visible" : "page-hidden" });
  };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibilityChange);
  function activeFor(scope) {
    return active !== void 0 && sameScope(active.scope, scope) ? active : void 0;
  }
  return {
    offered: () => context.callOperation !== void 0 && context.ui !== void 0 && context.sessions !== void 0 && deps.listening.unavailable() === void 0,
    isOn: (scope) => activeFor(scope) !== void 0,
    start: (composer, scope, cwd) => {
      deps.unlockSpeech();
      if (active !== void 0) step(active, { kind: "stop" });
      const c = {
        scope,
        cwd,
        composer,
        situation: { state: "off", proposal: "none", agentRunning: false, canSend: false, duplex: deps.duplex() },
        turns: [],
        log: [],
        sinceReply: 0,
        proposal: void 0,
        lastWritten: void 0,
        toolOutcomes: [],
        outcomesInFlight: [],
        failure: void 0,
        note: void 0,
        speechGeneration: 0,
        listener: void 0,
        listenerOpenedAt: 0,
        micBroken: false,
        liveText: "",
        micGeneration: 0,
        aux: void 0
      };
      active = c;
      step(c, { kind: "start" });
    },
    end: (scope) => {
      const c = activeFor(scope);
      if (c !== void 0) step(c, { kind: "stop" });
    },
    log: (scope) => activeFor(scope)?.log,
    stopSpeaking: (scope) => {
      const c = activeFor(scope);
      if (c !== void 0) step(c, { kind: "stop-speaking" });
    },
    useProposal: (scope) => {
      const c = activeFor(scope);
      if (c !== void 0) step(c, { kind: "use-proposal" });
    },
    duplexChanged: () => {
      if (active !== void 0) syncMic(active);
    },
    controls: (scope) => {
      const c = activeFor(scope);
      return c === void 0 ? void 0 : { speaking: c.situation.state === "speaking", keptOut: c.situation.state === "confirming" && c.situation.proposal === "kept-out" };
    },
    dictationHoldsMic: (holds) => {
      if (dictating === holds) return;
      dictating = holds;
      if (active !== void 0) syncMic(active);
      deps.redraw();
    },
    status: (scope) => {
      const c = activeFor(scope);
      return c === void 0 ? void 0 : statusLine(c);
    },
    runStarted: (scope) => {
      runs.add(scopeKey(scope));
      const c = activeFor(scope);
      if (c !== void 0) step(c, { kind: "run-started" });
    },
    runEnded: (scope, outcome) => {
      runs.delete(scopeKey(scope));
      const c = activeFor(scope);
      if (c !== void 0) step(c, { kind: "run-ended", outcome }, { outcome });
    },
    sessionLeft: (scope) => {
      const c = activeFor(scope);
      if (c !== void 0) step(c, { kind: "stop" });
    },
    dispose: () => {
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibilityChange);
      if (active !== void 0) step(active, { kind: "stop" });
    }
  };
}

// src/voicePage.ts
var VOICE_PAGE_ID = "workspace.voice";
var OPENED_TAG = "pi-voice-page-opened";
function defineVoicePageOpened() {
  if (typeof customElements === "undefined" || typeof HTMLElement === "undefined" || customElements.get(OPENED_TAG) !== void 0) return;
  customElements.define(OPENED_TAG, class extends HTMLElement {
    connectedCallback() {
      this.onOpen?.();
    }
  });
}
var LOG_LABELS = {
  owner: { who: "You", mark: void 0 },
  voice: { who: ASSISTANT_LABEL, mark: void 0 },
  "draft-written": { who: "You", mark: "Draft" },
  sent: { who: "You", mark: "Sent" },
  ignored: { who: ASSISTANT_LABEL, mark: "Not done" }
};
function renderVoicePage(html, ui, view, actions) {
  const button = (spec) => ui?.renderButton === void 0 ? html`<button type="button" class="own-button" ?disabled=${spec.disabled === true} @click=${spec.run}>${spec.label}</button>` : ui.renderButton(spec);
  const statusLine = (line) => html`<p class=${line.severity === "problem" ? "line problem" : "line"} role="status">${line.text}</p>`;
  return html`<pi-voice-page-opened .onOpen=${actions.opened}></pi-voice-page-opened>
    <style>
      .pi-voice-page { display: grid; gap: var(--pi-space-6, 20px); box-sizing: border-box; max-width: 720px; padding: var(--pi-space-5, 16px); color: var(--pi-text); }
      .pi-voice-page section { display: grid; gap: var(--pi-space-3, 8px); min-width: 0; }
      .pi-voice-page h2 { margin: 0; font-size: 1em; font-weight: 600; }
      .pi-voice-page .note { margin: 0; color: var(--pi-muted); font-size: 0.9em; overflow-wrap: anywhere; }
      .pi-voice-page .line { margin: 0; overflow-wrap: anywhere; }
      .pi-voice-page .problem { color: var(--pi-danger); }
      .pi-voice-page .actions { display: flex; flex-wrap: wrap; gap: var(--pi-space-3, 8px); }
      .pi-voice-page .switch, .pi-voice-page .own-button { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 36px; box-sizing: border-box; padding: 0 12px; border: 1px solid var(--pi-border); border-radius: 8px; background: var(--pi-surface); color: var(--pi-text); font: inherit; text-align: left; cursor: pointer; }
      .pi-voice-page .switch { width: 100%; }
      .pi-voice-page .own-button:disabled { cursor: default; opacity: 0.6; }
      .pi-voice-page fieldset { display: grid; gap: var(--pi-space-2, 6px); margin: 0; padding: 0; border: 0; min-width: 0; }
      .pi-voice-page legend { padding: 0; margin-bottom: var(--pi-space-2, 6px); font-weight: 600; }
      .pi-voice-page .option { display: grid; grid-template-columns: auto 1fr; align-items: start; gap: 2px 10px; min-height: 36px; box-sizing: border-box; padding: 8px 12px; border: 1px solid var(--pi-border); border-radius: 8px; cursor: pointer; }
      .pi-voice-page .option input { margin: 3px 0 0; }
      .pi-voice-page .option.disabled { cursor: default; color: var(--pi-muted); }
      .pi-voice-page .option .note { grid-column: 2; }
      .pi-voice-page .entries { display: grid; gap: var(--pi-space-3, 8px); margin: 0; padding: 0; list-style: none; }
      .pi-voice-page .entry { box-sizing: border-box; min-width: 0; padding: var(--pi-space-3, 8px) var(--pi-space-4, 12px); border: 1px solid var(--pi-border); border-radius: var(--pi-radius-lg, 10px); white-space: pre-wrap; overflow-wrap: anywhere; }
      .pi-voice-page .entry .who { display: block; margin-bottom: 2px; color: var(--pi-muted); font-size: 0.85em; font-weight: 600; white-space: normal; }
      .pi-voice-page .entry.owner { background: var(--pi-msg-user-bg, var(--pi-selection-bg)); border-color: var(--pi-msg-user-border, var(--pi-accent-border)); }
      .pi-voice-page .entry.voice { background: var(--pi-msg-assistant-bg, var(--pi-surface)); border-color: var(--pi-msg-assistant-border, var(--pi-border)); }
      .pi-voice-page .entry.draft-written, .pi-voice-page .entry.sent { background: var(--pi-msg-user-bg, var(--pi-selection-bg)); border-color: var(--pi-msg-user-border, var(--pi-accent-border)); border-style: dashed; }
      .pi-voice-page .entry.sent { border-style: solid; }
      .pi-voice-page .entry.ignored { color: var(--pi-muted); border-style: dashed; }
      @media (pointer: coarse) {
        .pi-voice-page .switch, .pi-voice-page .own-button, .pi-voice-page .option { min-height: 44px; }
      }
    </style>
    <div class="pi-voice-page">
      <section>
        <h2>This device</h2>
        ${view.readReplies === void 0 ? html`<p class="note">Reading replies as they end needs a newer PI WEB.</p>` : html`<button type="button" class="switch" role="switch" aria-checked=${String(view.readReplies)} @click=${actions.toggleReadReplies}>
              <span>Read replies aloud</span><span>${view.readReplies ? "On" : "Off"}</span>
            </button>
            <p class="note">Each reply that ends while PI WEB is on screen, on this device only.</p>`}
        ${view.sessionOnScreen ? html`<div class="actions">${view.reading.active ? button({ label: "Stop reading", run: actions.stopReading }) : button({ label: "Read the last reply", run: actions.readLastReply })}</div>` : null}
        ${view.reading.line === void 0 ? null : statusLine(view.reading.line)}
        <p class="note">${view.engineLine}</p>
      </section>
      ${view.dictation === void 0 ? null : html`<section>
        <h2>Dictate</h2>
        ${view.dictation === "no-session" ? html`<p class="line">Open a session to dictate into its draft.</p>` : html`<div class="actions">${button({ label: view.dictation.label, disabled: view.dictation.disabled, run: actions.toggleDictation })}</div>
            ${view.dictation.line === void 0 ? null : statusLine(view.dictation.line)}
            <p class="note">What you say is written into this session's draft.</p>`}
      </section>`}
      <section>
        <h2>Conversation</h2>
        ${view.model === void 0 ? null : statusLine(view.model)}
        ${view.conversation.kind === "unavailable" ? statusLine(view.conversation.line) : html`<fieldset>
              <legend>Send mode</legend>
              <label class="option"><input type="radio" name="pi-voice-send-mode" .checked=${view.sendMode.mode === "draft"} @change=${() => {
    actions.chooseSendMode("draft");
  }}><span>Draft</span>
                <span class="note">${ASSISTANT_LABEL} writes what you agree on into the draft; you send it with Send, or by saying "send it" (发送).</span></label>
              <label class=${view.sendMode.autoSend === true ? "option" : "option disabled"}><input type="radio" name="pi-voice-send-mode" .checked=${view.sendMode.mode === "auto"} ?disabled=${view.sendMode.autoSend !== true} @change=${() => {
    actions.chooseSendMode("auto");
  }}><span>Auto send</span>
                <span class="note">${ASSISTANT_LABEL} may also send the draft when it judges you agreed, and says what it sent.${view.sendMode.autoSend === false ? " Needs a newer version of this plugin on this machine." : ""} Changes apply from your next words.</span></label>
            </fieldset>
            <fieldset>
              <legend>While ${ASSISTANT_LABEL} speaks</legend>
              <label class="option"><input type="radio" name="pi-voice-duplex" .checked=${view.duplex === "auto-pause"} @change=${() => {
    actions.chooseDuplex("auto-pause");
  }}><span>Pause listening</span>
                <span class="note">The microphone pauses while ${ASSISTANT_LABEL} speaks and listens again when it stops.</span></label>
              <label class="option"><input type="radio" name="pi-voice-duplex" .checked=${view.duplex === "barge-in"} @change=${() => {
    actions.chooseDuplex("barge-in");
  }}><span>Keep listening</span>
                <span class="note">Speak to cut in: ${ASSISTANT_LABEL} stops at once and hears you. Works best with headphones.</span></label>
            </fieldset>
            <div class="actions">${view.conversation.kind === "on" ? html`${button({ label: "End conversation", run: actions.end })}${view.conversation.speaking ? button({ label: "Stop speaking", run: actions.stopSpeaking }) : null}${view.conversation.keptOut ? button({ label: `Use ${ASSISTANT_LABEL}'s draft`, run: actions.useProposal }) : null}` : button({ label: "Start conversation", primary: true, disabled: !view.conversation.canStart, run: actions.start })}</div>
            ${view.conversation.kind === "off" && view.conversation.why !== void 0 ? html`<p class="note">${view.conversation.why}</p>` : null}
            ${view.conversation.kind === "on" && view.conversation.state !== void 0 ? statusLine(view.conversation.state) : null}
            <p class="note">${ASSISTANT_LABEL} tells you what it did when a reply ends and talks it over with you; what you agree on becomes the draft. While the conversation is on, the microphone listens all the time, except while you dictate.</p>`}
      </section>
      <section>
        <h2>Preview</h2>
        ${view.log === void 0 || view.log.length === 0 ? html`<p class="line">Nothing said yet.</p>` : html`<ol class="entries">${view.log.map((entry) => {
    const label = LOG_LABELS[entry.kind];
    return html`<li class=${`entry ${entry.kind}`}><span class="who">${label.mark === void 0 ? label.who : `${label.who} \xB7 ${label.mark}`}</span>${entry.text}</li>`;
  })}</ol>`}
        <p class="note">Kept in this page only, until the conversation ends.</p>
      </section>
    </div>`;
}

// src/lib/azureTextToSpeech.ts
var OUTPUT_FORMAT = "audio-24khz-48kbitrate-mono-mp3";
var XML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };
function escapeXml(text) {
  return text.replace(/[&<>"']/gu, (character) => XML_ESCAPES[character] ?? character);
}
function voiceLocale(voice) {
  return voice.split("-").slice(0, 2).join("-");
}
function azureSpeechSsml(text, voice) {
  return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${escapeXml(voiceLocale(voice))}"><voice name="${escapeXml(voice)}">${escapeXml(text)}</voice></speak>`;
}
function azureSpeechEndpoint(region) {
  return `https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`;
}
async function synthesizeAzureSpeech(request, signal, fetchImpl) {
  const response = await fetchImpl(azureSpeechEndpoint(request.credential.region), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${request.credential.token}`,
      "Content-Type": "application/ssml+xml",
      "X-Microsoft-OutputFormat": OUTPUT_FORMAT
    },
    body: azureSpeechSsml(request.text, request.voice),
    signal
  });
  if (!response.ok) throw new Error(`Azure Speech answered ${String(response.status)}`);
  return await response.blob();
}

// src/lib/speechEngines.ts
var SILENCE = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=";
function playThroughElement(audio, blob) {
  return (signal) => new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const settle = (error) => {
      audio.onended = null;
      audio.onerror = null;
      signal.removeEventListener("abort", onAbort);
      URL.revokeObjectURL(url);
      if (error === void 0) resolve();
      else reject(error);
    };
    const onAbort = () => {
      audio.pause();
      settle();
    };
    if (signal.aborted) {
      settle();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    audio.onended = () => {
      settle();
    };
    audio.onerror = () => {
      settle(new Error("the audio could not be played"));
    };
    audio.src = url;
    audio.play().catch((error) => {
      settle(error);
    });
  });
}
function createAzureSpeechEngine(deps) {
  let unlocked = false;
  return {
    unlock: () => {
      if (unlocked) return;
      unlocked = true;
      const audio = deps.audio();
      if (!audio.paused) return;
      audio.src = SILENCE;
      audio.play().catch(() => void 0);
    },
    open: async () => {
      const credential = await deps.requestToken();
      const voice = deps.voice();
      return async (text, signal) => {
        const blob = await synthesizeAzureSpeech({ credential, voice, text }, signal, deps.fetch);
        return playThroughElement(deps.audio(), blob);
      };
    }
  };
}
function createBrowserSpeechEngine(synthesis) {
  let unlocked = false;
  return {
    unlock: () => {
      if (unlocked) return;
      unlocked = true;
      synthesis.speak(new SpeechSynthesisUtterance(""));
    },
    open: () => Promise.resolve((text) => Promise.resolve((signal) => new Promise((resolve, reject) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = speechLanguage(text) === "zh" ? "zh-CN" : "en-US";
      const onAbort = () => {
        synthesis.cancel();
        resolve();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      utterance.onend = () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      };
      utterance.onerror = (event) => {
        signal.removeEventListener("abort", onAbort);
        if (event.error === "interrupted" || event.error === "canceled") resolve();
        else if (event.error === "not-allowed") reject(new DOMException("the browser voice needs a tap first", "NotAllowedError"));
        else reject(new Error(`the browser voice failed (${event.error})`));
      };
      synthesis.speak(utterance);
    })))
  };
}

// src/sessionComposer.ts
function scopeKey2(composer) {
  const { machineId, sessionId } = composer;
  return machineId === void 0 || sessionId === void 0 ? void 0 : JSON.stringify([machineId, sessionId]);
}
function createSessionComposers() {
  const pages = /* @__PURE__ */ new Map();
  const newest = /* @__PURE__ */ new Map();
  let drawn;
  return {
    note: (composer) => {
      drawn = composer;
      const key = scopeKey2(composer);
      if (key !== void 0 && composer.signal?.aborted !== true) newest.set(key, composer);
    },
    notePage: (scope, composer) => {
      const key = scopeKey2(scope);
      if (key !== void 0) pages.set(key, composer);
    },
    forSession: (scope) => {
      const key = scopeKey2(scope);
      if (key === void 0) return void 0;
      if (pages.has(key)) {
        const page = () => pages.get(key);
        return {
          get draft() {
            return page()?.draft() ?? "";
          },
          replaceDraft: (text) => {
            page()?.setDraft(text);
          },
          send: () => page()?.send() ?? Promise.resolve("left")
        };
      }
      if (!newest.has(key)) return void 0;
      const current = () => newest.get(key);
      return {
        get draft() {
          return current()?.draft ?? "";
        },
        replaceDraft: (text) => {
          current()?.replaceDraft(text);
        },
        get send() {
          return current()?.send;
        }
      };
    },
    redraw: () => {
      if (pages.size === 0) drawn?.requestUpdate();
    }
  };
}

// src/pageDictation.ts
function pageDictationTarget(scope, composer, requestUpdate, left) {
  return {
    machineId: scope.machineId,
    sessionId: scope.sessionId,
    get draft() {
      return composer.draft();
    },
    insertText: (text) => {
      composer.insertText(text);
    },
    replaceDraft: (text) => {
      composer.setDraft(text);
    },
    requestUpdate,
    signal: left
  };
}
function pageDictationView(state, line) {
  return { label: isVoiceCaptureActive(state) ? "Stop dictating" : "Dictate", disabled: state.kind === "transcribing", line };
}

// src/readAloud.ts
var READ_REPLIES_KEY = "pi-web-voice.read-replies";
var DUPLEX_KEY = "pi-web-voice.duplex";
var SEND_MODE_KEY = "pi-web-voice.send-mode";
var REPLY_NOTICES = {
  "no-text": { text: "The last reply has no text to read", severity: "info" },
  "not-ready": { text: "This machine is still starting; try again", severity: "info" },
  unreadable: { text: "This session's transcript cannot be read", severity: "problem" },
  unsupported: { text: "Reading the last reply needs a newer PI WEB on this machine", severity: "problem" }
};
var NO_CWD_LINE2 = { text: "Cannot read this reply here", severity: "problem" };
var UNKNOWN_END_LINE = { text: "Could not tell how the run ended; tap Read the last reply to hear it", severity: "info" };
function isReplyNoticeKind(kind) {
  return Object.hasOwn(REPLY_NOTICES, kind);
}
function field2(value, key) {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : void 0;
}
function scopeKey3(scope) {
  return JSON.stringify([scope.machineId, scope.sessionId]);
}
function factScope(session) {
  return { machineId: session.machineId, sessionId: session.sessionId };
}
function composerScope(composer) {
  const { machineId, sessionId } = composer;
  return machineId === void 0 || sessionId === void 0 ? void 0 : { machineId, sessionId };
}
function switchOn(key) {
  try {
    return localStorage.getItem(key) === "on";
  } catch {
    return false;
  }
}
function storeSwitch(key, on) {
  try {
    if (on) localStorage.setItem(key, "on");
    else localStorage.removeItem(key);
  } catch {
  }
}
function storedSendMode() {
  try {
    return localStorage.getItem(SEND_MODE_KEY) === "auto" ? "auto" : "draft";
  } catch {
    return "draft";
  }
}
function storeSendMode(mode) {
  try {
    if (mode === "auto") localStorage.setItem(SEND_MODE_KEY, "auto");
    else localStorage.removeItem(SEND_MODE_KEY);
  } catch {
  }
}
function storedDuplex() {
  try {
    return localStorage.getItem(DUPLEX_KEY) === "barge-in" ? "barge-in" : "auto-pause";
  } catch {
    return "auto-pause";
  }
}
function storeDuplex(duplex) {
  try {
    if (duplex === "barge-in") localStorage.setItem(DUPLEX_KEY, "barge-in");
    else localStorage.removeItem(DUPLEX_KEY);
  } catch {
  }
}
function readRepliesOn() {
  return switchOn(READ_REPLIES_KEY);
}
function pageVisible2() {
  return typeof document === "undefined" || document.visibilityState === "visible";
}
function createReadAloud(context, deps) {
  const { html, svg } = context;
  let ownMachineId;
  let onScreen;
  let redrawPage;
  const composers = createSessionComposers();
  let model;
  let audio;
  const cwds = /* @__PURE__ */ new Map();
  const leaving = /* @__PURE__ */ new Map();
  function leftSignal(scope) {
    const key = scopeKey3(scope);
    const known = leaving.get(key);
    if (known !== void 0) return known.signal;
    const controller = new AbortController();
    leaving.set(key, controller);
    return controller.signal;
  }
  const azure = createAzureSpeechEngine({
    audio: () => audio ??= new Audio(),
    requestToken: deps.requestToken,
    voice: () => deps.settings().voice,
    fetch: globalThis.fetch.bind(globalThis)
  });
  const browserVoice = typeof speechSynthesis === "undefined" ? void 0 : createBrowserSpeechEngine(speechSynthesis);
  const speechless = { unlock: () => void 0, open: () => Promise.reject(new Error("this browser cannot speak")) };
  function engine() {
    return deps.settings().engine === "azure" ? azure : browserVoice;
  }
  const player = new ReadAloudPlayer({
    engine: () => engine() ?? speechless,
    maxChars: () => deps.settings().maxChars,
    onChange: () => {
      redraw();
    },
    describeError
  });
  const conversation = createConversation(context, {
    player,
    unlockSpeech: () => {
      engine()?.unlock();
    },
    voiceLanguage: () => deps.settings().voice.startsWith("zh") ? "zh" : "en",
    listening: deps.listening,
    sendMode,
    duplex: storedDuplex,
    boardStreaming: (scope) => context.fleet?.sessions(scope.machineId).sessions.find((session) => session.sessionId === scope.sessionId)?.streaming,
    redraw: () => {
      redraw();
    }
  });
  function sendMode() {
    return model?.autoSend === true ? storedSendMode() : "draft";
  }
  function redraw() {
    composers.redraw();
    redrawPage?.();
  }
  function rememberCwd(scope, cwd) {
    if (cwd !== void 0 && cwd !== "") cwds.set(scopeKey3(scope), cwd);
  }
  function cwdOf(scope) {
    return cwds.get(scopeKey3(scope)) ?? context.fleet?.sessions(scope.machineId).sessions.find((session) => session.sessionId === scope.sessionId)?.cwd;
  }
  function learnComposer(composer) {
    ownMachineId ??= composer.machineId;
    const scope = composerScope(composer);
    if (scope !== void 0 && composer.signal?.aborted !== true) onScreen = scope;
    composers.note(composer);
  }
  async function latestReplyWords(scope, cwd) {
    if (cwd === void 0) return { kind: "notice", line: NO_CWD_LINE2 };
    if (context.callOperation === void 0) return { kind: "notice", line: REPLY_NOTICES.unsupported };
    const answer = await context.callOperation("reply.latest", { sessionId: scope.sessionId, cwd });
    const kind = field2(answer, "kind");
    const text = field2(answer, "text");
    if (kind === "reply" && typeof text === "string") return { kind: "speak", text };
    if (typeof kind === "string" && isReplyNoticeKind(kind)) return { kind: "notice", line: REPLY_NOTICES[kind] };
    throw new Error("the machine's answer about the last reply was not understood");
  }
  function readLastReply(scope, cwd) {
    player.read({ scope, source: { kind: "reply" }, words: () => latestReplyWords(scope, cwd) });
  }
  const runEndExecutors = {
    "read-reply": readLastReply,
    "say-failed": (scope) => {
      const text = runFailedSentence(deps.settings().voice.startsWith("zh") ? "zh" : "en");
      player.read({ scope, source: { kind: "reply" }, words: () => Promise.resolve({ kind: "speak", text }) });
    },
    "report-unknown": (scope) => {
      player.notice(scope, UNKNOWN_END_LINE);
    },
    silent: () => void 0
  };
  function onRunEnded(fact) {
    const scope = factScope(fact.session);
    rememberCwd(scope, fact.session.cwd);
    const onScreenHere = scope.machineId === ownMachineId && sameScope(onScreen, scope);
    if (onScreenHere && fact.outcome === "stopped") player.runStopped(scope);
    conversation.runEnded(scope, fact.outcome);
    if (!onScreenHere || conversation.isOn(scope)) return;
    const reading = runEndReading({ outcome: fact.outcome, askedBy: fact.askedBy, readReplies: readRepliesOn(), pageVisible: pageVisible2() });
    runEndExecutors[reading](scope, fact.session.cwd);
  }
  const onVisibilityChange = () => {
    if (!pageVisible2()) player.pageHidden();
  };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibilityChange);
  const unsubscribers = [
    context.sessions?.onDidStartRun((fact) => {
      rememberCwd(factScope(fact.session), fact.session.cwd);
      player.runStarted(factScope(fact.session));
      conversation.runStarted(factScope(fact.session));
    }),
    context.sessions?.onDidEndRun(onRunEnded),
    context.on?.("session-selected", (event) => {
      if (event.machineId !== void 0) onScreen = { machineId: event.machineId, sessionId: event.sessionId };
    }),
    context.on?.("session-left", (event) => {
      if (sameScope(onScreen, event)) onScreen = void 0;
      if (event.machineId !== void 0) {
        const key = scopeKey3({ machineId: event.machineId, sessionId: event.sessionId });
        leaving.get(key)?.abort();
        leaving.delete(key);
      }
      player.sessionLeft(event);
      conversation.sessionLeft(event);
    })
  ];
  const icons = {
    rowSpeaker: svg`<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H3v6h3l5 4z"></path><path d="M15.5 8.5a5 5 0 0 1 0 7"></path><path d="M18.5 5.5a9 9 0 0 1 0 13"></path></svg>`,
    rowStop: svg`<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="6" width="12" height="12" rx="2"></rect></svg>`
  };
  function engineLabel() {
    const settings = deps.settings();
    return settings.engine === "azure" ? `Speaks with the Azure voice ${settings.voice}.` : "Speaks with the browser voice (lower quality).";
  }
  function rowScope(row) {
    return { machineId: row.machineId, sessionId: row.sessionId };
  }
  function rowSource(row) {
    return { kind: "message", messageId: row.messageId };
  }
  const messageAction = {
    id: "read-aloud",
    title: "Read aloud",
    icon: icons.rowSpeaker,
    roles: ["assistant"],
    available: (row) => {
      ownMachineId ??= row.machineId;
      rememberCwd(rowScope(row), row.cwd);
      return engine() !== void 0 && !row.streaming;
    },
    presentation: (row) => player.isReading(rowScope(row), rowSource(row)) ? { title: "Stop reading", icon: icons.rowStop, pressed: true } : { pressed: false },
    run: (row) => {
      engine()?.unlock();
      if (player.isReading(rowScope(row), rowSource(row))) {
        player.stopRequested();
        return;
      }
      const text = row.text;
      player.read({ scope: rowScope(row), source: rowSource(row), words: () => Promise.resolve({ kind: "speak", text }), onChange: row.requestUpdate });
    }
  };
  function askModel() {
    const call = context.callOperation;
    if (call === void 0) return;
    model = { line: { text: "Checking which model the conversation may use\u2026", severity: "info" }, blocksStart: false, autoSend: model?.autoSend };
    call("conversation.status").then((answer) => {
      model = modelReadiness(answer);
    }, (error) => {
      model = { line: { text: `Could not ask this machine which model the conversation may use: ${describeError(error)}`, severity: "problem" }, blocksStart: false, autoSend: void 0 };
    }).finally(redraw);
  }
  function describeError(error) {
    return context.ui?.describeError(error) ?? (error instanceof Error ? error.message : String(error));
  }
  function pageConversation(scope) {
    if (scope === void 0) return { kind: "unavailable", line: { text: "Open a session to start a conversation.", severity: "info" } };
    const cannotListen = deps.listening.unavailable();
    if (cannotListen !== void 0) return { kind: "unavailable", line: { text: cannotListen, severity: "problem" } };
    if (!conversation.offered()) return { kind: "unavailable", line: { text: "Conversation needs a newer PI WEB.", severity: "problem" } };
    const controls = conversation.controls(scope);
    if (controls !== void 0) return { kind: "on", state: conversation.status(scope), ...controls };
    if (model?.blocksStart === true) return { kind: "off", canStart: false, why: void 0 };
    if (composers.forSession(scope) === void 0) {
      return { kind: "off", canStart: false, why: "Conversation writes into this session's composer; open its chat first." };
    }
    return { kind: "off", canStart: true, why: void 0 };
  }
  function pageScope(panel) {
    const session = panel.state?.selectedSession;
    if (session?.id === void 0) return { scope: void 0, cwd: void 0 };
    const scope = { machineId: panel.machine.id, sessionId: session.id };
    rememberCwd(scope, session.cwd);
    return { scope, cwd: cwdOf(scope) };
  }
  defineVoicePageOpened();
  const page = {
    id: VOICE_PAGE_ID,
    title: "Voice",
    icon: icons.rowSpeaker,
    order: 70,
    render: (panel) => {
      redrawPage = () => {
        panel.host.requestRender();
      };
      ownMachineId ??= panel.machine.id;
      const { scope, cwd } = pageScope(panel);
      if (scope !== void 0 && panel.composer !== void 0) composers.notePage(scope, panel.composer);
      const conversationView = pageConversation(scope);
      const dictationTarget = scope !== void 0 && panel.composer !== void 0 && deps.dictation.offered() ? pageDictationTarget(scope, panel.composer, redraw, leftSignal(scope)) : void 0;
      const view = {
        sessionOnScreen: scope !== void 0,
        engineLine: engineLabel(),
        reading: conversation.isOn(scope) ? { active: false, line: void 0 } : { active: player.isReading(scope), line: player.status(scope) },
        readReplies: context.sessions === void 0 ? void 0 : readRepliesOn(),
        model: conversationView.kind === "unavailable" ? void 0 : model?.line,
        sendMode: { mode: sendMode(), autoSend: model?.autoSend },
        duplex: storedDuplex(),
        dictation: !deps.dictation.offered() ? void 0 : scope === void 0 || dictationTarget === void 0 ? "no-session" : deps.dictation.view(scope),
        conversation: conversationView,
        log: conversation.log(scope)
      };
      return renderVoicePage(html, context.ui, view, {
        opened: askModel,
        toggleReadReplies: () => {
          storeSwitch(READ_REPLIES_KEY, !readRepliesOn());
          redraw();
        },
        readLastReply: () => {
          engine()?.unlock();
          if (scope !== void 0) readLastReply(scope, cwd);
        },
        start: () => {
          const composer = scope === void 0 ? void 0 : composers.forSession(scope);
          if (scope === void 0 || composer === void 0) return;
          conversation.start(composer, scope, cwd);
        },
        stopReading: () => {
          player.stopRequested();
        },
        toggleDictation: () => {
          if (dictationTarget !== void 0) void deps.dictation.toggle(dictationTarget);
        },
        end: () => {
          conversation.end(scope);
        },
        stopSpeaking: () => {
          conversation.stopSpeaking(scope);
        },
        useProposal: () => {
          conversation.useProposal(scope);
        },
        chooseSendMode: (mode) => {
          storeSendMode(mode);
          redraw();
        },
        chooseDuplex: (duplex) => {
          storeDuplex(duplex);
          conversation.duplexChanged();
          redraw();
        }
      });
    }
  };
  return {
    messageAction,
    page,
    composerSeen: learnComposer,
    micOpened: () => {
      player.micOpened();
    },
    dictationHoldsMic: (holds) => {
      conversation.dictationHoldsMic(holds);
    },
    dispose: () => {
      for (const unsubscribe of unsubscribers) unsubscribe?.();
      conversation.dispose();
      for (const controller of leaving.values()) controller.abort();
      leaving.clear();
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibilityChange);
      player.dispose();
      audio?.pause();
    }
  };
}

// src/composerVoice.ts
function dictationOffered(config) {
  return chooseDictationRoute(config).kind !== "unconfigured";
}
function dictationLabel(state, config) {
  return voiceCaptureLabel(state, { streaming: chooseDictationRoute(config).kind === "live" });
}
function dictationEnabled(state, context) {
  return context.sessionId !== void 0 && state.kind !== "transcribing";
}
function dictationStatus(state) {
  if (state.kind === "idle") return void 0;
  if (state.kind === "error") return { text: state.message, severity: "problem" };
  if (state.kind === "unavailable") return { text: state.reason, severity: "problem" };
  if (state.kind === "denied") return { text: "Microphone permission refused", severity: "problem" };
  if (state.kind === "transcribing") return { text: "Transcribing\u2026", severity: "info" };
  return { text: "Listening\u2026", severity: "info" };
}

// src/lib/dictationNotice.ts
var DictationNotice = class {
  constructor(changed) {
    this.changed = changed;
    this.disposed = false;
  }
  get status() {
    return this.line;
  }
  update(state) {
    if (this.disposed) return;
    this.clearTimer();
    const status = dictationStatus(state);
    if (status?.severity !== "problem") {
      this.line = status;
      return;
    }
    const notice = { ...status, dismiss: () => {
      this.retire(notice);
    } };
    this.line = notice;
    this.timer = setTimeout(() => {
      this.retire(notice);
    }, 5e3);
  }
  dispose() {
    this.disposed = true;
    this.clearTimer();
    const hadLine = this.line !== void 0;
    this.line = void 0;
    if (hadLine) this.changed();
  }
  retire(notice) {
    if (this.line !== notice) return;
    this.clearTimer();
    this.line = void 0;
    this.changed();
  }
  clearTimer() {
    if (this.timer !== void 0) clearTimeout(this.timer);
    this.timer = void 0;
  }
};

// src/pi-web-plugin.ts
function pagePresents(context, kind) {
  const presents = Reflect.get(context, "presents");
  return typeof presents !== "function" || presents.call(context, kind) !== false;
}
function composerScopeKey(composer) {
  return JSON.stringify([composer.machineId ?? null, composer.sessionId ?? null]);
}
var plugin = {
  apiVersion: 2,
  name: "Voice",
  activate: (context) => {
    let config = parseVoiceSettings(context.settings);
    let readAloudSettings = parseReadAloudSettings(context.settings);
    let endSilenceMs2 = conversationEndSilenceMs(context.settings);
    const runs = /* @__PURE__ */ new Set();
    function runOf(composer) {
      const key = composerScopeKey(composer);
      return [...runs].find((run) => composerScopeKey(run.composer) === key);
    }
    const unsubscribe = context.on?.("settings-changed", (event) => {
      config = parseVoiceSettings(event.settings);
      readAloudSettings = parseReadAloudSettings(event.settings);
      endSilenceMs2 = conversationEndSilenceMs(event.settings);
    });
    const callOperation = context.callOperation ?? (() => Promise.reject(new Error("This host does not offer plugin requests.")));
    const requestToken = speechTokenRequester(callOperation);
    function liveDictation(protocol, deps) {
      return new LiveDictation({
        requestToken: socketTokenRequester(callOperation, SPEECH_TOKEN_OPERATIONS[protocol]),
        openSocket: (url, protocols2) => new WebSocket(url, [...protocols2]),
        captureAudio: captureMicrophoneSamples,
        newRequestId: () => crypto.randomUUID().replaceAll("-", ""),
        ...deps
      }, protocol);
    }
    function createController(callbacks) {
      return new VoiceController({
        recorder: createBrowserVoiceRecorder(),
        requestToken,
        createLiveDictation: (onText, onError, protocol) => liveDictation(protocol, { onText, onError })
      }, callbacks);
    }
    function cannotListenThrough(route) {
      if (route.kind === "refused") return `Conversation listens through live transcription: ${route.reason}`;
      if (route.kind === "whole-clip") return "Conversation needs live transcription; set plugins.voice.settings.streaming (the endpoint is set already).";
      return "Conversation listens through live transcription; set plugins.voice.settings.endpoint and plugins.voice.settings.streaming.";
    }
    function listeningUnavailable() {
      const route = chooseDictationRoute(config);
      return route.kind === "live" ? void 0 : cannotListenThrough(route);
    }
    function openListening(callbacks) {
      const route = chooseDictationRoute(config);
      if (route.kind !== "live") {
        const reason = cannotListenThrough(route);
        queueMicrotask(() => {
          callbacks.onFailed(reason);
        });
        return { stop: () => void 0 };
      }
      const live = liveDictation(route.protocol, {
        onText: callbacks.onInterim,
        onError: callbacks.onFailed,
        utterances: { endSilenceMs: endSilenceMs2, onUtterance: callbacks.onUtterance },
        onEnded: callbacks.onEnded
      });
      void live.start(route.socketUrl);
      return { stop: () => {
        live.stop();
      } };
    }
    const pageDictation = {
      offered: () => dictationOffered(config) && !pagePresents(context, "composer"),
      view: (scope) => {
        const run = runOf(scope);
        return pageDictationView(run?.state ?? { kind: "idle" }, run?.notice.status);
      },
      toggle: async (target) => {
        if (!dictationOffered(config) || target.signal?.aborted === true) return;
        readAloud.micOpened();
        await runFor(target).controller.toggle(config);
      }
    };
    const readAloud = createReadAloud(context, {
      settings: () => readAloudSettings,
      requestToken,
      listening: { unavailable: listeningUnavailable, open: openListening },
      dictation: pageDictation
    });
    function startRun(composer) {
      const previous = runOf(composer);
      if (previous !== void 0) {
        previous.notice.dispose();
        runs.delete(previous);
      }
      let dictationBase;
      const run = {
        composer,
        notice: new DictationNotice(() => {
          composer.requestUpdate();
        }),
        state: { kind: "idle" },
        controller: createController({
          onState: (next) => {
            run.state = next;
            run.notice.update(next);
            if (next.kind !== "listening") dictationBase = void 0;
            if (next.kind === "idle") runs.delete(run);
            readAloud.dictationHoldsMic([...runs].some((each) => isVoiceCaptureActive(each.state)));
            composer.requestUpdate();
          },
          onTranscript: (text) => {
            dictationBase = void 0;
            composer.insertText(text);
          },
          onLiveTranscript: (text) => {
            dictationBase ??= composer.draft;
            composer.replaceDraft(draftWithDictation(dictationBase, text));
          }
        })
      };
      composer.signal?.addEventListener("abort", () => {
        run.notice.dispose();
        run.controller.cancel();
      }, { once: true });
      runs.add(run);
      return run;
    }
    function runFor(composer) {
      const current = runOf(composer);
      return current !== void 0 && isVoiceCaptureActive(current.state) ? current : startRun(composer);
    }
    return {
      contributions: {
        composer: [{
          id: "dictate",
          slot: "trailing",
          title: "Dictate",
          icon: context.svg`<svg class="prompt-action-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="9" y="3" width="6" height="11" rx="3"></rect><path d="M5 11a7 7 0 0 0 14 0"></path><path d="M12 18v3"></path></svg>`,
          // Also the one place read-aloud learns which composer is on screen:
          // nothing else is asked about every composer, offered or not.
          available: (composer) => {
            readAloud.composerSeen(composer);
            return dictationOffered(config);
          },
          enabled: (composer) => dictationEnabled(runOf(composer)?.state ?? { kind: "idle" }, composer),
          status: (composer) => {
            const run = runOf(composer);
            return run?.notice.status;
          },
          run: async (composer) => {
            if (!dictationOffered(config) || composer.signal?.aborted === true) return;
            readAloud.micOpened();
            await runFor(composer).controller.toggle(config);
          }
        }],
        messageActions: [readAloud.messageAction],
        workspacePanels: [readAloud.page]
      },
      dispose: () => {
        unsubscribe?.();
        readAloud.dispose();
        for (const run of runs.values()) {
          run.notice.dispose();
          run.controller.cancel();
        }
        runs.clear();
      }
    };
  }
};
var pi_web_plugin_default = plugin;
export {
  pi_web_plugin_default as default,
  dictationLabel
};
