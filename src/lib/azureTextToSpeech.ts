import type { SpeechCredential } from "./speechTokenRequest.js";

/**
 * Speech from Azure's text-to-speech REST endpoint, called from the page with
 * the same ten-minute token dictation uses, so the key stays on the machine.
 * The service refuses a request without a User-Agent; a browser always sends
 * its own (checked from a page: 200 audio/mpeg), so no server hop is needed.
 */

const OUTPUT_FORMAT = "audio-24khz-48kbitrate-mono-mp3";

const XML_ESCAPES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&apos;" };

export function escapeXml(text: string): string {
  return text.replace(/[&<>"']/gu, (character) => XML_ESCAPES[character] ?? character);
}

/** The voice's locale, the first two parts of its name ("zh-CN-XiaoxiaoNeural" is zh-CN). */
export function voiceLocale(voice: string): string {
  return voice.split("-").slice(0, 2).join("-");
}

export function azureSpeechSsml(text: string, voice: string): string {
  return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${escapeXml(voiceLocale(voice))}"><voice name="${escapeXml(voice)}">${escapeXml(text)}</voice></speak>`;
}

export function azureSpeechEndpoint(region: string): string {
  return `https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`;
}

/** One piece of speech as mp3. Rejects with the status, never the body, on a refusal. */
export async function synthesizeAzureSpeech(
  request: { readonly credential: SpeechCredential; readonly voice: string; readonly text: string },
  signal: AbortSignal,
  fetchImpl: typeof fetch,
): Promise<Blob> {
  const response = await fetchImpl(azureSpeechEndpoint(request.credential.region), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${request.credential.token}`,
      "Content-Type": "application/ssml+xml",
      "X-Microsoft-OutputFormat": OUTPUT_FORMAT,
    },
    body: azureSpeechSsml(request.text, request.voice),
    signal,
  });
  if (!response.ok) throw new Error(`Azure Speech answered ${String(response.status)}`);
  return await response.blob();
}
