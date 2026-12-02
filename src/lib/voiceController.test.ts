// @vitest-environment happy-dom

import { describe, expect, it, vi } from "vitest";
import type { PiWebSpeechToTextConfig } from "./voiceConfig";
import type { VoiceCaptureState } from "./voiceCapture";
import { VoiceController, type VoiceRecorder } from "./voiceController";

const config: PiWebSpeechToTextConfig = { endpoint: "http://127.0.0.1:9000/transcribe" };

function harness(options: {
  transcript?: string;
  transcribeError?: string;
  startError?: Error | (() => Error | undefined);
  stopError?: Error;
} = {}) {
  const states: VoiceCaptureState[] = [];
  const transcripts: string[] = [];
  let emit: ((level: number, elapsedMs: number) => void) | undefined;
  const cancel = vi.fn();
  const stop = vi.fn(() => options.stopError !== undefined
    ? Promise.reject(options.stopError)
    : Promise.resolve(new Blob(["audio"])));

  const recorder: VoiceRecorder = {
    start: (onFrame) => {
      const startError = typeof options.startError === "function" ? options.startError() : options.startError;
      if (startError !== undefined) return Promise.reject(startError);
      emit = onFrame;
      return Promise.resolve();
    },
    stop,
    cancel,
  };

  const controller = new VoiceController(
    {
      recorder,
      transcribe: () => Promise.resolve(options.transcribeError !== undefined
        ? { ok: false as const, message: options.transcribeError }
        : { ok: true as const, text: options.transcript ?? "hello" }),
    },
    { onState: (state) => states.push(state), onTranscript: (text) => transcripts.push(text) },
  );
  return { controller, states, transcripts, cancel, stop, frame: (level: number, ms = 100) => emit?.(level, ms) };
}

