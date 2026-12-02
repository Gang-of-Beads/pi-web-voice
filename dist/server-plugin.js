// src/server/azureSpeechToken.ts
function azureSpeechTokenEndpoint(config) {
  return config.resource === void 0 || config.resource === "" ? `https://${config.region}.api.cognitive.microsoft.com/sts/v1.0/issueToken` : `https://${config.resource}.cognitiveservices.azure.com/sts/v1.0/issueToken`;
}
function createAzureSpeechTokenService(fetchImpl = fetch) {
  return {
    issue: async (config) => {
      const response = await fetchImpl(azureSpeechTokenEndpoint(config), {
        method: "POST",
        headers: { "Ocp-Apim-Subscription-Key": config.key, "Content-Length": "0" }
      });
      if (!response.ok) {
        throw new Error(`Azure Speech token request failed with status ${String(response.status)}`);
      }
      return await response.text();
    }
  };
}
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function nonEmptyString(record, key) {
  const value = record?.[key];
  return typeof value === "string" && value !== "" ? value : void 0;
}
function resolveAzureSpeechKey(settings, serverSettings) {
  const publicValue = settings["azureSpeech"];
  const privateValue = serverSettings?.["azureSpeech"];
  const publicBlock = isRecord(publicValue) ? publicValue : void 0;
  const privateBlock = isRecord(privateValue) ? privateValue : void 0;
  const region = nonEmptyString(publicBlock, "region");
  if (region === void 0) return { kind: "no-region" };
  const resource = publicBlock?.["resource"];
  const service = { region, ...typeof resource === "string" ? { resource } : {} };
  const privateKey = nonEmptyString(privateBlock, "key");
  const publicKey = nonEmptyString(publicBlock, "key");
  if (privateKey !== void 0) {
    return { kind: publicKey === void 0 ? "server-settings" : "server-settings-and-public-copy", config: { ...service, key: privateKey } };
  }
  if (publicKey !== void 0) {
    return { kind: serverSettings === void 0 ? "public-settings-on-older-host" : "public-settings", config: { ...service, key: publicKey } };
  }
  return { kind: serverSettings === void 0 ? "no-key-older-host" : "no-key" };
}

// src/voiceSettings.ts
var protocols = ["browser", "openai-realtime", "deepgram", "azure-speech"];
var CONVERSATION_REASONING = ["off", "minimal", "low"];
function parseConversationSettings(settings) {
  const conversation = settings?.["conversation"];
  if (conversation === void 0) return { kind: "valid", configured: false, model: void 0, reasoning: "off" };
  if (typeof conversation !== "object" || conversation === null) return { kind: "invalid", message: "plugins.voice.settings.conversation must be an object." };
  const record = { ...conversation };
  const model = record["model"];
  const reasoning = record["reasoning"] ?? "off";
  if (model !== void 0 && (typeof model !== "string" || !model.includes("/"))) {
    return { kind: "invalid", message: "plugins.voice.settings.conversation.model must be provider/model-id." };
  }
  if (record["endSilenceMs"] !== void 0 && endSilenceMs(record["endSilenceMs"]) === void 0) {
    return { kind: "invalid", message: `plugins.voice.settings.conversation.endSilenceMs must be a whole number of milliseconds from ${String(END_SILENCE_MS.min)} to ${String(END_SILENCE_MS.max)}.` };
  }
  const allowed = CONVERSATION_REASONING.find((candidate) => candidate === reasoning);
  if (allowed === void 0) return { kind: "invalid", message: "plugins.voice.settings.conversation.reasoning must be off, minimal or low." };
  return { kind: "valid", configured: true, model, reasoning: allowed };
}
var END_SILENCE_MS = { default: 1200, min: 400, max: 5e3 };
function endSilenceMs(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= END_SILENCE_MS.min && value <= END_SILENCE_MS.max ? value : void 0;
}
function parseStreaming(value) {
  if (typeof value !== "object" || value === null) return void 0;
  const record = { ...value };
  const protocol = record["protocol"];
  if (typeof protocol !== "string" || !isProtocol(protocol)) return void 0;
  const url = record["url"];
  const model = record["model"];
  const language = record["language"];
  return {
    protocol,
    ...typeof url === "string" ? { url } : {},
    ...typeof model === "string" ? { model } : {},
    ...typeof language === "string" ? { language } : {}
  };
}
function isProtocol(value) {
  return protocols.some((candidate) => candidate === value);
}

