import type { ComposerStatusLine, HtmlTemplateTag, PluginButton, PluginHostUi } from "@gang-of-beads/pi-web-plugin-api/plugin-api";
import { ASSISTANT_LABEL, type ConversationLogEntry } from "./conversation.js";
import type { Duplex, SendMode } from "./lib/conversationStep.js";
import type { PageDictationView } from "./pageDictation.js";

/**
 * The Voice page (Go to → Voice), drawn for the session on screen: this
 * device's reading, dictation where the page has no composer control for it,
 * the conversation (its model, send mode, duplex and state), and the preview
 * of what was said and written. Inside the
 * conversation the assistant is one persona, "pi"; "Voice" names only the
 * page and its settings. The page only draws; readAloud.ts owns the state
 * and the actions.
 */

export const VOICE_PAGE_ID = "workspace.voice";

/**
 * The conversation section: unavailable here (with why), off (Start, disabled
 * with `why`, or by the model line above it), or on (End, Stop speaking while
 * it speaks, Use pi's draft while a proposal is kept out, and its state).
 */
export type VoicePageConversation =
  | { readonly kind: "unavailable"; readonly line: ComposerStatusLine }
  | { readonly kind: "off"; readonly canStart: boolean; readonly why: string | undefined }
  | { readonly kind: "on"; readonly state: ComposerStatusLine | undefined; readonly speaking: boolean; readonly keptOut: boolean };

export interface VoicePageView {
  readonly sessionOnScreen: boolean;
  readonly engineLine: string;
  /** What this device is reading for the session on screen (or why it cannot), as the composer's status line says it. */
  readonly reading: { readonly active: boolean; readonly line: ComposerStatusLine | undefined };
  /** Read replies aloud on this device; undefined where the host cannot tell this page a run ended. */
  readonly readReplies: boolean | undefined;
  /** The model line; undefined while the conversation is unavailable here. */
  readonly model: ComposerStatusLine | undefined;
  readonly conversation: VoicePageConversation;
  /**
   * The send mode turns use, and whether Auto send is offered: true selectable,
   * false the machine's Voice is too old for it, undefined no model to ask.
   */
  readonly sendMode: { readonly mode: SendMode; readonly autoSend: boolean | undefined };
  /** This device's duplex: the microphone pauses while pi speaks, or keeps listening so the reader can cut in. */
  readonly duplex: Duplex;
  /**
   * Dictation from this page, where the page presents no composer control: the key and its line,
   * `no-session` while no session takes the words, or undefined where the composer has the control
   * or no service is configured.
   */
  readonly dictation: PageDictationView | "no-session" | undefined;
  readonly log: readonly ConversationLogEntry[] | undefined;
}

export interface VoicePageActions {
  /** The page was put on screen: ask the machine about the model once. */
  readonly opened: () => void;
  readonly toggleReadReplies: () => void;
  readonly readLastReply: () => void;
  readonly stopReading: () => void;
  readonly toggleDictation: () => void;
  readonly start: () => void;
  readonly end: () => void;
  readonly stopSpeaking: () => void;
  readonly useProposal: () => void;
  /** Keep this device's send mode; it applies from the next turn. */
  readonly chooseSendMode: (mode: SendMode) => void;
  /** Keep this device's duplex; it applies at once. */
  readonly chooseDuplex: (duplex: Duplex) => void;
}

const OPENED_TAG = "pi-voice-page-opened";

/** Calls `onOpen` each time the page's template is put into the document: the page opened. */
export function defineVoicePageOpened(): void {
  if (typeof customElements === "undefined" || typeof HTMLElement === "undefined" || customElements.get(OPENED_TAG) !== undefined) return;
  customElements.define(OPENED_TAG, class extends HTMLElement {
    onOpen: (() => void) | undefined;

    connectedCallback(): void {
      this.onOpen?.();
    }
  });
}

/** Who each preview entry is from, and its mark: the reader (their words, the draft written for them, what was sent as theirs) or pi. */
const LOG_LABELS: Readonly<Record<ConversationLogEntry["kind"], { readonly who: string; readonly mark: string | undefined }>> = {
  owner: { who: "You", mark: undefined },
  voice: { who: ASSISTANT_LABEL, mark: undefined },
  "draft-written": { who: "You", mark: "Draft" },
  sent: { who: "You", mark: "Sent" },
  ignored: { who: ASSISTANT_LABEL, mark: "Not done" },
};

