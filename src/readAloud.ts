import type { ComposerRuntimeContext, ComposerStatusLine, MessageActionContribution, MessageActionRow, PluginActivationContext, SessionFactScope, SessionRunEndedFact, WorkspacePanelContext, WorkspacePanelContribution } from "@gang-of-beads/pi-web-plugin-api/plugin-api";
import { createConversation, modelReadiness, type ConversationDeps, type ModelReadiness } from "./conversation.js";
import type { Duplex, SendMode } from "./lib/conversationStep.js";
import { defineVoicePageOpened, renderVoicePage, VOICE_PAGE_ID, type VoicePageConversation, type VoicePageView } from "./voicePage.js";
import { ReadAloudPlayer, sameScope, type ReadingSource, type ReadingWords, type SpeechEngine, type SpeechScope } from "./lib/readAloudPlayer.js";
import { runEndReading, type RunEndReading } from "./lib/playbackStep.js";
import { runFailedSentence } from "./lib/speakableText.js";
import { createAzureSpeechEngine, createBrowserSpeechEngine } from "./lib/speechEngines.js";
import type { SpeechCredential } from "./lib/speechTokenRequest.js";
import type { LatestReply } from "./server/latestReply.js";
import type { ReadAloudSettings } from "./voiceSettings.js";
import { createSessionComposers } from "./sessionComposer.js";
import { pageDictationTarget, type PageDictation } from "./pageDictation.js";

/**
 * Reading replies aloud: the "Read aloud" button on assistant messages, the
 * auto-read that follows runs ending on screen, and the Voice page.
 *
 * Only the session on screen speaks, and only on this plugin copy's own
 * machine: with several machines every copy hears every fact, and the copy
 * whose composer and message rows the host draws is the one that answers.
 * "Read replies aloud" is this device's choice, kept in this browser, off
 * until the reader turns it on.
 *
 * The Voice page (Go to → Voice, voicePage.ts) holds this device's switches,
 * reading, and conversation mode (conversation.ts); nothing of it is in the
 * composer. While a conversation is on for the session on screen, a run that
 * ends is reported by the auxiliary model instead of read.
 */

const READ_REPLIES_KEY = "pi-web-voice.read-replies";
const DUPLEX_KEY = "pi-web-voice.duplex";
const SEND_MODE_KEY = "pi-web-voice.send-mode";

export interface ReadAloud {
  readonly messageAction: MessageActionContribution;
  /** The Voice page in Go to. */
  readonly page: WorkspacePanelContribution;
  /** The composer on screen, reported from the Dictate control's `available`: which session it shows, and the conversation's composer. */
  composerSeen(composer: ComposerRuntimeContext): void;
  /** The microphone is opening (Dictate): speech stops so it does not dictate itself. */
  micOpened(): void;
  /** Dictate holds the microphone (true) or let it go: a conversation pauses its listening meanwhile. */
  dictationHoldsMic(holds: boolean): void;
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
const UNKNOWN_END_LINE: ComposerStatusLine = { text: "Could not tell how the run ended; tap Read the last reply to hear it", severity: "info" };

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

/** This device's chosen send mode: Auto send only when stored, Draft otherwise. */
function storedSendMode(): SendMode {
  try {
    return localStorage.getItem(SEND_MODE_KEY) === "auto" ? "auto" : "draft";
  } catch {
    return "draft";
  }
}

function storeSendMode(mode: SendMode): void {
  try {
    if (mode === "auto") localStorage.setItem(SEND_MODE_KEY, "auto");
    else localStorage.removeItem(SEND_MODE_KEY);
  } catch {
    // The page reads the stored mode back, so a browser that keeps nothing stays on Draft.
  }
}

/** This device's duplex: barge-in only when stored, auto-pause otherwise. */
function storedDuplex(): Duplex {
  try {
    return localStorage.getItem(DUPLEX_KEY) === "barge-in" ? "barge-in" : "auto-pause";
  } catch {
    return "auto-pause";
  }
}

function storeDuplex(duplex: Duplex): void {
  try {
    if (duplex === "barge-in") localStorage.setItem(DUPLEX_KEY, "barge-in");
    else localStorage.removeItem(DUPLEX_KEY);
  } catch {
    // The page reads the stored choice back, so a browser that keeps nothing stays on auto-pause.
  }
}

function readRepliesOn(): boolean {
  return switchOn(READ_REPLIES_KEY);
}

function pageVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible";
}