// src/server/streamingToken.ts
var PRIVATE_KEY_PATH = "plugins.voice.serverSettings.streaming.key";
function nonEmpty(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : void 0;
}
var MODEL_HINT = {
  "openai-realtime": "a transcription model such as gpt-4o-transcribe",
  deepgram: void 0
};
function resolveStreamingToken(settings, serverSettings) {
  const streaming = parseStreaming(settings["streaming"]);
  if (streaming === void 0 || streaming.protocol === "azure-speech") return { kind: "not-minted" };
  if (streaming.protocol === "browser") {
    return { kind: "missing", message: "Live transcription: the browser's own recogniser is not supported; set plugins.voice.settings.streaming.protocol to azure-speech, openai-realtime or deepgram." };
  }
  const protocol = streaming.protocol;
  const missing = [];
  const url = nonEmpty(streaming.url);
  if (url === void 0) missing.push("plugins.voice.settings.streaming.url");
  const plainHost = url === void 0 ? void 0 : remotePlainSocketHost(url);
  if (plainHost !== void 0) {
    return { kind: "missing", message: `Live transcription refuses to send the key over ws:// to ${plainHost}; use wss://` };
  }
  const model = nonEmpty(streaming.model);
  const modelHint = MODEL_HINT[protocol];
  if (model === void 0 && modelHint !== void 0) missing.push(`plugins.voice.settings.streaming.model (${modelHint})`);
  const key = nonEmpty(field(serverSettings?.["streaming"], "key"));
  if (serverSettings === void 0) {
    return { kind: "missing", message: `Live transcription through ${protocol}: this PI WEB does not pass private settings to plugins, so ${PRIVATE_KEY_PATH} cannot be read. Upgrade PI WEB.` };
  }
  if (key === void 0) missing.push(PRIVATE_KEY_PATH);
  if (url === void 0 || key === void 0 || missing.length > 0) {
    return { kind: "missing", message: `Live transcription through ${protocol} needs ${missing.join(" and ")}.` };
  }
  return { kind: "ready", config: { protocol, url, key, model, language: nonEmpty(streaming.language) } };
}
function isLoopback(hostname) {
  return hostname === "localhost" || hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/u.test(hostname);
}
function remotePlainSocketHost(socketUrl) {
  if (!URL.canParse(socketUrl)) return void 0;
  const url = new URL(socketUrl);
  return url.protocol === "ws:" && !isLoopback(url.hostname) ? url.host : void 0;
}
function requestUrl(socketUrl) {
  const url = new URL(socketUrl);
  url.protocol = url.protocol === "ws:" ? "http:" : "https:";
  url.search = "";
  url.hash = "";
  return url;
}
function clientSecretsUrl(socketUrl) {
  const url = requestUrl(socketUrl);
  url.pathname = `${url.pathname.replace(/\/+$/u, "")}/client_secrets`;
  return url.toString();
}
function deepgramGrantUrl(socketUrl) {
  return new URL("/v1/auth/grant", requestUrl(socketUrl).origin).toString();
}
function field(value, key) {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : void 0;
}
var MINT_REQUESTS = {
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
              format: { type: "audio/pcm", rate: 24e3 },
              transcription: { model: config.model, ...config.language === void 0 ? {} : { language: config.language } },
              turn_detection: { type: "server_vad" }
            }
          }
        }
      })
    },
    // The beta transcription-session endpoint answered `client_secret.value`; a compatible server may still.
    token: (answer) => field(answer, "value") ?? field(field(answer, "client_secret"), "value")
  }),
  deepgram: (config) => ({
    url: deepgramGrantUrl(config.url),
    init: { method: "POST", headers: { Authorization: `Token ${config.key}` } },
    token: (answer) => field(answer, "access_token")
  })
};
function createStreamingTokenService(fetchImpl = fetch) {
  return {
    issue: async (config) => {
      const request = MINT_REQUESTS[config.protocol](config);
      const response = await fetchImpl(request.url, request.init);
      if (!response.ok) throw new Error(`The ${config.protocol} token request failed with status ${String(response.status)}`);
      const token = request.token(await response.json());
      if (typeof token !== "string" || token === "") throw new Error(`The ${config.protocol} token answer carried no token`);
      return token;
    }
  };
}

