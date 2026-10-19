import type { ComposerContribution, ComposerRuntimeContext, ComposerStatusLine, MessageActionContribution, MessageActionRow, PluginAction, PluginActivationContext, PluginDialogHandle, SessionFactScope, SessionRunEndedFact } from "@gang-of-beads/pi-web-plugin-api/plugin-api";
import { createConversation, type ConversationDeps } from "./conversation.js";
import { deviceClass, handsFreeOffered } from "./lib/handsFree.js";
import { ReadAloudPlayer, sameScope, type ReadingSource, type ReadingWords, type SpeechEngine, type SpeechScope } from "./lib/readAloudPlayer.js";
import { runEndReading, type RunEndReading } from "./lib/playbackStep.js";
import { runFailedSentence } from "./lib/speakableText.js";
import { createAzureSpeechEngine, createBrowserSpeechEngine } from "./lib/speechEngines.js";
import type { SpeechCredential } from "./lib/speechTokenRequest.js";
import type { LatestReply } from "./server/latestReply.js";
import type { ReadAloudSettings } from "./voiceSettings.js";

/**
 * Reading replies aloud: the composer's Voice control and its dialog, the
 * "Read aloud" button on assistant messages, and the auto-read that follows
 * runs ending on screen.
 *
 * Only the session on screen speaks, and only on this plugin copy's own
 * machine: with several machines every copy hears every fact, and the copy
 * whose composer and message rows the host draws is the one that answers.
 * "Read replies aloud" is this device's choice, kept in this browser, off
 * until the reader turns it on.
 *
 * The dialog also starts conversation mode (conversation.ts): while it is on
 * for the session on screen, the Voice control is Talk, and a run that ends
 * is reported by the auxiliary model instead of read.
 */

const READ_REPLIES_KEY = "pi-web-voice.read-replies";
const HANDS_FREE_KEY = "pi-web-voice.hands-free";

export interface ReadAloud {
  readonly composer: ComposerContribution;
  readonly messageAction: MessageActionContribution;
  /** "Voice conversation": the conversation's log and End conversation. */
  readonly actions: PluginAction[];
  /** The microphone is opening (Dictate): speech stops so it does not dictate itself. */
  micOpened(): void;
  dispose(): void;
}

type ReplyNoticeKind = Exclude<LatestReply["kind"], "reply">;

const REPLY_NOTICES: Readonly<Record<ReplyNoticeKind, ComposerStatusLine>> = {
  "no-text": { text: "The last reply has no text to read", severity: "info" },
  "not-ready": { text: "This machine is still starting; try again", severity: "info" },
  unreadable: { text: "This session's transcript cannot be read", severity: "problem" },
  unsupported: { text: "Reading the last reply needs a newer PI WEB on this machine", severity: "problem" },
};

const NO_CWD_LINE: ComposerStatusLine = { text: "Cannot read this reply here", severity: "problem" };
const UNKNOWN_END_LINE: ComposerStatusLine = { text: "Could not tell how the run ended; tap Voice to hear the last reply", severity: "info" };

function isReplyNoticeKind(kind: string): kind is ReplyNoticeKind {
  return Object.hasOwn(REPLY_NOTICES, kind);
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

function scopeKey(scope: SpeechScope): string {
  return JSON.stringify([scope.machineId, scope.sessionId]);
}

function factScope(session: SessionFactScope): SpeechScope {
  return { machineId: session.machineId, sessionId: session.sessionId };
}

function composerScope(composer: Pick<ComposerRuntimeContext, "machineId" | "sessionId">): SpeechScope | undefined {
  const { machineId, sessionId } = composer;
  return machineId === undefined || sessionId === undefined ? undefined : { machineId, sessionId };
}

/** A per-device switch kept in this browser; off unless stored on. */
function switchOn(key: string): boolean {
  try {
    return localStorage.getItem(key) === "on";
  } catch {
    return false;
  }
}

function storeSwitch(key: string, on: boolean): void {
  try {
    if (on) localStorage.setItem(key, "on");
    else localStorage.removeItem(key);
  } catch {
    // The switch reads the stored value back, so a browser that keeps nothing shows "Off".
  }
}

function readRepliesOn(): boolean {
  return switchOn(READ_REPLIES_KEY);
}

/** The Hands-free switch exists only on a device class whose device test passed. */
function handsFreeOfferedHere(): boolean {
  return typeof navigator !== "undefined" && handsFreeOffered(deviceClass(navigator));
}

function pageVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible";
}

