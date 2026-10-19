import { synthesizeAzureSpeech } from "./azureTextToSpeech.js";
import type { PlayPiece, SpeechEngine } from "./readAloudPlayer.js";
import type { SpeechCredential } from "./speechTokenRequest.js";
import { speechLanguage } from "./speakableText.js";

/**
 * The two voices a reading can use: Azure through one shared `<audio>`
 * element, or the browser's own `speechSynthesis`.
 *
 * A phone plays sound only from an element a tap has started once, so the
 * page keeps one element, starts it silently inside the first tap on a voice
 * control, and reuses it for everything after.
 */

/** A WAV header with no samples: enough for `play()` to count as started inside a tap. */
const SILENCE = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=";

export function playThroughElement(audio: HTMLAudioElement, blob: Blob): PlayPiece {
  return (signal) => new Promise<void>((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const settle = (error?: unknown): void => {
      audio.onended = null;
      audio.onerror = null;
      signal.removeEventListener("abort", onAbort);
      URL.revokeObjectURL(url);
      if (error === undefined) resolve();
      else reject(error);
    };
    const onAbort = (): void => {
      audio.pause();
      settle();
    };
    if (signal.aborted) {
      settle();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    audio.onended = () => { settle(); };
    audio.onerror = () => { settle(new Error("the audio could not be played")); };
    audio.src = url;
    audio.play().catch((error: unknown) => { settle(error); });
  });
}

export function createAzureSpeechEngine(deps: {
  readonly audio: () => HTMLAudioElement;
  readonly requestToken: () => Promise<SpeechCredential>;
  readonly voice: () => string;
  readonly fetch: typeof fetch;
}): SpeechEngine {
  let unlocked = false;
  return {
    unlock: () => {
      if (unlocked) return;
      unlocked = true;
      const audio = deps.audio();
      if (!audio.paused) return;
      audio.src = SILENCE;
      audio.play().catch(() => undefined);
    },
    open: async () => {
      const credential = await deps.requestToken();
      const voice = deps.voice();
      return async (text, signal) => {
        const blob = await synthesizeAzureSpeech({ credential, voice, text }, signal, deps.fetch);
        return playThroughElement(deps.audio(), blob);
      };
    },
  };
}

/** The browser's voice, for an install without Azure Speech. Each piece is one utterance, which also avoids Chrome's cut after about 15 seconds. */
export function createBrowserSpeechEngine(synthesis: SpeechSynthesis): SpeechEngine {
  let unlocked = false;
  return {
    unlock: () => {
      if (unlocked) return;
      unlocked = true;
      synthesis.speak(new SpeechSynthesisUtterance(""));
    },
    open: () => Promise.resolve((text) => Promise.resolve((signal) => new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = speechLanguage(text) === "zh" ? "zh-CN" : "en-US";
      const onAbort = (): void => {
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
    }))),
  };
}