// node_modules/@gang-of-beads/pi-web-plugin-api/dist/shared/apiTypes.js
var PI_WEB_CAPABILITIES = {
  pluginLifecycle: "plugins.lifecycle",
  /** A plugin toggle applies live and the machine announces it with `plugins.changed` (B19 slice C). */
  livePluginToggle: "plugins.live-toggle",
  /** The session daemon answers a repeated create for the same directory and startup token with that one creation (r44). */
  sessionCreateJoins: "sessions.create-joins",
  /**
   * The session daemon answers a join-only create (`joinOnly: true`) with the creation it holds for that directory and
   * startup token, or `CREATION_UNKNOWN_CODE`, and never makes a session. Its own name, because a daemon that already
   * advertised `sessions.create-joins` ignores `joinOnly` and creates (r44 round 3).
   */
  sessionCreateJoinOnly: "sessions.create-join-only",
  /** The session daemon types a new terminal's `startCommand` into it once the shell has settled (owner report, 2026-10-21). */
  terminalStartCommand: "terminals.start-command",
  /** The web/API's access gate is on: this browser holds a sign-in cookie it can sign out of (docs/install.md). */
  accessToken: "access-token",
  /** The machine renames a project by renaming its folder, and moves the sessions and records that name it (owner, 2026-11-04). */
  projectRename: "projects.rename"
};
var SESSION_UNREAD_CWD_MAX_LENGTH = 32 * 1024;
var SESSION_NOTIFICATION_MESSAGE_BYTES = 8 * 1024;

// node_modules/@gang-of-beads/pi-web-plugin-api/dist/shared/capabilities.js
var KNOWN_PI_WEB_CAPABILITIES = Object.values(PI_WEB_CAPABILITIES);
var knownPiWebCapabilities = new Set(KNOWN_PI_WEB_CAPABILITIES);
var WEB_RUNTIME_CAPABILITIES = [
  PI_WEB_CAPABILITIES.pluginLifecycle,
  PI_WEB_CAPABILITIES.livePluginToggle,
  PI_WEB_CAPABILITIES.projectRename
];
var SESSIOND_RUNTIME_CAPABILITIES = [
  PI_WEB_CAPABILITIES.livePluginToggle,
  PI_WEB_CAPABILITIES.sessionCreateJoins,
  PI_WEB_CAPABILITIES.sessionCreateJoinOnly,
  PI_WEB_CAPABILITIES.terminalStartCommand,
  PI_WEB_CAPABILITIES.projectRename
];
var EFFECTIVE_CAPABILITY_REQUIREMENTS = {
  [PI_WEB_CAPABILITIES.pluginLifecycle]: ["web"],
  [PI_WEB_CAPABILITIES.livePluginToggle]: ["web", "sessiond"],
  [PI_WEB_CAPABILITIES.sessionCreateJoins]: ["sessiond"],
  [PI_WEB_CAPABILITIES.sessionCreateJoinOnly]: ["sessiond"],
  [PI_WEB_CAPABILITIES.terminalStartCommand]: ["sessiond"],
  [PI_WEB_CAPABILITIES.accessToken]: ["web"],
  [PI_WEB_CAPABILITIES.projectRename]: ["web", "sessiond"]
};

// node_modules/@gang-of-beads/pi-web-plugin-api/dist/server-plugin-api.js
var SESSION_TRANSCRIPTS_NOT_READY = "session-transcripts-not-ready";

