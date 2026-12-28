import { describe, expect, it, vi } from "vitest";
import { pageDictationTarget, pageDictationView } from "./pageDictation.js";
import type { VoiceCaptureState } from "./lib/voiceCapture.js";

describe("the Voice page's Dictate key", () => {
  const cases: [VoiceCaptureState, "Dictate" | "Stop dictating", boolean][] = [
    [{ kind: "idle" }, "Dictate", false],
    [{ kind: "listening" }, "Stop dictating", false],
    [{ kind: "speaking" }, "Stop dictating", false],
    [{ kind: "trailing", silenceMs: 100 }, "Stop dictating", false],
    [{ kind: "transcribing" }, "Dictate", true],
    [{ kind: "denied" }, "Dictate", false],
    [{ kind: "unavailable", reason: "This browser cannot record" }, "Dictate", false],
    [{ kind: "error", message: "Microphone unavailable" }, "Dictate", false],
  ];

  it.each(cases)("in state %j reads %s", (state, label, disabled) => {
    const line = { text: "Listening…", severity: "info" as const };
    expect(pageDictationView(state, line)).toEqual({ label, disabled, line });
  });
});

describe("the Voice page's composer as a dictation's target", () => {
  const scope = { machineId: "local", sessionId: "s1" };

  it("writes a finished clip after what is typed and a live transcript over the draft, in the session's draft", () => {
    let draft = "typed";
    const composer = {
      draft: () => draft,
      insertText: vi.fn((text: string) => { draft = `${draft} ${text}`; return "written" as const; }),
      setDraft: vi.fn((text: string) => { draft = text; return "written" as const; }),
    };
    const target = pageDictationTarget(scope, composer, () => undefined, new AbortController().signal);
    expect([target.machineId, target.sessionId]).toEqual(["local", "s1"]);
    target.insertText("spoken");
    expect(target.draft).toBe("typed spoken");
    target.replaceDraft("typed live words");
    expect(composer.setDraft).toHaveBeenCalledWith("typed live words");
    expect(target.draft).toBe("typed live words");
  });

  it("redraws the page that drew it and ends when the reader leaves the session", () => {
    const redraw = vi.fn();
    const left = new AbortController();
    const target = pageDictationTarget(scope, { draft: () => "", insertText: () => "written", setDraft: () => "written" }, redraw, left.signal);
    target.requestUpdate();
    expect(redraw).toHaveBeenCalledTimes(1);
    expect(target.signal?.aborted).toBe(false);
    left.abort();
    expect(target.signal?.aborted).toBe(true);
  });
});
