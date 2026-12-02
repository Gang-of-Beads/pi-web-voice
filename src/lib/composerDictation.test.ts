import { describe, expect, it, vi } from "vitest";
import { DictationNotice } from "./dictationNotice.js";
import { dictationEnabled, dictationLabel, dictationOffered, dictationStatus } from "../composerVoice.js";
import type { VoiceCaptureState } from "./voiceCapture.js";

const configured = { endpoint: "https://stt.example/v1" };

describe("whether dictation is offered at all", () => {
  it("is offered when a transcription endpoint is configured", () => {
    expect(dictationOffered(configured)).toBe(true);
  });

  it("is not offered when nothing is configured, so no microphone can be reached", () => {
    expect(dictationOffered(undefined)).toBe(false);
    expect(dictationOffered({ endpoint: "   " })).toBe(false);
  });
});

describe("what dictation tells you while it runs", () => {
  const cases: [VoiceCaptureState, string, "info" | "problem"][] = [
    [{ kind: "listening" }, "Listening…", "info"],
    [{ kind: "transcribing" }, "Transcribing…", "info"],
    [{ kind: "denied" }, "Microphone permission refused", "problem"],
    [{ kind: "error", message: "Microphone unavailable: NotFoundError" }, "Microphone unavailable: NotFoundError", "problem"],
    [{ kind: "unavailable", reason: "This browser cannot record" }, "This browser cannot record", "problem"],
  ];

  it.each(cases)("says on screen what state %j is in", (state, text, severity) => {
    vi.useFakeTimers();
    const changed = vi.fn();
    const notice = new DictationNotice(changed);
    try {
      expect(dictationStatus(state)).toEqual({ text, severity });
      notice.update(state);
      const first = notice.status;
      expect(first).toMatchObject({ text, severity });
      if (severity === "problem") {
        expect(first?.dismiss).toBeTypeOf("function");
        vi.advanceTimersByTime(4_999);
        expect(notice.status).toBe(first);
        notice.update(state);
        const renewed = notice.status;
        first?.dismiss?.();
        expect(notice.status).toBe(renewed);
        vi.advanceTimersByTime(4_999);
        expect(notice.status).toBe(renewed);
        renewed?.dismiss?.();
        expect(notice.status).toBeUndefined();
        notice.update(state);
        vi.advanceTimersByTime(5_000);
        expect(notice.status).toBeUndefined();
        expect(changed).toHaveBeenCalledTimes(2);
      } else {
        vi.advanceTimersByTime(10_000);
        expect(notice.status).toBe(first);
        expect(first?.dismiss).toBeUndefined();
        expect(changed).not.toHaveBeenCalled();
      }
      notice.update(state);
      notice.dispose();
      expect(vi.getTimerCount()).toBe(0);
      expect(notice.status).toBeUndefined();
      notice.update(state);
      expect(notice.status).toBeUndefined();
      vi.advanceTimersByTime(5_000);
      expect(vi.getTimerCount()).toBe(0);
      // A problem retires twice on its own; the two disposes repaint once, the
      // second one having nothing left to clear.
      const repaints = severity === "problem" ? 3 : 1;
      expect(changed).toHaveBeenCalledTimes(repaints);
      notice.dispose();
      expect(changed).toHaveBeenCalledTimes(repaints);
    } finally {
      notice.dispose();
      vi.useRealTimers();
    }
  });

  it("stays quiet when nobody is dictating", () => {
    expect(dictationStatus({ kind: "idle" })).toBeUndefined();
  });
});

describe("what a running turn is allowed to disable", () => {
  it("leaves dictation usable while the agent is answering", () => {
    expect(dictationEnabled({ kind: "idle" }, { sessionId: "s" })).toBe(true);
  });

  it("still disables dictation while it is transcribing", () => {
    expect(dictationEnabled({ kind: "transcribing" }, { sessionId: "s" })).toBe(false);
  });

  it("is unusable with no session to dictate into", () => {
    expect(dictationEnabled({ kind: "idle" }, { sessionId: undefined })).toBe(false);
  });
});

describe("how the control reads", () => {
  it("names the streaming and batch cases differently", () => {
    const streaming = dictationLabel({ kind: "idle" }, { ...configured, streaming: { protocol: "azure-speech", url: "wss://stt.example/v1" } });
    const batch = dictationLabel({ kind: "idle" }, configured);

    expect(streaming).not.toBe("");
    expect(batch).not.toBe("");
    expect(streaming).not.toBe(batch);
  });
});
