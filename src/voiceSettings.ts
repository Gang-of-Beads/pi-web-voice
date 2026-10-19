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

function parseStreaming(value: unknown): PiWebSpeechStreamingConfig | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record: Record<string, unknown> = { ...value };
  const protocol = record["protocol"];
  if (typeof protocol !== "string" || !isProtocol(protocol)) return undefined;
  const url = record["url"];
  const model = record["model"];
  return {
    protocol,
    ...(typeof url === "string" ? { url } : {}),
    ...(typeof model === "string" ? { model } : {}),
  };
}

function isProtocol(value: string): value is PiWebSpeechStreamingConfig["protocol"] {
  return protocols.some((candidate) => candidate === value);
}
