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

// node_modules/@gang-of-beads/pi-web-plugin-api/dist/shared/apiTypes.js
var PI_WEB_CAPABILITIES = {
  pluginLifecycle: "plugins.lifecycle",
  /** A plugin toggle applies live and the machine announces it with `plugins.changed` (B19 slice C). */
  livePluginToggle: "plugins.live-toggle"
};
var SESSION_UNREAD_CWD_MAX_LENGTH = 32 * 1024;
var SESSION_NOTIFICATION_MESSAGE_BYTES = 8 * 1024;

// node_modules/@gang-of-beads/pi-web-plugin-api/dist/shared/capabilities.js
var KNOWN_PI_WEB_CAPABILITIES = Object.values(PI_WEB_CAPABILITIES);
var knownPiWebCapabilities = new Set(KNOWN_PI_WEB_CAPABILITIES);
var WEB_RUNTIME_CAPABILITIES = [
  PI_WEB_CAPABILITIES.pluginLifecycle,
  PI_WEB_CAPABILITIES.livePluginToggle
];
var SESSIOND_RUNTIME_CAPABILITIES = [
  PI_WEB_CAPABILITIES.livePluginToggle
];
var EFFECTIVE_CAPABILITY_REQUIREMENTS = {
  [PI_WEB_CAPABILITIES.pluginLifecycle]: ["web"],
  [PI_WEB_CAPABILITIES.livePluginToggle]: ["web", "sessiond"]
};

// node_modules/@gang-of-beads/pi-web-plugin-api/dist/server-plugin-api.js
var SESSION_TRANSCRIPTS_NOT_READY = "session-transcripts-not-ready";

// src/server/latestReply.ts
function field(value, key) {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : void 0;
}
function messageText(message) {
  const content = field(message, "content");
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content.flatMap((part) => {
    const text = field(part, "text");
    return field(part, "type") === "text" && typeof text === "string" && text.trim() !== "" ? [text.trim()] : [];
  }).join("\n\n");
}
function isFailedAttempt(message) {
  return field(message, "stopReason") === "error" && field(message, "stoppedBy") !== "you";
}
function latestReplyText(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const role = field(message, "role");
    if (role === "user") break;
    if (role !== "assistant" || isFailedAttempt(message)) continue;
    const text = messageText(message);
    if (text !== "") return { kind: "reply", text };
  }
  return { kind: "no-text" };
}
function parseLatestReplyInput(input) {
  const sessionId = field(input, "sessionId");
  const cwd = field(input, "cwd");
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
  "You talk with the owner of a coding agent's session about the agent's work. Rules:",
  "1. They listen, they do not read. Speak two to four short sentences of plain text. No markdown, lists, code or long paths; name a file by its file name.",
  "2. Report only what the agent's reply and the owner's instruction say. Never invent results, test outcomes, file names, numbers or success. If the reply does not say whether something worked, say that it does not say.",
  "3. If the reply asks the owner something or leaves a decision open, end with that question.",
  "4. Answer in the language of the owner's last spoken words, else in the reply's language: Chinese to Chinese speech.",
  "5. When the owner gives the agent an instruction, call set_draft with it: their meaning, complete and self-contained, nothing they did not ask for. Read the draft back briefly and ask whether to send it. Never say it was sent. When the owner drops the instruction, leave the draft as it is.",
  "6. You act only through your tools; your text is only spoken. Call send_draft, when you have it, only when the owner clearly agreed to send the draft as it stands, or asked you to write it and send it at once (then call set_draft first, in the same answer); Voice says when it was sent. Without send_draft the owner sends the draft themselves.",
  "The first user message holds the session's context, not the owner's words; the owner's spoken words are the user messages after it."
].join("\n");
var BRIEF_TASK = "The agent's run has ended. Report its final reply to the owner.";
var TURN_TASK = "The owner is talking with you about this reply.";
var MAX_TURNS = 10;
var MAX_TOOL_OUTCOMES = 10;
var MAX_ANSWER_TOKENS = 400;
var SET_DRAFT_TOOL = {
  name: "set_draft",
  description: "Replace the owner's composer draft with an instruction for the agent, for the owner to check before it is sent. Voice keeps text the owner typed themselves and tells them instead.",
  parameters: {
    type: "object",
    properties: { text: { type: "string", description: "The instruction, complete and self-contained, in the owner's language." } },
    required: ["text"],
    additionalProperties: false
  }
};
var SEND_DRAFT_TOOL = {
  name: "send_draft",
  description: "Send the draft as it now stands in the owner's composer to the agent, as the owner's message. Only when the owner clearly agreed to send it.",
  parameters: { type: "object", properties: {}, additionalProperties: false }
};
var TURN_TOOLS = {
  draft: [SET_DRAFT_TOOL],
  auto: [SET_DRAFT_TOOL, SEND_DRAFT_TOOL]
};
var SEND_MODES = ["draft", "auto"];
function field2(value, key) {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : void 0;
}
function nonEmptyString2(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : void 0;
}
function parseConversationRequest(input, operation) {
  const id = nonEmptyString2(field2(input, "sessionId"));
  const cwd = nonEmptyString2(field2(input, "cwd"));
  if (id === void 0 || cwd === void 0) throw new Error(`conversation.${operation} needs a sessionId and a cwd.`);
  const rawTurns = field2(input, "turns") ?? [];
  if (!Array.isArray(rawTurns)) throw new Error(`conversation.${operation} needs turns as a list.`);
  const turns = rawTurns.map((turn) => {
    const role = field2(turn, "role");
    const text = field2(turn, "text");
    if (role !== "owner" && role !== "voice" || typeof text !== "string") throw new Error(`conversation.${operation} turns need a role (owner or voice) and a text.`);
    return { role, text };
  });
  const draft = field2(input, "draft") ?? "";
  if (typeof draft !== "string") throw new Error(`conversation.${operation} needs the draft as text.`);
  const utterance = nonEmptyString2(field2(input, "utterance"));
  if (operation === "turn" && utterance === void 0) throw new Error("conversation.turn needs what the reader said.");
  const rawMode = field2(input, "sendMode") ?? "draft";
  const sendMode = SEND_MODES.find((mode) => mode === rawMode);
  if (sendMode === void 0) throw new Error(`conversation.${operation} needs sendMode draft or auto.`);
  const rawOutcomes = field2(input, "toolOutcomes") ?? [];
  if (!Array.isArray(rawOutcomes) || rawOutcomes.some((line) => typeof line !== "string")) throw new Error(`conversation.${operation} needs toolOutcomes as a list of text.`);
  const toolOutcomes = operation === "turn" ? rawOutcomes.flatMap((line) => line.trim() === "" ? [] : [line.trim()]).slice(0, MAX_TOOL_OUTCOMES) : [];
  return { id, cwd, turns: turns.slice(-MAX_TURNS), draft, utterance: operation === "turn" ? utterance : void 0, sendMode, toolOutcomes };
}
function latestExchange(messages) {
  const reply = latestReplyText(messages);
  const lastUser = [...messages].reverse().find((message) => field2(message, "role") === "user");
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
    quoted("The owner's last instruction to the agent:", exchange.instruction, "(none)"),
    quoted("The agent's final reply:", exchange.reply, "(the agent has not replied with text)"),
    quoted("The draft in the owner's composer:", request.draft, "(empty)"),
    ...request.toolOutcomes.length === 0 ? [] : [["What Voice did with your last answer:", ...request.toolOutcomes.map((line) => `- ${line}`)].join("\n")],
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
  return nonEmptyString2(field2(args, "text"));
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

// src/voiceSettings.ts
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
  const allowed = CONVERSATION_REASONING.find((candidate) => candidate === reasoning);
  if (allowed === void 0) return { kind: "invalid", message: "plugins.voice.settings.conversation.reasoning must be off, minimal or low." };
  return { kind: "valid", configured: true, model, reasoning: allowed };
}

