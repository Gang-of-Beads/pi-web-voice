import type { JsonObject } from "@gang-of-beads/pi-web-plugin-api/server-plugin-api";
import { parseStreaming } from "../voiceSettings.js";

/**
 * Tokens for the streaming services that are not Azure Speech (`speech.token`
 * mints Azure's): OpenAI Realtime compatible services and Deepgram. The key
 * stays here, in `serverSettings.streaming.key`; the page gets a token that
 * expires, minted from the same url the socket uses so the two cannot drift.
 * A `ws:` url mints only on this machine (localhost, 127.0.0.0/8, ::1): to
 * any other host the key would cross the network in clear text.
 *
 * - `openai-realtime`: `POST <socket url as http(s)>/client_secrets` with
 *   `Authorization: Bearer <key>` (OpenAI's Realtime client secrets, the
 *   `openai` SDK's `ClientSecretCreateParams`), creating a transcription
 *   session with the configured model and language and server VAD. A custom
 *   server must answer that request with `{ "value": "<token>" }` and accept
 *   the token on its socket (`openai-insecure-api-key.<token>` subprotocol).
 * - `deepgram`: `POST <socket origin as http(s)>/v1/auth/grant` with
 *   `Authorization: Token <key>`, answered with `{ "access_token" }`.
 */

const PRIVATE_KEY_PATH = "plugins.voice.serverSettings.streaming.key";

export type MintedProtocol = "openai-realtime" | "deepgram";

export interface StreamingTokenConfig {
  readonly protocol: MintedProtocol;
  readonly url: string;
  readonly key: string;
  readonly model: string | undefined;
  readonly language: string | undefined;
}

/**
 * What this machine can mint for its streaming block: nothing to mint (no
 * block, or Azure Speech, whose token `speech.token` mints), a usable config,
 * or what is missing or refused, said plainly.
 */
export type StreamingTokenSource =
  | { readonly kind: "not-minted" }
  | { readonly kind: "ready"; readonly config: StreamingTokenConfig }
  | { readonly kind: "missing"; readonly message: string };

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/**
 * What `streaming.model` should name, for the protocols that cannot go without
 * one (an OpenAI transcription session transcribes nothing without a model);
 * undefined where it may be left out (Deepgram uses its default model).
 */
const MODEL_HINT: Readonly<Record<MintedProtocol, string | undefined>> = {
  "openai-realtime": "a transcription model such as gpt-4o-transcribe",
  deepgram: undefined,
};

export function resolveStreamingToken(settings: JsonObject, serverSettings: JsonObject | undefined): StreamingTokenSource {
  const streaming = parseStreaming(settings["streaming"]);
  if (streaming === undefined || streaming.protocol === "azure-speech") return { kind: "not-minted" };
  if (streaming.protocol === "browser") {
    return { kind: "missing", message: "Live transcription: the browser's own recogniser is not supported; set plugins.voice.settings.streaming.protocol to azure-speech, openai-realtime or deepgram." };
  }
  const protocol = streaming.protocol;
  const missing: string[] = [];
  const url = nonEmpty(streaming.url);
  if (url === undefined) missing.push("plugins.voice.settings.streaming.url");
  const plainHost = url === undefined ? undefined : remotePlainSocketHost(url);
  if (plainHost !== undefined) {
    return { kind: "missing", message: `Live transcription refuses to send the key over ws:// to ${plainHost}; use wss://` };
  }
  const model = nonEmpty(streaming.model);
  const modelHint = MODEL_HINT[protocol];
  if (model === undefined && modelHint !== undefined) missing.push(`plugins.voice.settings.streaming.model (${modelHint})`);
  const key = nonEmpty(field(serverSettings?.["streaming"], "key"));
  if (serverSettings === undefined) {
    return { kind: "missing", message: `Live transcription through ${protocol}: this PI WEB does not pass private settings to plugins, so ${PRIVATE_KEY_PATH} cannot be read. Upgrade PI WEB.` };
  }
  if (key === undefined) missing.push(PRIVATE_KEY_PATH);
  if (url === undefined || key === undefined || missing.length > 0) {
    return { kind: "missing", message: `Live transcription through ${protocol} needs ${missing.join(" and ")}.` };
  }
  return { kind: "ready", config: { protocol, url, key, model, language: nonEmpty(streaming.language) } };
}

/** Loopback hosts as WHATWG URL spells them (it writes 127.1 as 127.0.0.1 and keeps IPv6 brackets). */
function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/u.test(hostname);
}

/** The host a `ws:` url names when it is not this machine: minting there would send the key in clear text. */
function remotePlainSocketHost(socketUrl: string): string | undefined {
  if (!URL.canParse(socketUrl)) return undefined;
  const url = new URL(socketUrl);
  return url.protocol === "ws:" && !isLoopback(url.hostname) ? url.host : undefined;
}

/** The url a socket url's service answers plain requests on: ws→http, wss→https. */
function requestUrl(socketUrl: string): URL {
  const url = new URL(socketUrl);
  url.protocol = url.protocol === "ws:" ? "http:" : "https:";
  url.search = "";
  url.hash = "";
  return url;
}

export function clientSecretsUrl(socketUrl: string): string {
  const url = requestUrl(socketUrl);
  url.pathname = `${url.pathname.replace(/\/+$/u, "")}/client_secrets`;
  return url.toString();
}

export function deepgramGrantUrl(socketUrl: string): string {
  return new URL("/v1/auth/grant", requestUrl(socketUrl).origin).toString();
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

interface MintRequest {
  readonly url: string;
  readonly init: RequestInit;
  /** The token in the service's answer. */
  readonly token: (answer: unknown) => unknown;
}

const MINT_REQUESTS: Readonly<Record<MintedProtocol, (config: StreamingTokenConfig) => MintRequest>> = {
  "openai-realtime": (config) => ({
    url: clientSecretsUrl(config.url),
    init: {
      method: "POST",
      headers: { Authorization: `Bearer ${config.key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        expires_after: { anchor: "created_at", seconds: 600 },
        session: {
          type: "transcription",
          audio: {
            input: {
              format: { type: "audio/pcm", rate: 24_000 },
              transcription: { model: config.model, ...(config.language === undefined ? {} : { language: config.language }) },
              turn_detection: { type: "server_vad" },
            },
          },
        },
      }),
    },
    // The beta transcription-session endpoint answered `client_secret.value`; a compatible server may still.
    token: (answer) => field(answer, "value") ?? field(field(answer, "client_secret"), "value"),
  }),
  deepgram: (config) => ({
    url: deepgramGrantUrl(config.url),
    init: { method: "POST", headers: { Authorization: `Token ${config.key}` } },
    token: (answer) => field(answer, "access_token"),
  }),
};

export interface StreamingTokenService {
  issue(config: StreamingTokenConfig): Promise<string>;
}

export function createStreamingTokenService(fetchImpl: typeof fetch = fetch): StreamingTokenService {
  return {
    issue: async (config) => {
      const request = MINT_REQUESTS[config.protocol](config);
      const response = await fetchImpl(request.url, request.init);
      // The status is reported without the body: an authentication endpoint's
      // error page is not something to forward to a browser.
      if (!response.ok) throw new Error(`The ${config.protocol} token request failed with status ${String(response.status)}`);
      const token = request.token(await response.json());
      if (typeof token !== "string" || token === "") throw new Error(`The ${config.protocol} token answer carried no token`);
      return token;
    },
  };
}
