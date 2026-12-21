# Changelog

## Unreleased

- On a page that presents no composer controls (a frontend from a plugin in PI WEB's frontend runtime), the Voice page offers dictation itself: a **Dictate** section with one key, the same states on its own line, and the words written into the session's draft. Under PI WEB's own frontend nothing changes: Dictate stays in the composer and the page has no such section.

## 0.1.2

- Abandoning a dictation now really abandons it: a composer that goes away (session or machine switched) or the plugin unloading cancels the capture, and a transcription that lands afterwards neither inserts its text into the gone composer nor re-reports an idle. A socket or microphone failure arriving after the cancel no longer paints an error back over it; a failure while the session is still live still shows. Dictate also abandons through one place now, including when a roll hears nothing and when a failure retires.

## 0.1.1

- The capture state now retires with the notice a failure and a refusal already raise: the notice leaves on its own after five seconds or by its close button, and the controller returns to idle shortly after, releasing the microphone. A failed token fetch stops looking like a broken button, and a refusal goes the same way because a tap retries it. A stale timer cannot undo a state that came back in the meantime.
- A configured `azureSpeech.resource` whose `<resource>.cognitiveservices.azure.com` host does not exist made every token request end in a bare `fetch failed` before reaching Azure; the regional endpoint now takes over when the resource is left empty.

## 0.1.0

- First release. The Voice plugin moves out of PI WEB's bundled plugins into this repository, unchanged in behaviour: the **Dictate** button in the composer, live dictation to Azure Speech, recorded clips, and the server part that keeps the Azure Speech key and hands the page a short-lived token. The plugin id stays `voice`, so existing `plugins.voice` `settings` and `serverSettings` keep applying.
- Install with `pi install npm:@gang-of-beads/pi-web-voice`; the Gang of Beads preset installs it too.