export function createReadAloud(context: PluginActivationContext, deps: {
  readonly settings: () => ReadAloudSettings;
  readonly requestToken: () => Promise<SpeechCredential>;
  readonly listening: ConversationDeps["listening"];
  /** Dictation from the Voice page, where the page presents no composer control. */
  readonly dictation: PageDictation;
}): ReadAloud {
  const { html, svg } = context;
  let ownMachineId: string | undefined;
  let onScreen: SpeechScope | undefined;
  let redrawPage: (() => void) | undefined;
  const composers = createSessionComposers();
  /** What the machine said about Voice's model when the page last opened; undefined until it answers. */
  let model: ModelReadiness | undefined;
  let audio: HTMLAudioElement | undefined;
  const cwds = new Map<string, string>();
  /** Ends for a session when the reader leaves it: a dictation started from the page stops with it. */
  const leaving = new Map<string, AbortController>();

  function leftSignal(scope: SpeechScope): AbortSignal {
    const key = scopeKey(scope);
    const known = leaving.get(key);
    if (known !== undefined) return known.signal;
    const controller = new AbortController();
    leaving.set(key, controller);
    return controller.signal;
  }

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
    onChange: () => { redraw(); },
    describeError,
  });

  const conversation = createConversation(context, {
    player,
    unlockSpeech: () => { engine()?.unlock(); },
    voiceLanguage: () => (deps.settings().voice.startsWith("zh") ? "zh" : "en"),
    listening: deps.listening,
    sendMode,
    duplex: storedDuplex,
    boardStreaming: (scope) => context.fleet?.sessions(scope.machineId).sessions.find((session) => session.sessionId === scope.sessionId)?.streaming,
    redraw: () => { redraw(); },
  });

  /** The send mode a turn uses: Auto send only where this device chose it and the machine offers it. */
  function sendMode(): SendMode {
    return model?.autoSend === true ? storedSendMode() : "draft";
  }

  function redraw(): void {
    composers.redraw();
    redrawPage?.();
  }

  function rememberCwd(scope: SpeechScope, cwd: string | undefined): void {
    if (cwd !== undefined && cwd !== "") cwds.set(scopeKey(scope), cwd);
  }

  function cwdOf(scope: SpeechScope): string | undefined {
    return cwds.get(scopeKey(scope))
      ?? context.fleet?.sessions(scope.machineId).sessions.find((session) => session.sessionId === scope.sessionId)?.cwd;
  }

  /** The host draws this copy's composer only for its own machine, and only for the session on screen. */
  function learnComposer(composer: ComposerRuntimeContext): void {
    ownMachineId ??= composer.machineId;
    const scope = composerScope(composer);
    if (scope !== undefined && composer.signal?.aborted !== true) onScreen = scope;
    composers.note(composer);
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
      if (event.machineId !== undefined) {
        const key = scopeKey({ machineId: event.machineId, sessionId: event.sessionId });
        leaving.get(key)?.abort();
        leaving.delete(key);
      }
      player.sessionLeft(event);
      conversation.sessionLeft(event);
    }),
  ];

  const icons = {
    rowSpeaker: svg`<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H3v6h3l5 4z"></path><path d="M15.5 8.5a5 5 0 0 1 0 7"></path><path d="M18.5 5.5a9 9 0 0 1 0 13"></path></svg>`,
    rowStop: svg`<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="6" width="12" height="12" rx="2"></rect></svg>`,
  };

  function engineLabel(): string {
    const settings = deps.settings();
    return settings.engine === "azure" ? `Speaks with the Azure voice ${settings.voice}.` : "Speaks with the browser voice (lower quality).";
  }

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
        player.stopRequested();
        return;
      }
      const text = row.text;
      player.read({ scope: rowScope(row), source: rowSource(row), words: () => Promise.resolve({ kind: "speak", text }), onChange: row.requestUpdate });
    },
  };

  function askModel(): void {
    const call = context.callOperation;
    if (call === undefined) return;
    model = { line: { text: "Checking which model the conversation may use…", severity: "info" }, blocksStart: false, autoSend: model?.autoSend };
    call("conversation.status").then((answer) => { model = modelReadiness(answer); }, (error: unknown) => {
      model = { line: { text: `Could not ask this machine which model the conversation may use: ${describeError(error)}`, severity: "problem" }, blocksStart: false, autoSend: undefined };
    }).finally(redraw);
  }

  function describeError(error: unknown): string {
    return context.ui?.describeError(error) ?? (error instanceof Error ? error.message : String(error));
  }

  function pageConversation(scope: SpeechScope | undefined): VoicePageConversation {
    if (scope === undefined) return { kind: "unavailable", line: { text: "Open a session to start a conversation.", severity: "info" } };
    const cannotListen = deps.listening.unavailable();
    if (cannotListen !== undefined) return { kind: "unavailable", line: { text: cannotListen, severity: "problem" } };
    if (!conversation.offered()) return { kind: "unavailable", line: { text: "Conversation needs a newer PI WEB.", severity: "problem" } };
    const controls = conversation.controls(scope);
    if (controls !== undefined) return { kind: "on", state: conversation.status(scope), ...controls };
    if (model?.blocksStart === true) return { kind: "off", canStart: false, why: undefined };
    if (composers.forSession(scope) === undefined) {
      return { kind: "off", canStart: false, why: "Conversation writes into this session's composer; open its chat first." };
    }
    return { kind: "off", canStart: true, why: undefined };
  }

  function pageScope(panel: WorkspacePanelContext): { readonly scope: SpeechScope | undefined; readonly cwd: string | undefined } {
    const session = panel.state?.selectedSession;
    if (session?.id === undefined) return { scope: undefined, cwd: undefined };
    const scope = { machineId: panel.machine.id, sessionId: session.id };
    rememberCwd(scope, session.cwd);
    return { scope, cwd: cwdOf(scope) };
  }

  defineVoicePageOpened();
  const page: WorkspacePanelContribution = {
    id: VOICE_PAGE_ID,
    title: "Voice",
    icon: icons.rowSpeaker,
    order: 70,
    render: (panel) => {
      redrawPage = () => { panel.host.requestRender(); };
      ownMachineId ??= panel.machine.id;
      const { scope, cwd } = pageScope(panel);
      if (scope !== undefined && panel.composer !== undefined) composers.notePage(scope, panel.composer);
      const conversationView = pageConversation(scope);
      const dictationTarget = scope !== undefined && panel.composer !== undefined && deps.dictation.offered()
        ? pageDictationTarget(scope, panel.composer, redraw, leftSignal(scope))
        : undefined;
      const view: VoicePageView = {
        sessionOnScreen: scope !== undefined,
        engineLine: engineLabel(),
        reading: conversation.isOn(scope) ? { active: false, line: undefined } : { active: player.isReading(scope), line: player.status(scope) },
        readReplies: context.sessions === undefined ? undefined : readRepliesOn(),
        model: conversationView.kind === "unavailable" ? undefined : model?.line,
        sendMode: { mode: sendMode(), autoSend: model?.autoSend },
        duplex: storedDuplex(),
        dictation: !deps.dictation.offered() ? undefined : scope === undefined || dictationTarget === undefined ? "no-session" : deps.dictation.view(scope),
        conversation: conversationView,
        log: conversation.log(scope),
      };
      return renderVoicePage(html, context.ui, view, {
        opened: askModel,
        toggleReadReplies: () => { storeSwitch(READ_REPLIES_KEY, !readRepliesOn()); redraw(); },
        readLastReply: () => {
          engine()?.unlock();
          if (scope !== undefined) readLastReply(scope, cwd);
        },
        start: () => {
          const composer = scope === undefined ? undefined : composers.forSession(scope);
          if (scope === undefined || composer === undefined) return;
          conversation.start(composer, scope, cwd);
        },
        stopReading: () => { player.stopRequested(); },
        toggleDictation: () => { if (dictationTarget !== undefined) void deps.dictation.toggle(dictationTarget); },
        end: () => { conversation.end(scope); },
        stopSpeaking: () => { conversation.stopSpeaking(scope); },
        useProposal: () => { conversation.useProposal(scope); },
        chooseSendMode: (mode) => { storeSendMode(mode); redraw(); },
        chooseDuplex: (duplex) => { storeDuplex(duplex); conversation.duplexChanged(); redraw(); },
      });
    },
  };

  return {
    messageAction,
    page,
    composerSeen: learnComposer,
    micOpened: () => { player.micOpened(); },
    dictationHoldsMic: (holds) => { conversation.dictationHoldsMic(holds); },
    dispose: () => {
      for (const unsubscribe of unsubscribers) unsubscribe?.();
      conversation.dispose();
      for (const controller of leaving.values()) controller.abort();
      leaving.clear();
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibilityChange);
      player.dispose();
      audio?.pause();
    },
  };
}
