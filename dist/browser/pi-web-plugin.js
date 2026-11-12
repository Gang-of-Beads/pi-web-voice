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
  if (type === "error") {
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
var UNSTREAMED_PROTOCOL_REASON = {
  browser: "This version streams only to Azure Speech.",
  "openai-realtime": "This version streams only to Azure Speech.",
  deepgram: "This version streams only to Azure Speech."
};
function resolveSpeechStreaming(config, languageHint) {
  if (config === void 0) return { kind: "unavailable", reason: "Live transcription is not configured." };
  if (config.protocol !== "azure-speech") return { kind: "unavailable", reason: UNSTREAMED_PROTOCOL_REASON[config.protocol] };
  const url = config.url?.trim();
  if (url === void 0 || url === "") {
    return { kind: "unavailable", reason: "Streaming transcription needs a socket url." };
  }
  const language = languageHint?.trim();
  const handshakeUrl = language === void 0 || language === "" ? url : `${url}${url.includes("?") ? "&" : "?"}language=${encodeURIComponent(language)}`;
  return {
    kind: "socket",
    protocol: config.protocol,
    url: handshakeUrl,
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

// src/lib/liveDictation.ts
var AZURE_SAMPLE_RATE = 16e3;
var LiveDictation = class _LiveDictation {
  constructor(deps, protocol = "azure-speech") {
    this.requestId = "";
    /** Bumped by every start and stop, so a start still waiting for its token after a stop never opens a socket. */
    this.generation = 0;
    this.deps = deps;
    this.protocol = protocol;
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
    const params = new URLSearchParams({ "X-ConnectionId": this.requestId });
    const separator = socketUrl.includes("?") ? "&" : "?";
    const handshakeUrl = `${socketUrl}${separator}Authorization=${encodeURIComponent(`Bearer ${credential.token}`)}&${params.toString()}`;
    const socket = this.deps.openSocket(handshakeUrl);
    this.socket = socket;
    socket.onmessage = (event) => {
      this.receive(event.data);
    };
    socket.onerror = () => {
      this.deps.onError("The dictation connection failed.");
    };
    socket.onopen = () => {
      socket.send(encodeAzureTextFrame("speech.config", this.requestId, {
        context: { system: { name: "pi-web" } }
      }));
      void this.beginCapture(socket);
    };
  }
  stop() {
    this.generation += 1;
    this.stopCapture?.();
    this.stopCapture = void 0;
    const socket = this.socket;
    this.socket = void 0;
    if (socket?.readyState === WebSocket.OPEN) {
      try {
        socket.send(encodeAzureAudioFrame(this.requestId, new Uint8Array(0)));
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
        const resampled = downsampleTo(samples, sampleRate, AZURE_SAMPLE_RATE);
        socket.send(encodeAzureAudioFrame(this.requestId, pcm16Bytes(floatToPcm16(resampled))));
      });
      if (this.socket === socket) this.stopCapture = stopCapture;
      else stopCapture();
    } catch (error) {
      this.deps.onError(`Could not use the microphone: ${messageOf(error)}`);
      this.stop();
    }
  }
  receive(data) {
    if (typeof data !== "string") return;
    const frame = decodeAzureFrame(data);
    if (frame?.body === void 0) return;
    const event = decodeSpeechStreamEvent(this.protocol, { ...frame.body, Type: frame.path });
    if (event === void 0) return;
    if (event.kind === "error") {
      this.deps.onError(event.message);
      return;
    }
    this.buffer.apply(event);
    this.deps.onText(this.buffer.text());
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
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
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
  if (typeof value !== "object" || value === null) throw new Error("The speech token response was not an object.");
  const record = { ...value };
  if (record["configured"] === false) {
    const reason = record["reason"];
    throw new Error(typeof reason === "string" && reason !== "" ? reason : "Azure Speech is not configured on this machine.");
  }
  const token = record["token"];
  const region = record["region"];
  if (typeof token !== "string" || token === "") throw new Error("The speech token response carried no token.");
  if (typeof region !== "string" || region === "") throw new Error("The speech token response carried no region.");
  return { token, region };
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
  return plan.kind === "socket" ? { kind: "live", socketUrl: plan.url } : { kind: "refused", reason: plan.reason };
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
function transcriberFetch() {
  return globalThis.fetch.bind(globalThis);
}
var VoiceController = class {
  constructor(deps, callbacks) {
    this.deps = deps;
    this.callbacks = callbacks;
    this.state = { kind: "idle" };
    this.elapsedMs = 0;
    /** Bumped by each start, so a start that awaited past a stop or a newer start gives up. */
    this.captureAttempt = 0;
    this.routeStarters = {
      live: async (route) => {
        if (route.kind === "live") await this.startLive(route.socketUrl);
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
      this.closeLive();
      this.deps.recorder.cancel();
      this.setState({ kind: "idle" });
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
   * End capture the way a tap would: what was said is kept and the microphone
   * is released. Used when the composer leaves the session the dictation
   * started in.
   */
  async stop() {
    if (isVoiceCaptureActive(this.state)) await this.toggle(this.activeConfig);
  }
  closeLive() {
    const live = this.live;
    if (live === void 0) return;
    this.live = void 0;
    live.stop();
  }
  async startLive(socketUrl) {
    const create = this.deps.createLiveDictation;
    if (create === void 0) {
      this.setState({ kind: "unavailable", reason: "This page cannot stream dictation." });
      return;
    }
    this.elapsedMs = 0;
    this.setState({ kind: "listening" });
    this.live = create(
      (text) => {
        (this.callbacks.onLiveTranscript ?? this.callbacks.onTranscript)(text);
      },
      (message) => {
        this.failLive(message);
      }
    );
    try {
      await this.live.start(socketUrl);
    } catch (error) {
      this.failLive(`Live transcription failed: ${errorText2(error)}`);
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
      this.deps.recorder.cancel();
    }
    this.setState(next);
  }
  async finish(config) {
    this.setState({ kind: "transcribing" });
    let audio;
    try {
      audio = await this.deps.recorder.stop();
    } catch (error) {
      this.setState({ kind: "error", message: `Recording failed: ${errorText2(error)}` });
      return;
    }
    if (!isDictationConfigured(config)) {
      this.setState({ kind: "unavailable", reason: "Dictation is not configured." });
      return;
    }
    const transcribe = this.deps.transcribe ?? transcribeAudio;
    const result = await transcribe(audio, config, {
      fetch: this.deps.fetch ?? transcriberFetch(),
      ...this.bearerToken === void 0 ? {} : { bearerToken: this.bearerToken }
    });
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
  const azureSpeech = settings["azureSpeech"];
  return {
    endpoint,
    ...typeof model === "string" ? { model } : {},
    ...typeof language === "string" ? { language } : {},
    ...streaming === void 0 ? {} : { streaming },
    ...typeof azureSpeech === "object" && azureSpeech !== null ? { authorization: "speech-token" } : {}
  };
}
function parseStreaming(value) {
  if (typeof value !== "object" || value === null) return void 0;
  const record = { ...value };
  const protocol = record["protocol"];
  if (typeof protocol !== "string" || !isProtocol(protocol)) return void 0;
  const url = record["url"];
  const model = record["model"];
  return {
    protocol,
    ...typeof url === "string" ? { url } : {},
    ...typeof model === "string" ? { model } : {}
  };
}
function isProtocol(value) {
  return protocols.some((candidate) => candidate === value);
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
    this.line = void 0;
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
function composerScopeKey(composer) {
  return JSON.stringify([composer.machineId ?? null, composer.sessionId ?? null]);
}
var plugin = {
  apiVersion: 2,
  name: "Voice",
  activate: (context) => {
    let config = parseVoiceSettings(context.settings);
    const runs = /* @__PURE__ */ new Set();
    function runOf(composer) {
      const key = composerScopeKey(composer);
      return [...runs].find((run) => composerScopeKey(run.composer) === key);
    }
    const unsubscribe = context.on?.("settings-changed", (event) => {
      config = parseVoiceSettings(event.settings);
    });
    const requestToken = speechTokenRequester(context.callOperation ?? (() => Promise.reject(new Error("This host does not offer plugin requests."))));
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
        controller: new VoiceController(
          {
            recorder: createBrowserVoiceRecorder(),
            requestToken,
            createLiveDictation: (onText, onError) => new LiveDictation({
              requestToken,
              openSocket: (url) => new WebSocket(url),
              captureAudio: captureMicrophoneSamples,
              onText,
              onError,
              newRequestId: () => crypto.randomUUID().replaceAll("-", "")
            })
          },
          {
            onState: (next) => {
              run.state = next;
              run.notice.update(next);
              if (next.kind !== "listening") dictationBase = void 0;
              if (next.kind === "idle") runs.delete(run);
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
          }
        )
      };
      composer.signal?.addEventListener("abort", () => {
        run.notice.dispose();
        void run.controller.stop();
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
          available: () => dictationOffered(config),
          enabled: (composer) => dictationEnabled(runOf(composer)?.state ?? { kind: "idle" }, composer),
          status: (composer) => {
            const run = runOf(composer);
            return run?.notice.status;
          },
          run: async (composer) => {
            if (!dictationOffered(config) || composer.signal?.aborted === true) return;
            await runFor(composer).controller.toggle(config);
          }
        }]
      },
      dispose: () => {
        unsubscribe?.();
        for (const run of runs.values()) {
          run.notice.dispose();
          void run.controller.stop();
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
