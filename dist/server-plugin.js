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
async function readLatestReply(port, ref) {
  if (port === void 0) return { kind: "unsupported" };
  try {
    const page = await port.readMessages(ref);
    return page === void 0 ? { kind: "unreadable" } : latestReplyText(page.messages);
  } catch (error) {
    if (error instanceof Error && error.message === SESSION_TRANSCRIPTS_NOT_READY) return { kind: "not-ready" };
    throw error;
  }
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
var plugin = {
  apiVersion: 1,
  name: "Voice",
  activate: (context) => {
    const service = createAzureSpeechTokenService();
    const source = resolveAzureSpeechKey(context.settings, context.serverSettings);
    const health = KEY_SOURCE_HEALTH[source.kind];
    return {
      operations: {
        "speech.token": async () => {
          if (!("config" in source)) return { configured: false, reason: health.message ?? "Azure Speech is not configured on this machine." };
          const token = await service.issue(source.config);
          return { configured: true, token, region: source.config.region, expiresInSeconds: 540 };
        },
        "reply.latest": async (input) => ({ ...await readLatestReply(context.ports?.sessionTranscripts, parseLatestReplyInput(input)) })
      },
      health: () => health
    };
  }
};
var server_plugin_default = plugin;
export {
  server_plugin_default as default
};
