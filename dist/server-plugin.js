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
        }
      },
      health: () => health
    };
  }
};
var server_plugin_default = plugin;
export {
  server_plugin_default as default
};