const ROW_STYLE = "display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;min-height:44px;box-sizing:border-box;padding:0 12px;border:1px solid var(--pi-border);border-radius:8px;background:var(--pi-surface);color:var(--pi-text);font:inherit;text-align:left;cursor:pointer";
const NOTE_STYLE = "margin:0;color:var(--pi-muted);font-size:0.9em";

export function createReadAloud(context: PluginActivationContext, deps: {
  readonly settings: () => ReadAloudSettings;
  readonly requestToken: () => Promise<SpeechCredential>;
  readonly dictation: ConversationDeps["dictation"];
}): ReadAloud {
  const { html, svg } = context;
  let ownMachineId: string | undefined;
  let onScreen: SpeechScope | undefined;
  let redrawComposer: (() => void) | undefined;
  let audio: HTMLAudioElement | undefined;
  const cwds = new Map<string, string>();

  const azure = createAzureSpeechEngine({
    audio: () => (audio ??= new Audio()),
    requestToken: deps.requestToken,
    voice: () => deps.settings().voice,
    fetch: globalThis.fetch.bind(globalThis),
  });
  const browserVoice = typeof speechSynthesis === "undefined" ? undefined : createBrowserSpeechEngine(speechSynthesis);
  const speechless: SpeechEngine = { unlock: () => undefined, open: () => Promise.reject(new Error("this browser cannot speak")) };

  function engine(): SpeechEngine | undefined {
    return deps.settings().engine === "azure" ? azure : browserVoice;
  }

  const player = new ReadAloudPlayer({
    engine: () => engine() ?? speechless,
    maxChars: () => deps.settings().maxChars,
    onChange: () => { redrawComposer?.(); },
    describeError: (error) => context.ui?.describeError(error) ?? (error instanceof Error ? error.message : String(error)),
  });

  const conversation = createConversation(context, {
    player,
    unlockSpeech: () => { engine()?.unlock(); },
    voiceLanguage: () => (deps.settings().voice.startsWith("zh") ? "zh" : "en"),
    dictation: deps.dictation,
    handsFree: () => handsFreeOfferedHere() && switchOn(HANDS_FREE_KEY),
    boardStreaming: (scope) => context.fleet?.sessions(scope.machineId).sessions.find((session) => session.sessionId === scope.sessionId)?.streaming,
    redraw: () => { redrawComposer?.(); },
  });

  function rememberCwd(scope: SpeechScope, cwd: string | undefined): void {
    if (cwd !== undefined && cwd !== "") cwds.set(scopeKey(scope), cwd);
  }

  function cwdOf(scope: SpeechScope): string | undefined {
    return cwds.get(scopeKey(scope))
      ?? context.fleet?.sessions(scope.machineId).sessions.find((session) => session.sessionId === scope.sessionId)?.cwd;
  }

  /** The host draws this copy's composer only for its own machine, and only for the session on screen. */
  function learnComposer(composer: ComposerRuntimeContext): void {
    redrawComposer = composer.requestUpdate;
    ownMachineId ??= composer.machineId;
    const scope = composerScope(composer);
    if (scope !== undefined && composer.signal?.aborted !== true) onScreen = scope;
  }

  async function latestReplyWords(scope: SpeechScope, cwd: string | undefined): Promise<ReadingWords> {
    if (cwd === undefined) return { kind: "notice", line: NO_CWD_LINE };
    if (context.callOperation === undefined) return { kind: "notice", line: REPLY_NOTICES.unsupported };
    const answer = await context.callOperation("reply.latest", { sessionId: scope.sessionId, cwd });
    const kind = field(answer, "kind");
    const text = field(answer, "text");
    if (kind === "reply" && typeof text === "string") return { kind: "speak", text };
    if (typeof kind === "string" && isReplyNoticeKind(kind)) return { kind: "notice", line: REPLY_NOTICES[kind] };
    throw new Error("the machine's answer about the last reply was not understood");
  }

  function readLastReply(scope: SpeechScope, cwd: string | undefined): void {
    player.read({ scope, source: { kind: "reply" }, words: () => latestReplyWords(scope, cwd) });
  }

  const runEndExecutors: Readonly<Record<RunEndReading, (scope: SpeechScope, cwd: string | undefined) => void>> = {
    "read-reply": readLastReply,
    "say-failed": (scope) => {
      const text = runFailedSentence(deps.settings().voice.startsWith("zh") ? "zh" : "en");
      player.read({ scope, source: { kind: "reply" }, words: () => Promise.resolve({ kind: "speak", text }) });
    },
    "report-unknown": (scope) => { player.notice(scope, UNKNOWN_END_LINE); },
    silent: () => undefined,
  };

  function onRunEnded(fact: SessionRunEndedFact): void {
    const scope = factScope(fact.session);
    rememberCwd(scope, fact.session.cwd);
    const onScreenHere = scope.machineId === ownMachineId && sameScope(onScreen, scope);
    if (onScreenHere && fact.outcome === "stopped") player.runStopped(scope);
    conversation.runEnded(scope, fact.outcome);
    if (!onScreenHere || conversation.isOn(scope)) return;
    const reading = runEndReading({ outcome: fact.outcome, askedBy: fact.askedBy, readReplies: readRepliesOn(), pageVisible: pageVisible() });
    runEndExecutors[reading](scope, fact.session.cwd);
  }

  const onVisibilityChange = (): void => {
    if (!pageVisible()) player.pageHidden();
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
      if (event.machineId !== undefined) onScreen = { machineId: event.machineId, sessionId: event.sessionId };
    }),
    context.on?.("session-left", (event) => {
      if (sameScope(onScreen, event)) onScreen = undefined;
      player.sessionLeft(event);
      conversation.sessionLeft(event);
    }),
  ];

  const icons = {
    speaker: svg`<svg class="prompt-action-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M11 5 6 9H3v6h3l5 4z"></path><path d="M15.5 8.5a5 5 0 0 1 0 7"></path><path d="M18.5 5.5a9 9 0 0 1 0 13"></path></svg>`,
    stop: svg`<svg class="prompt-action-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="6" y="6" width="12" height="12" rx="2"></rect></svg>`,
    rowSpeaker: svg`<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H3v6h3l5 4z"></path><path d="M15.5 8.5a5 5 0 0 1 0 7"></path><path d="M18.5 5.5a9 9 0 0 1 0 13"></path></svg>`,
    rowStop: svg`<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="6" width="12" height="12" rx="2"></rect></svg>`,
  };

  function engineLabel(): string {
    const settings = deps.settings();
    return settings.engine === "azure" ? `Speaks with the Azure voice ${settings.voice}.` : "Speaks with the browser voice (lower quality).";
  }

  function toggleSwitch(key: string, event: Event): void {
    storeSwitch(key, !switchOn(key));
    const on = switchOn(key);
    const target = event.currentTarget;
    if (target instanceof HTMLElement) {
      target.setAttribute("aria-checked", String(on));
      const state = target.querySelector("[data-switch-state]");
      if (state !== null) state.textContent = on ? "On" : "Off";
    }
    redrawComposer?.();
  }

  function openDialog(composerContext: ComposerRuntimeContext, scope: SpeechScope | undefined): void {
    const ui = context.ui;
    if (ui === undefined) return;
    let handle: PluginDialogHandle | undefined;
    const close = (): void => { handle?.close(); };
    const on = readRepliesOn();
    const cwd = scope === undefined ? undefined : cwdOf(scope);
    handle = ui.showDialog({
      label: "Voice on this device",
      presentation: "alert",
      content: html`<div style="display:grid;gap:10px;padding:var(--pi-space-4,12px) var(--pi-space-5,16px)">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:12px">
          <strong>Voice on this device</strong>
          <button type="button" aria-label="Close" title="Close" style="display:inline-grid;place-items:center;min-width:44px;min-height:44px;border:0;background:none;color:inherit;cursor:pointer" @click=${close}>${ui.renderCloseIcon?.() ?? "Close"}</button>
        </div>
        <p style=${NOTE_STYLE}>${engineLabel()}</p>
        ${context.sessions === undefined
          ? html`<p style=${NOTE_STYLE}>Reading replies as they end needs a newer PI WEB.</p>`
          : html`<button type="button" role="switch" aria-checked=${String(on)} style=${ROW_STYLE} @click=${(event: Event) => { toggleSwitch(READ_REPLIES_KEY, event); }}>
              <span>Read replies aloud</span><span data-switch-state>${on ? "On" : "Off"}</span>
            </button>
            <p style=${NOTE_STYLE}>Each reply that ends while this page is on screen, on this device only.</p>`}
        ${scope === undefined
          ? null
          : html`<button type="button" style=${ROW_STYLE} @click=${() => { close(); readLastReply(scope, cwd); }}>Read the last reply</button>`}
        ${scope === undefined || !conversation.offered()
          ? null
          : html`<button type="button" style=${ROW_STYLE} @click=${() => { close(); conversation.start(composerContext, scope, cwd); }}>Start conversation</button>
            <p style=${NOTE_STYLE}>A model reports each reply and talks it over with you; what you agree on becomes the draft, and you send it.</p>`}
        ${scope === undefined || !conversation.offered() || !handsFreeOfferedHere()
          ? null
          : html`<button type="button" role="switch" aria-checked=${String(switchOn(HANDS_FREE_KEY))} style=${ROW_STYLE} @click=${(event: Event) => { toggleSwitch(HANDS_FREE_KEY, event); }}>
              <span>Hands-free conversation</span><span data-switch-state>${switchOn(HANDS_FREE_KEY) ? "On" : "Off"}</span>
            </button>
            <p style=${NOTE_STYLE}>The microphone stays open while Voice speaks, so you can cut in by voice, and listens again after it; on this device only.</p>`}
      </div>`,
    });
  }

  const composer: ComposerContribution = {
    id: "voice",
    slot: "trailing",
    title: "Voice",
    icon: icons.speaker,
    available: (composerContext) => {
      learnComposer(composerContext);
      conversation.noteComposer(composerContext);
      return context.ui !== undefined && engine() !== undefined;
    },
    enabled: (composerContext) => composerContext.sessionId !== undefined,
    presentation: (composerContext) => {
      const scope = composerScope(composerContext);
      if (conversation.isOn(scope)) return conversation.presentation(scope);
      const reading = player.isReading(scope);
      if (context.sessions === undefined) return reading ? { title: "Stop reading", icon: icons.stop } : undefined;
      const pressed = readRepliesOn();
      if (reading) return { title: "Stop reading", icon: icons.stop, pressed };
      return pressed ? { title: "Voice: reading replies aloud", pressed } : { pressed };
    },
    status: (composerContext) => {
      const scope = composerScope(composerContext);
      return conversation.status(scope) ?? player.status(scope);
    },
    run: (composerContext) => {
      const scope = composerScope(composerContext);
      if (conversation.isOn(scope)) {
        conversation.talk(composerContext);
        return;
      }
      engine()?.unlock();
      const wasReading = player.isReading(scope);
      player.voiceTapped();
      if (!wasReading) openDialog(composerContext, scope);
    },
  };

  function rowScope(row: MessageActionRow): SpeechScope {
    return { machineId: row.machineId, sessionId: row.sessionId };
  }

  function rowSource(row: MessageActionRow): ReadingSource {
    return { kind: "message", messageId: row.messageId };
  }

  const messageAction: MessageActionContribution = {
    id: "read-aloud",
    title: "Read aloud",
    icon: icons.rowSpeaker,
    roles: ["assistant"],
    available: (row) => {
      ownMachineId ??= row.machineId;
      rememberCwd(rowScope(row), row.cwd);
      return engine() !== undefined && !row.streaming;
    },
    presentation: (row) => (player.isReading(rowScope(row), rowSource(row))
      ? { title: "Stop reading", icon: icons.rowStop, pressed: true }
      : { pressed: false }),
    run: (row) => {
      engine()?.unlock();
      if (player.isReading(rowScope(row), rowSource(row))) {
        player.voiceTapped();
        return;
      }
      const text = row.text;
      player.read({ scope: rowScope(row), source: rowSource(row), words: () => Promise.resolve({ kind: "speak", text }), onChange: row.requestUpdate });
    },
  };

  return {
    composer,
    messageAction,
    actions: [conversation.action],
    micOpened: () => { player.micOpened(); },
    dispose: () => {
      for (const unsubscribe of unsubscribers) unsubscribe?.();
      conversation.dispose();
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibilityChange);
      player.dispose();
      audio?.pause();
    },
  };
}