export function renderVoicePage(html: HtmlTemplateTag, ui: PluginHostUi | undefined, view: VoicePageView, actions: VoicePageActions) {
  const button = (spec: PluginButton) => (ui?.renderButton === undefined
    ? html`<button type="button" class="own-button" ?disabled=${spec.disabled === true} @click=${spec.run}>${spec.label}</button>`
    : ui.renderButton(spec));
  const statusLine = (line: ComposerStatusLine) => html`<p class=${line.severity === "problem" ? "line problem" : "line"} role="status">${line.text}</p>`;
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
        ${view.readReplies === undefined
          ? html`<p class="note">Reading replies as they end needs a newer PI WEB.</p>`
          : html`<button type="button" class="switch" role="switch" aria-checked=${String(view.readReplies)} @click=${actions.toggleReadReplies}>
              <span>Read replies aloud</span><span>${view.readReplies ? "On" : "Off"}</span>
            </button>
            <p class="note">Each reply that ends while PI WEB is on screen, on this device only.</p>`}
        ${view.sessionOnScreen
          ? html`<div class="actions">${view.reading.active
              ? button({ label: "Stop reading", run: actions.stopReading })
              : button({ label: "Read the last reply", run: actions.readLastReply })}</div>`
          : null}
        ${view.reading.line === undefined ? null : statusLine(view.reading.line)}
        <p class="note">${view.engineLine}</p>
      </section>
      ${view.dictation === undefined ? null : html`<section>
        <h2>Dictate</h2>
        ${view.dictation === "no-session"
          ? html`<p class="line">Open a session to dictate into its draft.</p>`
          : html`<div class="actions">${button({ label: view.dictation.label, disabled: view.dictation.disabled, run: actions.toggleDictation })}</div>
            ${view.dictation.line === undefined ? null : statusLine(view.dictation.line)}
            <p class="note">What you say is written into this session's draft.</p>`}
      </section>`}
      <section>
        <h2>Conversation</h2>
        ${view.model === undefined ? null : statusLine(view.model)}
        ${view.conversation.kind === "unavailable"
          ? statusLine(view.conversation.line)
          : html`<fieldset>
              <legend>Send mode</legend>
              <label class="option"><input type="radio" name="pi-voice-send-mode" .checked=${view.sendMode.mode === "draft"} @change=${() => { actions.chooseSendMode("draft"); }}><span>Draft</span>
                <span class="note">${ASSISTANT_LABEL} writes what you agree on into the draft; you send it with Send, or by saying "send it" (发送).</span></label>
              <label class=${view.sendMode.autoSend === true ? "option" : "option disabled"}><input type="radio" name="pi-voice-send-mode" .checked=${view.sendMode.mode === "auto"} ?disabled=${view.sendMode.autoSend !== true} @change=${() => { actions.chooseSendMode("auto"); }}><span>Auto send</span>
                <span class="note">${ASSISTANT_LABEL} may also send the draft when it judges you agreed, and says what it sent.${view.sendMode.autoSend === false ? " Needs a newer version of this plugin on this machine." : ""} Changes apply from your next words.</span></label>
            </fieldset>
            <fieldset>
              <legend>While ${ASSISTANT_LABEL} speaks</legend>
              <label class="option"><input type="radio" name="pi-voice-duplex" .checked=${view.duplex === "auto-pause"} @change=${() => { actions.chooseDuplex("auto-pause"); }}><span>Pause listening</span>
                <span class="note">The microphone pauses while ${ASSISTANT_LABEL} speaks and listens again when it stops.</span></label>
              <label class="option"><input type="radio" name="pi-voice-duplex" .checked=${view.duplex === "barge-in"} @change=${() => { actions.chooseDuplex("barge-in"); }}><span>Keep listening</span>
                <span class="note">Speak to cut in: ${ASSISTANT_LABEL} stops at once and hears you. Works best with headphones.</span></label>
            </fieldset>
            <div class="actions">${view.conversation.kind === "on"
              ? html`${button({ label: "End conversation", run: actions.end })}${view.conversation.speaking ? button({ label: "Stop speaking", run: actions.stopSpeaking }) : null}${view.conversation.keptOut ? button({ label: `Use ${ASSISTANT_LABEL}'s draft`, run: actions.useProposal }) : null}`
              : button({ label: "Start conversation", primary: true, disabled: !view.conversation.canStart, run: actions.start })}</div>
            ${view.conversation.kind === "off" && view.conversation.why !== undefined ? html`<p class="note">${view.conversation.why}</p>` : null}
            ${view.conversation.kind === "on" && view.conversation.state !== undefined ? statusLine(view.conversation.state) : null}
            <p class="note">${ASSISTANT_LABEL} tells you what it did when a reply ends and talks it over with you; what you agree on becomes the draft. While the conversation is on, the microphone listens all the time, except while you dictate.</p>`}
      </section>
      <section>
        <h2>Preview</h2>
        ${view.log === undefined || view.log.length === 0
          ? html`<p class="line">Nothing said yet.</p>`
          : html`<ol class="entries">${view.log.map((entry) => {
            const label = LOG_LABELS[entry.kind];
            return html`<li class=${`entry ${entry.kind}`}><span class="who">${label.mark === undefined ? label.who : `${label.who} · ${label.mark}`}</span>${entry.text}</li>`;
          })}</ol>`}
        <p class="note">Kept in this page only, until the conversation ends.</p>
      </section>
    </div>`;
}