describe("VoiceController", () => {
  it("refuses to touch the microphone when dictation is unconfigured", async () => {
    const h = harness();
    await h.controller.toggle(undefined);

    expect(h.controller.getState()).toEqual({ kind: "unavailable", reason: "Dictation is not configured." });
    expect(h.stop).not.toHaveBeenCalled();
  });

  it("starts listening on the first tap", async () => {
    const h = harness();
    await h.controller.toggle(config);
    expect(h.controller.getState()).toEqual({ kind: "listening" });
  });

  it("transcribes once speech starts and stops", async () => {
    const h = harness({ transcript: "hello there" });
    await h.controller.toggle(config);

    h.frame(0.5);
    for (let i = 0; i < 10; i += 1) h.frame(0.001);
    await vi.waitFor(() => { expect(h.transcripts).toEqual(["hello there"]); });

    expect(h.controller.getState()).toEqual({ kind: "idle" });
  });

  it("hands the text to the caller rather than sending it", async () => {
    const h = harness({ transcript: "draft this" });
    await h.controller.toggle(config);
    h.frame(0.5);
    for (let i = 0; i < 10; i += 1) h.frame(0.001);

    await vi.waitFor(() => { expect(h.transcripts).toEqual(["draft this"]); });
  });

  it("releases the device when the user taps away before speaking", async () => {
    const h = harness();
    await h.controller.toggle(config);
    await h.controller.toggle(config);

    expect(h.cancel).toHaveBeenCalled();
    expect(h.controller.getState()).toEqual({ kind: "idle" });
    expect(h.stop).not.toHaveBeenCalled();
  });

  it("keeps what was said when stopped mid-utterance", async () => {
    const h = harness({ transcript: "partial thought" });
    await h.controller.toggle(config);
    h.frame(0.5);
    await h.controller.toggle(config);

    await vi.waitFor(() => { expect(h.transcripts).toEqual(["partial thought"]); });
  });

  it("reports a denied microphone distinctly", async () => {
    const denied = Object.assign(new Error("denied"), { name: "NotAllowedError" });
    const h = harness({ startError: denied });
    await h.controller.toggle(config);

    expect(h.controller.getState()).toEqual({ kind: "denied" });
  });

  it("lets a refusal retire too, since a tap retries it the same way", async () => {
    vi.useFakeTimers();
    try {
      const denied = Object.assign(new Error("denied"), { name: "NotAllowedError" });
      const h = harness({ startError: denied });
      await h.controller.toggle(config);
      expect(h.controller.getState()).toEqual({ kind: "denied" });

      vi.advanceTimersByTime(9_000);
      expect(h.controller.getState()).toEqual({ kind: "idle" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("surfaces any other microphone failure instead of hanging on listening", async () => {
    const h = harness({ startError: new Error("no device") });
    await h.controller.toggle(config);

    expect(h.controller.getState()).toMatchObject({ kind: "error" });
  });

  it("surfaces a transcription failure", async () => {
    const h = harness({ transcribeError: "Transcription failed (503)." });
    await h.controller.toggle(config);
    h.frame(0.5);
    for (let i = 0; i < 10; i += 1) h.frame(0.001);

    await vi.waitFor(() => {
      expect(h.controller.getState()).toEqual({ kind: "error", message: "Transcription failed (503)." });
    });
  });

  it("surfaces a recording failure", async () => {
    const h = harness({ stopError: new Error("stream closed") });
    await h.controller.toggle(config);
    h.frame(0.5);
    await h.controller.toggle(config);

    await vi.waitFor(() => { expect(h.controller.getState()).toMatchObject({ kind: "error" }); });
  });

  it("lets a failure retire on its own instead of sitting under the composer", async () => {
    vi.useFakeTimers();
    try {
      const h = harness({ startError: new Error("fetch failed") });
      await h.controller.toggle(config);
      expect(h.controller.getState()).toEqual({ kind: "error", message: "Microphone unavailable: fetch failed" });

      // Readable for a while...
      vi.advanceTimersByTime(5_000);
      expect(h.controller.getState()).toEqual({ kind: "error", message: "Microphone unavailable: fetch failed" });

      // ...then gone, so the control looks idle rather than broken.
      vi.advanceTimersByTime(4_000);
      expect(h.controller.getState()).toEqual({ kind: "idle" });
      expect(h.states.map((state) => state.kind)).toEqual(["listening", "error", "idle"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a newer state when an older failure's timer runs out", async () => {
    vi.useFakeTimers();
    try {
      let attempts = 0;
      const h = harness({ startError: () => (attempts++ === 0 ? new Error("fetch failed") : undefined) });
      await h.controller.toggle(config);
      expect(h.controller.getState()).toEqual({ kind: "error", message: "Microphone unavailable: fetch failed" });

      // The second attempt works; the first attempt's timer must not undo it.
      await h.controller.toggle(config);
      expect(h.controller.getState()).toEqual({ kind: "listening" });
      vi.advanceTimersByTime(9_000);
      expect(h.controller.getState()).toEqual({ kind: "listening" });
      expect(h.states.map((state) => state.kind)).toEqual(["listening", "error", "listening"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retires once when two failures overlap", async () => {
    vi.useFakeTimers();
    try {
      const h = harness({ startError: new Error("fetch failed") });
      await h.controller.toggle(config);
      vi.advanceTimersByTime(4_000);
      await h.controller.toggle(config);

      // The older timer runs out first and answers only for its own failure.
      vi.advanceTimersByTime(4_000);
      expect(h.controller.getState()).toEqual({ kind: "error", message: "Microphone unavailable: fetch failed" });

      // The newer one still retires, exactly once.
      vi.advanceTimersByTime(4_000);
      expect(h.controller.getState()).toEqual({ kind: "idle" });
      expect(h.states.map((state) => state.kind)).toEqual(["listening", "error", "listening", "error", "idle"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the unconfigured reason visible instead of retiring it", async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      await h.controller.toggle(undefined);
      expect(h.controller.getState()).toEqual({ kind: "unavailable", reason: "Dictation is not configured." });

      await vi.advanceTimersByTimeAsync(9_000);
      expect(h.controller.getState()).toEqual({ kind: "unavailable", reason: "Dictation is not configured." });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retire a transcription that is still running", async () => {
    vi.useFakeTimers();
    try {
      let emit: ((level: number, elapsedMs: number) => void) | undefined;
      let finishTranscribe: (() => void) | undefined;
      const controller = new VoiceController(
        {
          recorder: {
            start: (onFrame) => { emit = onFrame; return Promise.resolve(); },
            stop: () => Promise.resolve(new Blob(["audio"])),
            cancel: () => { /* the blob is already in hand */ },
          },
          transcribe: () => new Promise((resolve) => {
            finishTranscribe = () => { resolve({ ok: true, text: "slow" }); };
          }),
        },
        { onState: () => { /* nothing to record */ }, onTranscript: () => { /* nothing is said */ } },
      );

      await controller.toggle(config);
      emit?.(0.5, 100);
      void controller.toggle(config);
      await vi.advanceTimersByTimeAsync(0);
      expect(controller.getState()).toEqual({ kind: "transcribing" });

      // A transcription slower than the linger must not be undone mid-flight.
      await vi.advanceTimersByTimeAsync(9_000);
      expect(controller.getState()).toEqual({ kind: "transcribing" });

      finishTranscribe?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(controller.getState()).toEqual({ kind: "idle" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops the capture and the device when the composer it dictated into goes away", async () => {
    const h = harness({ transcript: "never inserted" });
    await h.controller.toggle(config);
    expect(h.controller.getState()).toEqual({ kind: "listening" });

    h.controller.cancel();

    expect(h.cancel).toHaveBeenCalled();
    expect(h.stop).not.toHaveBeenCalled();
    expect(h.transcripts).toEqual([]);
    expect(h.controller.getState()).toEqual({ kind: "idle" });
  });

  it("reports neither the text nor a second idle when a transcription lands after the composer was abandoned", async () => {
    let emit: ((level: number, elapsedMs: number) => void) | undefined;
    let finishTranscribe: (() => void) | undefined;
    const transcripts: string[] = [];
    const states: string[] = [];
    const controller = new VoiceController(
      {
        recorder: {
          start: (onFrame) => { emit = onFrame; return Promise.resolve(); },
          stop: () => Promise.resolve(new Blob(["audio"])),
          cancel: () => { /* the blob is already in hand */ },
        },
        transcribe: () => new Promise((resolve) => {
          finishTranscribe = () => { resolve({ ok: true, text: "said into a dead composer" }); };
        }),
      },
      { onState: (state) => states.push(state.kind), onTranscript: (text) => transcripts.push(text) },
    );
    await controller.toggle(config);
    emit?.(0.5, 100);
    void controller.toggle(config);
    await vi.waitFor(() => { expect(controller.getState()).toEqual({ kind: "transcribing" }); });

    controller.cancel();
    // The upload lands after the composer is gone: neither the text nor a
    // second idle may be reported.
    finishTranscribe?.();
    await vi.waitFor(() => { expect(states.at(-1)).toBe("idle"); });

    expect(transcripts).toEqual([]);
    expect(states.filter((kind) => kind === "idle")).toHaveLength(1);
    expect(controller.getState()).toEqual({ kind: "idle" });
  });

  it("stays idle when a cancelled recording's stop fails late", async () => {
    const h = harness({ stopError: new Error("stream closed") });
    await h.controller.toggle(config);
    h.frame(0.5);
    for (let i = 0; i < 10; i += 1) h.frame(0.001);
    h.controller.cancel();
    await vi.waitFor(() => { expect(h.states.at(-1)?.kind).toBe("idle"); });

    // The failure lands on an idle the composer already reported, so it must
    // not put an error back up.
    expect(h.states.filter((state) => state.kind === "error")).toHaveLength(0);
    expect(h.transcripts).toEqual([]);
    expect(h.controller.getState()).toEqual({ kind: "idle" });
  });

  it("stays idle when a start the cancel superseded finishes late", async () => {
    let openMicrophone: (() => void) | undefined;
    const cancel = vi.fn();
    const controller = new VoiceController(
      {
        recorder: {
          start: () => new Promise((resolve) => { openMicrophone = () => { resolve(); }; }),
          stop: () => Promise.resolve(new Blob(["audio"])),
          cancel,
        },
      },
      { onState: () => { /* nothing to record */ }, onTranscript: () => { /* nothing is said */ } },
    );
    const starting = controller.toggle(config);

    controller.cancel();
    expect(cancel).toHaveBeenCalledTimes(1);
    // The device opens after the cancel: the late start must release it.
    openMicrophone?.();
    await starting;

    expect(cancel).toHaveBeenCalledTimes(2);
    expect(controller.getState()).toEqual({ kind: "idle" });
  });

  it("stays idle when a live start the cancel superseded fails late", async () => {
    const streaming: PiWebSpeechToTextConfig = { endpoint: "https://example.test/speech", streaming: { protocol: "azure-speech", url: "wss://example.test/stream" } };
    let rejectStart: (() => void) | undefined;
    const states: string[] = [];
    const controller = new VoiceController(
      {
        recorder: silentRecorder(),
        createLiveDictation: () => ({
          start: () => new Promise<void>((_resolve, reject) => { rejectStart = () => { reject(new Error("401 Unauthorized")); }; }),
          stop: () => { /* nothing was opened yet */ },
        }),
      },
      { onState: (state) => states.push(state.kind), onTranscript: () => { /* nothing is said */ } },
    );
    const starting = controller.toggle(streaming);

    controller.cancel();
    rejectStart?.();
    await starting;

    expect(controller.getState()).toEqual({ kind: "idle" });
    expect(states).not.toContain("error");

    // A failure while the session is still live must still surface.
    let fail: ((message: string) => void) | undefined;
    const live = new VoiceController(
      {
        recorder: silentRecorder(),
        createLiveDictation: (_onText, onError) => {
          fail = onError;
          return { start: () => Promise.resolve(), stop: () => { /* nothing was opened */ } };
        },
      },
      { onState: () => { /* nothing to record */ }, onTranscript: () => { /* nothing is said */ } },
    );
    await live.toggle(streaming);
    fail?.("The dictation connection failed.");
    expect(live.getState()).toEqual({ kind: "error", message: "The dictation connection failed." });
  });

  it("leaves an idle controller idle", async () => {
    const h = harness();
    h.controller.cancel();
    expect(h.cancel).toHaveBeenCalledTimes(1);
    expect(h.states).toEqual([]);
  });

  it("ignores frames once capture has ended", async () => {
    const h = harness();
    await h.controller.toggle(config);
    await h.controller.toggle(config);
    const before = h.states.length;

    h.frame(0.9);

    expect(h.states.length).toBe(before);
  });
});

describe("speaking into a deployment that can stream", () => {
  /**
   * A speaker who pauses, resumes, or changes language wants to see the
   * sentence forming. The whole-clip path shows nothing until they stop, and
   * every streaming part existed but nothing reached it.
   */
  it("delivers words while the speaker is still talking", async () => {
    const streamed: string[] = [];
    let seenStates = 0;
    let feedText: ((text: string) => void) | undefined;
    let fail: ((message: string) => void) | undefined;
    let stopped = false;
    const live = {
      start: () => Promise.resolve(),
      stop: () => { stopped = true; },
    };

    const controller = new VoiceController(
      { recorder: silentRecorder(), createLiveDictation: (onText, onError) => { feedText = onText; fail = onError; return live; } },
      { onState: () => { seenStates += 1; }, onTranscript: (text) => { streamed.push(text); } },
    );

    await controller.toggle({
      endpoint: "https://example.test/speech",
      streaming: { protocol: "azure-speech", url: "wss://example.test/stream" },
    });
    feedText?.("你好");
    feedText?.("你好，世界");

    expect(streamed).toEqual(["你好", "你好，世界"]);
    expect(seenStates).toBeGreaterThan(0);
    expect(stopped).toBe(false);
    expect(fail).toBeTypeOf("function");
    fail?.("The dictation connection failed.");
    expect(stopped).toBe(true);
    expect(controller.getState()).toEqual({ kind: "error", message: "The dictation connection failed." });
    expect(streamed).toEqual(["你好", "你好，世界"]);

    let refusedStopped = false;
    const refused = new VoiceController(
      { recorder: silentRecorder(), createLiveDictation: () => ({ start: () => Promise.reject(new Error("401 Unauthorized")), stop: () => { refusedStopped = true; } }) },
      { onState: () => undefined, onTranscript: () => undefined },
    );
    await refused.toggle({
      endpoint: "https://example.test/speech",
      streaming: { protocol: "azure-speech", url: "wss://example.test/stream" },
    });
    expect(refusedStopped).toBe(true);
    expect(refused.getState()).toEqual({ kind: "error", message: "Live transcription failed: 401 Unauthorized" });
  });

  /** Abandoning the composer mid-stream drops the socket it was already feeding. */
  it("stops the socket when the composer goes away mid-stream", async () => {
    let stopped = false;
    let feedText: ((text: string) => void) | undefined;
    const controller = new VoiceController(
      {
        recorder: silentRecorder(),
        createLiveDictation: (onText) => { feedText = onText; return { start: () => Promise.resolve(), stop: () => { stopped = true; } }; },
      },
      { onState: () => { /* nothing to record */ }, onTranscript: () => { /* the composer is gone */ } },
    );
    await controller.toggle({
      endpoint: "https://example.test/speech",
      streaming: { protocol: "azure-speech", url: "wss://example.test/stream" },
    });
    feedText?.("half a sentence");

    controller.cancel();

    expect(stopped).toBe(true);
    expect(controller.getState()).toEqual({ kind: "idle" });
  });

  /**
   * A service error closes the socket, and the retire must still reach the
   * microphone: an idle control that leaves a device open is a lie, and the
   * next tap opens a second session on top of it.
   */
  it("closes the session when a service error retires", async () => {
    vi.useFakeTimers();
    try {
      let stopped = false;
      const cancel = vi.fn();
      const live = {
        start: (_url: string) => Promise.resolve(),
        stop: () => { stopped = true; },
      };
      const controller = new VoiceController(
        {
          recorder: { ...silentRecorder(), cancel },
          createLiveDictation: (_onText, onError) => {
            // Synchronous, so the session is registered after the error fires:
            // only the retire can close it, which is what this test is about.
            onError("socket closed by the service");
            return live;
          },
        },
        { onState: () => { /* nothing to record */ }, onTranscript: () => { /* nothing is said */ } },
      );

      await controller.toggle({
        endpoint: "https://example.test/speech",
        streaming: { protocol: "azure-speech", url: "wss://example.test/stream" },
      });
      await vi.waitFor(() => { expect(controller.getState()).toMatchObject({ kind: "error" }); });

      vi.advanceTimersByTime(9_000);

      // The microphone must not outlive the notice that retired it.
      expect(stopped).toBe(true);
      expect(cancel).toHaveBeenCalled();
      expect(controller.getState()).toEqual({ kind: "idle" });
    } finally {
      vi.useRealTimers();
    }
  });
});

function silentRecorder(): VoiceRecorder {
  return {
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(new Blob(["audio"])),
    cancel: () => { /* nothing is held when the microphone never opened */ },
  };
}
