import type { ComposerStatusLine } from "@gang-of-beads/pi-web-plugin-api/plugin-api";
import { dictationStatus } from "../composerVoice.js";
import type { VoiceCaptureState } from "./voiceCapture.js";

/** A failed attempt can be retired without changing capture state or the draft it already produced. */
export class DictationNotice {
  private line: ComposerStatusLine | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(private readonly changed: () => void) {}

  get status(): ComposerStatusLine | undefined {
    return this.line;
  }

  update(state: VoiceCaptureState): void {
    if (this.disposed) return;
    this.clearTimer();
    const status = dictationStatus(state);
    if (status?.severity !== "problem") {
      this.line = status;
      return;
    }
    const notice: ComposerStatusLine = { ...status, dismiss: () => { this.retire(notice); } };
    this.line = notice;
    this.timer = setTimeout(() => { this.retire(notice); }, 5_000);
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    const hadLine = this.line !== undefined;
    this.line = undefined;
    if (hadLine) this.changed();
  }

  private retire(notice: ComposerStatusLine): void {
    if (this.line !== notice) return;
    this.clearTimer();
    this.line = undefined;
    this.changed();
  }

  private clearTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
