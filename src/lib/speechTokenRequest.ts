export interface SpeechCredential {
  token: string;
  region: string;
}

export type CallOperation = (operation: string, input?: unknown) => Promise<unknown>;

/**
 * The account key stays on the server; the browser gets a short-lived token
 * for the streaming socket and for a whole-clip upload to Azure Speech. The token is minted by this plugin's own daemon
 * operation, and the path is built by the host, which owns the single place an
 * application path becomes an absolute URL.
 *
 * An unconfigured install answers that it is unconfigured, with the server's
 * reason when it gives one, rather than a credential, and dictation reports
 * that instead of failing obscurely.
 */
export function speechTokenRequester(callOperation: CallOperation): () => Promise<SpeechCredential> {
  return async () => parseSpeechCredential(await callOperation("speech.token"));
}

export function parseSpeechCredential(value: unknown): SpeechCredential {
  if (typeof value !== "object" || value === null) throw new Error("The speech token response was not an object.");
  const record: Record<string, unknown> = { ...value };
  if (record["configured"] === false) {
    const reason = record["reason"];
    throw new Error(typeof reason === "string" && reason !== "" ? reason : "Azure Speech is not configured on this machine.");
  }
  const token = record["token"];
  const region = record["region"];
  if (typeof token !== "string" || token === "") throw new Error("The speech token response carried no token.");
  if (typeof region !== "string" || region === "") throw new Error("The speech token response carried no region.");
  return { token, region };
}

/**
 * A streaming socket's token from the operation its protocol names
 * (speechSocketClients.ts `SPEECH_TOKEN_OPERATIONS`); only the token is used.
 */
export function socketTokenRequester(callOperation: CallOperation, operation: string): () => Promise<{ token: string }> {
  return async () => {
    const answer = await callOperation(operation);
    if (typeof answer !== "object" || answer === null) throw new Error("The speech token response was not an object.");
    const record: Record<string, unknown> = { ...answer };
    const reason = record["reason"];
    if (record["configured"] === false) throw new Error(typeof reason === "string" && reason !== "" ? reason : "Live transcription is not configured on this machine.");
    const token = record["token"];
    if (typeof token !== "string" || token === "") throw new Error("The speech token response carried no token.");
    return { token };
  };
}
