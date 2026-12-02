# Changelog

## 0.1.1

- A dictation failure no longer sits under the composer forever. It stays readable for eight seconds, then the control returns to idle, so a failed token fetch stops looking like a broken button. A refusal retires the same way, since a tap retries it. A newer state is never undone by an older failure's timer, and a live session that a service error left running is closed when the message retires instead of being left under an idle control.
- A configured `azureSpeech.resource` whose `<resource>.cognitiveservices.azure.com` host does not exist made every token request end in a bare `fetch failed` before reaching Azure; the regional endpoint now takes over when the resource is left empty.

## 0.1.0

- First release. The Voice plugin moves out of PI WEB's bundled plugins into this repository, unchanged in behaviour: the **Dictate** button in the composer, live dictation to Azure Speech, recorded clips, and the server part that keeps the Azure Speech key and hands the page a short-lived token. The plugin id stays `voice`, so existing `plugins.voice` `settings` and `serverSettings` keep applying.
- Install with `pi install npm:@gang-of-beads/pi-web-voice`; the Gang of Beads preset installs it too.
