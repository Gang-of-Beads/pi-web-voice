import type { JsonValue, PiWebServerPlugin, ServerPluginHealth } from "@gang-of-beads/pi-web-plugin-api/server-plugin-api";
import { createAzureSpeechTokenService, resolveAzureSpeechKey, type AzureSpeechKeySource } from "./server/azureSpeechToken.js";
import { createStreamingTokenService, resolveStreamingToken, type StreamingTokenSource } from "./server/streamingToken.js";
import { parseLatestReplyInput, readLatestReply } from "./server/latestReply.js";
import { answerConversation, conversationAnswerJson, conversationStatus, parseConversationRequest } from "./server/conversation.js";
import { parseConversationSettings, type ConversationSettings } from "./voiceSettings.js";

/**
 * Voice's server half.
 *
 * Live transcription connects from the page straight to the speech service,
 * because putting a server in the audio path adds a hop to every syllable for
 * nothing. The page therefore needs a credential - but not the subscription
 * key, which could be used for anything and would be readable by anyone who
 * opened the developer tools. The key stays here and the page gets a token
 * that expires, for the live socket and the whole-clip upload alike:
 * `speech.token` for Azure Speech, `speech.stream-token` for an OpenAI
 * Realtime compatible service or Deepgram (server/streamingToken.ts).
 *
 * Unconfigured is a state, not a failure: the operation says the feature is
 * not configured, and why, rather than pretending to have minted something.
 *
 * Reading a reply aloud starts here too: `reply.latest` finds the last reply's
 * words in this machine's transcript, so the page asks for words, not for a
 * transcript to search.
 *
 * Conversation mode's `conversation.brief` and `conversation.turn` ask the
 * model the owner granted Voice (`plugins.voice.models`) through the host's
 * model port; the page never sees a key or a transcript. `conversation.status`
 * tells the Voice page which model that is and whether it can be called,
 * without calling it.
 */

const PRIVATE_KEY_PATH = "plugins.voice.serverSettings.azureSpeech.key";
const PUBLIC_KEY_PATH = "plugins.voice.settings.azureSpeech.key";

/** What the plugin list says about where the key comes from; for the kinds that mint no token, the message is also the token refusal reason. */
const KEY_SOURCE_HEALTH: Readonly<Record<AzureSpeechKeySource["kind"], ServerPluginHealth>> = {
  "server-settings": { status: "healthy" },
  "server-settings-and-public-copy": {
    status: "degraded",
    message: `A copy of the Azure Speech key is still in ${PUBLIC_KEY_PATH}, which browsers can read. Remove it; the key in ${PRIVATE_KEY_PATH} is the one used.`,
  },
  "public-settings": {
    status: "degraded",
    message: `The Azure Speech key is in ${PUBLIC_KEY_PATH}, which browsers can read. Move it to ${PRIVATE_KEY_PATH}.`,
  },
  "public-settings-on-older-host": {
    status: "degraded",
    message: `The Azure Speech key is in ${PUBLIC_KEY_PATH}, which browsers can read, and this PI WEB does not pass private settings to plugins. Upgrade PI WEB, then move the key to ${PRIVATE_KEY_PATH}.`,
  },
  "no-region": { status: "healthy", message: "Azure Speech is not configured on this machine: plugins.voice.settings.azureSpeech.region is not set." },
  "no-key": { status: "degraded", message: `No Azure Speech key is configured on this machine: set ${PRIVATE_KEY_PATH}.` },
  "no-key-older-host": {
    status: "degraded",
    message: `This PI WEB does not pass private settings to plugins, so ${PRIVATE_KEY_PATH} cannot be read. Upgrade PI WEB.`,
  },
};

const NO_GRANT_MESSAGE = "Conversation needs a model granted to Voice in config (plugins.voice.models).";

/** A problem with conversation mode's setup, worth a degraded card: a bad block, or a block with no model to call. */
function conversationProblem(settings: ConversationSettings, hasModels: boolean): string | undefined {
  if (settings.kind === "invalid") return settings.message;
  return settings.configured && !hasModels ? NO_GRANT_MESSAGE : undefined;
}

/** What live transcription is missing on this machine, when its protocol's token is minted here. */
function streamingProblem(source: StreamingTokenSource): string | undefined {
  return source.kind === "missing" ? source.message : undefined;
}

function withProblem(health: ServerPluginHealth, problem: string | undefined): ServerPluginHealth {
  if (problem === undefined) return health;
  return { status: "degraded", message: health.message === undefined ? problem : `${health.message} ${problem}` };
}

const plugin: PiWebServerPlugin = {
  apiVersion: 1,
  name: "Voice",
  activate: (context) => {
    const service = createAzureSpeechTokenService();
    const source = resolveAzureSpeechKey(context.settings, context.serverSettings);
    const conversationSettings = parseConversationSettings(context.settings);
    const conversationDeps = { transcripts: context.ports?.sessionTranscripts, models: context.ports?.models, settings: conversationSettings };
    const streamingTokens = createStreamingTokenService();
    const streamingSource = resolveStreamingToken(context.settings, context.serverSettings);
    const keyHealth = KEY_SOURCE_HEALTH[source.kind];
    const health = withProblem(
      withProblem(keyHealth, streamingProblem(streamingSource)),
      conversationProblem(conversationSettings, conversationDeps.models !== undefined),
    );
    return {
      operations: {
        "speech.token": async (): Promise<JsonValue> => {
          if (!("config" in source)) return { configured: false, reason: keyHealth.message ?? "Azure Speech is not configured on this machine." };
          const token = await service.issue(source.config);
          return { configured: true, token, region: source.config.region, expiresInSeconds: 540 };
        },
        "speech.stream-token": async (): Promise<JsonValue> => {
          if (streamingSource.kind === "missing") return { configured: false, reason: streamingSource.message };
          if (streamingSource.kind === "not-minted") return { configured: false, reason: "This machine mints no streaming token: its live transcription is Azure Speech or not configured." };
          return { configured: true, protocol: streamingSource.config.protocol, token: await streamingTokens.issue(streamingSource.config) };
        },
        "reply.latest": async (input): Promise<JsonValue> => ({ ...await readLatestReply(context.ports?.sessionTranscripts, parseLatestReplyInput(input)) }),
        "conversation.brief": async (input, { signal }): Promise<JsonValue> => conversationAnswerJson(await answerConversation(conversationDeps, parseConversationRequest(input, "brief"), signal)),
        "conversation.turn": async (input, { signal }): Promise<JsonValue> => conversationAnswerJson(await answerConversation(conversationDeps, parseConversationRequest(input, "turn"), signal)),
        "conversation.status": async (): Promise<JsonValue> => conversationAnswerJson(await conversationStatus(conversationDeps)),
      },
      health: () => health,
    };
  },
};

export default plugin;