// src/server-plugin.ts
var PRIVATE_KEY_PATH = "plugins.voice.serverSettings.azureSpeech.key";
var PUBLIC_KEY_PATH = "plugins.voice.settings.azureSpeech.key";
var KEY_SOURCE_HEALTH = {
  "server-settings": { status: "healthy" },
  "server-settings-and-public-copy": {
    status: "degraded",
    message: `A copy of the Azure Speech key is still in ${PUBLIC_KEY_PATH}, which browsers can read. Remove it; the key in ${PRIVATE_KEY_PATH} is the one used.`
  },
  "public-settings": {
    status: "degraded",
    message: `The Azure Speech key is in ${PUBLIC_KEY_PATH}, which browsers can read. Move it to ${PRIVATE_KEY_PATH}.`
  },
  "public-settings-on-older-host": {
    status: "degraded",
    message: `The Azure Speech key is in ${PUBLIC_KEY_PATH}, which browsers can read, and this PI WEB does not pass private settings to plugins. Upgrade PI WEB, then move the key to ${PRIVATE_KEY_PATH}.`
  },
  "no-region": { status: "healthy", message: "Azure Speech is not configured on this machine: plugins.voice.settings.azureSpeech.region is not set." },
  "no-key": { status: "degraded", message: `No Azure Speech key is configured on this machine: set ${PRIVATE_KEY_PATH}.` },
  "no-key-older-host": {
    status: "degraded",
    message: `This PI WEB does not pass private settings to plugins, so ${PRIVATE_KEY_PATH} cannot be read. Upgrade PI WEB.`
  }
};
var NO_GRANT_MESSAGE = "Conversation needs a model granted to Voice in config (plugins.voice.models).";
function conversationProblem(settings, hasModels) {
  if (settings.kind === "invalid") return settings.message;
  return settings.configured && !hasModels ? NO_GRANT_MESSAGE : void 0;
}
function withConversationProblem(health, problem) {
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
    const keyHealth = KEY_SOURCE_HEALTH[source.kind];
    const health = withConversationProblem(keyHealth, conversationProblem(conversationSettings, conversationDeps.models !== void 0));
    return {
      operations: {
        "speech.token": async () => {
          if (!("config" in source)) return { configured: false, reason: keyHealth.message ?? "Azure Speech is not configured on this machine." };
          const token = await service.issue(source.config);
          return { configured: true, token, region: source.config.region, expiresInSeconds: 540 };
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
