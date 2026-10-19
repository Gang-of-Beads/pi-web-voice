import type { PluginSettings } from "@gang-of-beads/pi-web-plugin-api/plugin-api";
import type { PiWebSpeechStreamingConfig, PiWebSpeechToTextConfig } from "./lib/voiceConfig.js";

/**
 * Read the plugin's own configuration block.
 *
 * Unconfigured is a state, not a failure: dictation is simply not offered,
 * because sending audio somewhere must be an explicit choice. A malformed
 * block is treated as unconfigured for the same reason - offering a microphone
 * that cannot reach anything is worse than not offering one.
 */

const protocols: readonly PiWebSpeechStreamingConfig["protocol"][] = ["browser", "openai-realtime", "deepgram", "azure-speech"];

export function parseVoiceSettings(settings: PluginSettings | undefined): PiWebSpeechToTextConfig | undefined {
  if (settings === undefined) return undefined;
  const endpoint = settings["endpoint"];
  if (typeof endpoint !== "string" || endpoint.trim() === "") return undefined;
  const model = settings["model"];
  const language = settings["language"];
  const streaming = parseStreaming(settings["streaming"]);
  const azureSpeech = settings["azureSpeech"];
  return {
    endpoint,
    ...(typeof model === "string" ? { model } : {}),
    ...(typeof language === "string" ? { language } : {}),
    ...(streaming === undefined ? {} : { streaming }),
    ...(typeof azureSpeech === "object" && azureSpeech !== null ? { authorization: "speech-token" } : {}),
  };
}

/**
 * How replies are read aloud. Azure speaks when the install names an
 * `azureSpeech` block (the same one dictation's token comes from); otherwise
 * the browser's own voice does, which needs nothing configured because no
 * audio leaves the device.
 */
export interface ReadAloudSettings {
  readonly engine: "azure" | "browser";
  /** `speech.voice`: the Azure voice name. */
  readonly voice: string;
  /** `speech.maxChars`: where a reading stops and says the rest is on screen. */
  readonly maxChars: number;
}

export const DEFAULT_SPEECH_VOICE = "zh-CN-XiaoxiaoNeural";
export const DEFAULT_SPEECH_MAX_CHARS = 700;

/** A voice name is letters, digits, dashes and colons ("zh-CN-Xiaoxiao:DragonHDFlashLatestNeural"); anything else keeps the default. */
const VOICE_NAME = /^[A-Za-z]{2,3}-[A-Za-z0-9]+-[A-Za-z0-9:-]+$/u;

export function parseReadAloudSettings(settings: PluginSettings | undefined): ReadAloudSettings {
  const azureSpeech = settings?.["azureSpeech"];
  const speech = settings?.["speech"];
  const record: Record<string, unknown> = typeof speech === "object" && speech !== null ? { ...speech } : {};
  const voice = record["voice"];
  const maxChars = record["maxChars"];
  return {
    engine: typeof azureSpeech === "object" && azureSpeech !== null ? "azure" : "browser",
    voice: typeof voice === "string" && VOICE_NAME.test(voice) ? voice : DEFAULT_SPEECH_VOICE,
    maxChars: typeof maxChars === "number" && Number.isInteger(maxChars) && maxChars > 0 ? maxChars : DEFAULT_SPEECH_MAX_CHARS,
  };
}

export type ConversationReasoning = "off" | "minimal" | "low";

const CONVERSATION_REASONING: readonly ConversationReasoning[] = ["off", "minimal", "low"];

/**
 * Conversation mode's model, read by the server half. `model` absent means the
 * first model granted to Voice (`plugins.voice.models`); `configured` says the
 * install has a `conversation` block at all, so a missing grant is a problem
 * worth naming only when conversation was asked for.
 */
export type ConversationSettings =
  | { readonly kind: "valid"; readonly configured: boolean; readonly model: string | undefined; readonly reasoning: ConversationReasoning }
  | { readonly kind: "invalid"; readonly message: string };

export function parseConversationSettings(settings: PluginSettings | undefined): ConversationSettings {
  const conversation = settings?.["conversation"];
  if (conversation === undefined) return { kind: "valid", configured: false, model: undefined, reasoning: "off" };
  if (typeof conversation !== "object" || conversation === null) return { kind: "invalid", message: "plugins.voice.settings.conversation must be an object." };
  const record: Record<string, unknown> = { ...conversation };
  const model = record["model"];
  const reasoning = record["reasoning"] ?? "off";
  if (model !== undefined && (typeof model !== "string" || !model.includes("/"))) {
    return { kind: "invalid", message: "plugins.voice.settings.conversation.model must be provider/model-id." };
  }
  if (record["endSilenceMs"] !== undefined && endSilenceMs(record["endSilenceMs"]) === undefined) {
    return { kind: "invalid", message: `plugins.voice.settings.conversation.endSilenceMs must be a whole number of milliseconds from ${String(END_SILENCE_MS.min)} to ${String(END_SILENCE_MS.max)}.` };
  }
  const allowed = CONVERSATION_REASONING.find((candidate) => candidate === reasoning);
  if (allowed === undefined) return { kind: "invalid", message: "plugins.voice.settings.conversation.reasoning must be off, minimal or low." };
  return { kind: "valid", configured: true, model, reasoning: allowed };
}

/** How long a conversation waits after the recogniser's settled phrase before the utterance counts as finished: `conversation.endSilenceMs`. */
export const END_SILENCE_MS: { readonly default: number; readonly min: number; readonly max: number } = { default: 1200, min: 400, max: 5000 };

function endSilenceMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= END_SILENCE_MS.min && value <= END_SILENCE_MS.max ? value : undefined;
}

/** The page's `conversation.endSilenceMs`; a value out of bounds is refused on the card (and Start waits), so the page keeps the default. */
export function conversationEndSilenceMs(settings: PluginSettings | undefined): number {
  const conversation = settings?.["conversation"];
  const value = typeof conversation === "object" && conversation !== null ? Reflect.get(conversation, "endSilenceMs") : undefined;
  return endSilenceMs(value) ?? END_SILENCE_MS.default;
}

/** `settings.streaming`, read by both halves; a block without a known protocol is no block. */
export function parseStreaming(value: unknown): PiWebSpeechStreamingConfig | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record: Record<string, unknown> = { ...value };
  const protocol = record["protocol"];
  if (typeof protocol !== "string" || !isProtocol(protocol)) return undefined;
  const url = record["url"];
  const model = record["model"];
  const language = record["language"];
  return {
    protocol,
    ...(typeof url === "string" ? { url } : {}),
    ...(typeof model === "string" ? { model } : {}),
    ...(typeof language === "string" ? { language } : {}),
  };
}

function isProtocol(value: string): value is PiWebSpeechStreamingConfig["protocol"] {
  return protocols.some((candidate) => candidate === value);
}