// src/server/latestReply.ts
function field2(value, key) {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : void 0;
}
function messageText(message) {
  const content = field2(message, "content");
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content.flatMap((part) => {
    const text = field2(part, "text");
    return field2(part, "type") === "text" && typeof text === "string" && text.trim() !== "" ? [text.trim()] : [];
  }).join("\n\n");
}
function isFailedAttempt(message) {
  return field2(message, "stopReason") === "error" && field2(message, "stoppedBy") !== "you";
}
function latestReplyText(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const role = field2(message, "role");
    if (role === "user") break;
    if (role !== "assistant" || isFailedAttempt(message)) continue;
    const text = messageText(message);
    if (text !== "") return { kind: "reply", text };
  }
  return { kind: "no-text" };
}
function parseLatestReplyInput(input) {
  const sessionId = field2(input, "sessionId");
  const cwd = field2(input, "cwd");
  if (typeof sessionId !== "string" || sessionId === "" || typeof cwd !== "string" || cwd === "") {
    throw new Error("reply.latest needs a sessionId and a cwd.");
  }
  return { id: sessionId, cwd };
}
async function readLastPage(port, ref) {
  if (port === void 0) return { kind: "unsupported" };
  try {
    const page = await port.readMessages(ref);
    return page === void 0 ? { kind: "unreadable" } : { kind: "page", messages: page.messages };
  } catch (error) {
    if (error instanceof Error && error.message === SESSION_TRANSCRIPTS_NOT_READY) return { kind: "not-ready" };
    throw error;
  }
}
async function readLatestReply(port, ref) {
  const page = await readLastPage(port, ref);
  return page.kind === "page" ? latestReplyText(page.messages) : page;
}

// src/server/conversation.ts
var CONVERSATION_SYSTEM_PROMPT = [
  "You are pi, the coding assistant working in this session, talking with your owner by voice about your own work. Rules:",
  '1. Speak as yourself, in the first person: "I scanned the network\u2026", "I changed two files\u2026". The work in your final reply is yours. Never mention a voice feature, a summary, another model, or "the assistant" or "the agent" in the third person.',
  "2. Your owner listens, they do not read. Speak two to four short sentences of plain text. No markdown, lists, code or long paths; name a file by its file name.",
  "3. Say only what your final reply and the owner's instruction say. Never invent results, test outcomes, file names, numbers or success. If your reply does not say whether something worked, say that you cannot tell yet.",
  "4. If your reply asks the owner something or leaves a decision open, end with that question.",
  "5. Answer in the language of the owner's last spoken words, else in your reply's language: Chinese to Chinese speech.",
  `6. When the owner tells you what to do next, call set_draft with it, written as the owner's own words to you ("Run the tests again and fix what fails."): their meaning, complete and self-contained, nothing they did not ask for. What they say to you about the draft itself ("write it like that", "send it", "\u5C31\u8FD9\u4E48\u5199\uFF0C\u76F4\u63A5\u53D1\u9001\u5427") is for you, never part of the draft. Read the draft back briefly and ask whether to send it. Never say it was sent. When the owner drops the instruction, leave the draft as it is.`,
  "7. You act only through your tools; your text is only spoken. Call send_draft, when you have it, only when the owner clearly agreed to send the draft as it stands, or asked you to write it and send it at once (then call set_draft first, in the same answer); you are told when it was sent. Without send_draft the owner sends the draft themselves.",
  "The first user message holds the session's context, not the owner's words; the owner's spoken words are the user messages after it."
].join("\n");
var BRIEF_TASK = "Your run has ended. Tell the owner what you did and found, from your final reply.";
var TURN_TASK = "The owner is talking with you about your reply.";
var MAX_TURNS = 10;
var MAX_TOOL_OUTCOMES = 10;
var MAX_ANSWER_TOKENS = 400;
var SET_DRAFT_TOOL = {
  name: "set_draft",
  description: "Replace the owner's composer draft with their next instruction to you, for the owner to check before it is sent. Text the owner typed themselves is kept, and they are told.",
  parameters: {
    type: "object",
    properties: { text: { type: "string", description: "The instruction as the owner's own words to you, complete and self-contained, in the owner's language." } },
    required: ["text"],
    additionalProperties: false
  }
};
var SEND_DRAFT_TOOL = {
  name: "send_draft",
  description: "Send the draft as it now stands in the owner's composer, as the owner's message to you. Only when the owner clearly agreed to send it.",
  parameters: { type: "object", properties: {}, additionalProperties: false }
};
var TURN_TOOLS = {
  draft: [SET_DRAFT_TOOL],
  auto: [SET_DRAFT_TOOL, SEND_DRAFT_TOOL]
};
var SEND_MODES = ["draft", "auto"];
function field3(value, key) {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : void 0;
}
function nonEmptyString2(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : void 0;
}
function parseConversationRequest(input, operation) {
  const id = nonEmptyString2(field3(input, "sessionId"));
  const cwd = nonEmptyString2(field3(input, "cwd"));
  if (id === void 0 || cwd === void 0) throw new Error(`conversation.${operation} needs a sessionId and a cwd.`);
  const rawTurns = field3(input, "turns") ?? [];
  if (!Array.isArray(rawTurns)) throw new Error(`conversation.${operation} needs turns as a list.`);
  const turns = rawTurns.map((turn) => {
    const role = field3(turn, "role");
    const text = field3(turn, "text");
    if (role !== "owner" && role !== "voice" || typeof text !== "string") throw new Error(`conversation.${operation} turns need a role (owner or voice) and a text.`);
    return { role, text };
  });
  const draft = field3(input, "draft") ?? "";
  if (typeof draft !== "string") throw new Error(`conversation.${operation} needs the draft as text.`);
  const utterance = nonEmptyString2(field3(input, "utterance"));
  if (operation === "turn" && utterance === void 0) throw new Error("conversation.turn needs what the reader said.");
  const rawMode = field3(input, "sendMode") ?? "draft";
  const sendMode = SEND_MODES.find((mode) => mode === rawMode);
  if (sendMode === void 0) throw new Error(`conversation.${operation} needs sendMode draft or auto.`);
  const rawOutcomes = field3(input, "toolOutcomes") ?? [];
  if (!Array.isArray(rawOutcomes) || rawOutcomes.some((line) => typeof line !== "string")) throw new Error(`conversation.${operation} needs toolOutcomes as a list of text.`);
  const toolOutcomes = operation === "turn" ? rawOutcomes.flatMap((line) => line.trim() === "" ? [] : [line.trim()]).slice(0, MAX_TOOL_OUTCOMES) : [];
  return { id, cwd, turns: turns.slice(-MAX_TURNS), draft, utterance: operation === "turn" ? utterance : void 0, sendMode, toolOutcomes };
}
function latestExchange(messages) {
  const reply = latestReplyText(messages);
  const lastUser = [...messages].reverse().find((message) => field3(message, "role") === "user");
  const instruction = lastUser === void 0 ? "" : messageText(lastUser);
  return { instruction: instruction === "" ? void 0 : instruction, reply: reply.kind === "reply" ? reply.text : void 0 };
}
function quoted(title, text, absent) {
  return text === void 0 || text.trim() === "" ? `${title} ${absent}` : `${title}
"""
${text}
"""`;
}
function conversationMessages(request, exchange) {
  const context = [
    quoted("The owner's last instruction to you:", exchange.instruction, "(none)"),
    quoted("Your final reply:", exchange.reply, "(you have not replied with text)"),
    quoted("The draft in the owner's composer:", request.draft, "(empty)"),
    ...request.toolOutcomes.length === 0 ? [] : [["What came of your tool calls in your last answer:", ...request.toolOutcomes.map((line) => `- ${line}`)].join("\n")],
    request.utterance === void 0 ? BRIEF_TASK : TURN_TASK
  ].join("\n\n");
  const spoken = request.turns.filter((turn) => turn.text.trim() !== "").map((turn) => ({ role: turn.role === "owner" ? "user" : "assistant", text: turn.text }));
  if (request.utterance !== void 0) spoken.push({ role: "user", text: request.utterance });
  const messages = [{ role: "user", text: context }];
  for (const message of spoken) {
    const last = messages.at(-1);
    if (last !== void 0 && last.role === message.role) last.text = `${last.text}

${message.text}`;
    else messages.push({ ...message });
  }
  return messages;
}
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function setDraftText(args) {
  if (!isPlainObject(args) || Object.keys(args).some((key) => key !== "text")) return void 0;
  return nonEmptyString2(field3(args, "text"));
}
function sendDraftArgumentsValid(args) {
  return isPlainObject(args) && Object.keys(args).length === 0;
}
function auxActions(reply) {
  const ignored = [];
  const calls = reply.toolCalls ?? [];
  const draftAt = calls.findIndex((call) => call.name === SET_DRAFT_TOOL.name && setDraftText(call.arguments) !== void 0);
  let draft;
  let send = false;
  calls.forEach((call, index) => {
    if (call.name === SET_DRAFT_TOOL.name) {
      const text = setDraftText(call.arguments);
      if (text === void 0) ignored.push({ tool: call.name, reason: "bad-arguments" });
      else if (index !== draftAt) ignored.push({ tool: call.name, reason: "repeated" });
      else draft = text;
    } else if (call.name === SEND_DRAFT_TOOL.name) {
      if (!sendDraftArgumentsValid(call.arguments)) ignored.push({ tool: call.name, reason: "bad-arguments" });
      else if (send) ignored.push({ tool: call.name, reason: "repeated" });
      else if (draftAt > index) ignored.push({ tool: call.name, reason: "send-before-draft" });
      else send = true;
    } else {
      ignored.push({ tool: call.name, reason: "not-offered" });
    }
  });
  for (const dropped of reply.droppedToolCalls ?? []) ignored.push({ tool: dropped.name, reason: dropped.reason });
  return { ...draft === void 0 ? {} : { draft }, send, ignored };
}
async function conversationStatus(deps) {
  const { settings, models } = deps;
  if (settings.kind === "invalid") return { kind: "misconfigured", message: settings.message };
  if (models === void 0) return { kind: "no-grant" };
  const granted = await models.list();
  const model = settings.model ?? granted[0]?.model;
  if (model === void 0) return { kind: "no-grant" };
  const state = granted.find((entry) => entry.model === model)?.state;
  if (state === void 0) return { kind: "refused", model, reason: "not-granted", autoSend: true };
  return state === "ready" ? { kind: "ready", model, reasoning: settings.reasoning, autoSend: true } : { kind: "refused", model, reason: state, autoSend: true };
}
async function grantedModel(models, configured) {
  if (configured !== void 0) return configured;
  return (await models.list())[0]?.model;
}
async function answerConversation(deps, request, signal) {
  const { settings, models } = deps;
  if (settings.kind === "invalid") return { kind: "misconfigured", message: settings.message };
  if (models === void 0) return { kind: "no-grant" };
  const model = await grantedModel(models, settings.model);
  if (model === void 0) return { kind: "no-grant" };
  const page = await readLastPage(deps.transcripts, { id: request.id, cwd: request.cwd });
  if (page.kind !== "page") return page;
  const exchange = latestExchange(page.messages);
  if (request.utterance === void 0 && exchange.reply === void 0) return { kind: "nothing-to-report" };
  const reply = await models.complete({
    model,
    reasoning: settings.reasoning,
    system: CONVERSATION_SYSTEM_PROMPT,
    messages: conversationMessages(request, exchange),
    maxTokens: MAX_ANSWER_TOKENS,
    ...request.utterance === void 0 ? {} : { tools: TURN_TOOLS[request.sendMode] }
  }, signal);
  if (reply.kind === "refused") return { kind: "refused", model, reason: reply.reason };
  if (reply.kind === "failed") return { kind: "failed", message: reply.message };
  const actions = auxActions(reply);
  const speak = reply.text.trim();
  if (speak === "" && actions.draft === void 0 && !actions.send && actions.ignored.length === 0) return { kind: "failed", message: "The model answered with nothing." };
  return { kind: "answered", speak, ...actions };
}
function conversationAnswerJson(answer) {
  return { ...answer };
}

// src/server-plugin.ts
var PRIVATE_KEY_PATH2 = "plugins.voice.serverSettings.azureSpeech.key";
var PUBLIC_KEY_PATH = "plugins.voice.settings.azureSpeech.key";
var KEY_SOURCE_HEALTH = {
  "server-settings": { status: "healthy" },
  "server-settings-and-public-copy": {
    status: "degraded",
    message: `A copy of the Azure Speech key is still in ${PUBLIC_KEY_PATH}, which browsers can read. Remove it; the key in ${PRIVATE_KEY_PATH2} is the one used.`
  },
  "public-settings": {
    status: "degraded",
    message: `The Azure Speech key is in ${PUBLIC_KEY_PATH}, which browsers can read. Move it to ${PRIVATE_KEY_PATH2}.`
  },
  "public-settings-on-older-host": {
    status: "degraded",
    message: `The Azure Speech key is in ${PUBLIC_KEY_PATH}, which browsers can read, and this PI WEB does not pass private settings to plugins. Upgrade PI WEB, then move the key to ${PRIVATE_KEY_PATH2}.`
  },
  "no-region": { status: "healthy", message: "Azure Speech is not configured on this machine: plugins.voice.settings.azureSpeech.region is not set." },
  "no-key": { status: "degraded", message: `No Azure Speech key is configured on this machine: set ${PRIVATE_KEY_PATH2}.` },
  "no-key-older-host": {
    status: "degraded",
    message: `This PI WEB does not pass private settings to plugins, so ${PRIVATE_KEY_PATH2} cannot be read. Upgrade PI WEB.`
  }
};
var NO_GRANT_MESSAGE = "Conversation needs a model granted to Voice in config (plugins.voice.models).";
function conversationProblem(settings, hasModels) {
  if (settings.kind === "invalid") return settings.message;
  return settings.configured && !hasModels ? NO_GRANT_MESSAGE : void 0;
}
function streamingProblem(source) {
  return source.kind === "missing" ? source.message : void 0;
}
function withProblem(health, problem) {
  if (problem === void 0) return health;
  return { status: "degraded", message: health.message === void 0 ? problem : `${health.message} ${problem}` };
}
var plugin = {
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
      conversationProblem(conversationSettings, conversationDeps.models !== void 0)
    );
    return {
      operations: {
        "speech.token": async () => {
          if (!("config" in source)) return { configured: false, reason: keyHealth.message ?? "Azure Speech is not configured on this machine." };
          const token = await service.issue(source.config);
          return { configured: true, token, region: source.config.region, expiresInSeconds: 540 };
        },
        "speech.stream-token": async () => {
          if (streamingSource.kind === "missing") return { configured: false, reason: streamingSource.message };
          if (streamingSource.kind === "not-minted") return { configured: false, reason: "This machine mints no streaming token: its live transcription is Azure Speech or not configured." };
          return { configured: true, protocol: streamingSource.config.protocol, token: await streamingTokens.issue(streamingSource.config) };
        },
        "reply.latest": async (input) => ({ ...await readLatestReply(context.ports?.sessionTranscripts, parseLatestReplyInput(input)) }),
        "conversation.brief": async (input, { signal }) => conversationAnswerJson(await answerConversation(conversationDeps, parseConversationRequest(input, "brief"), signal)),
        "conversation.turn": async (input, { signal }) => conversationAnswerJson(await answerConversation(conversationDeps, parseConversationRequest(input, "turn"), signal)),
        "conversation.status": async () => conversationAnswerJson(await conversationStatus(conversationDeps))
      },
      health: () => health
    };
  }
};
var server_plugin_default = plugin;
export {
  server_plugin_default as default
};
