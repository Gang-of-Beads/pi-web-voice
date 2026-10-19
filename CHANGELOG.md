# Changelog

## Unreleased

- **Read replies aloud.** A **Voice** button beside **Dictate** opens "Voice on this device": **Read replies aloud** (per device, off by default) reads the last reply when a run of the session on screen completes, says one line when it failed, and stays silent when it was stopped; **Read the last reply** reads it now. Replies are read as sentences (code, tables and links are summarised), stop after `speech.maxChars` (700) characters, and are spoken by the Azure voice `speech.voice` (`zh-CN-XiaoxiaoNeural`) with the existing token, or the browser's own voice without Azure Speech. A new run, Stop, dictation, leaving the session or the page going to the background stops speech. Needs a PI WEB release newer than 2.202610.14.
- **Read aloud on a message.** Each assistant message has a **Read aloud** button left of Copy that reads that message and turns into a stop button while it plays. Needs a PI WEB release newer than 2.202610.14; older releases do not draw it.
- **Conversation mode.** **Start conversation** in the Voice dialog: a model granted to Voice (`plugins.voice.models`; `settings.conversation.model` picks one, the first by default, reasoning off) reports each reply in a few spoken sentences instead of reading it, ends with its open question, and answers Chinese with Chinese. The Voice button becomes **Talk**; an instruction you agree on becomes the composer draft, never over text you typed, and you press **Send**. The action palette's **Voice conversation** shows what was said and ends it. Failures are said plainly in the status line. Needs a PI WEB release newer than 2.202610.14 with the model grant.

## 0.1.0

- First release. The Voice plugin moves out of PI WEB's bundled plugins into this repository, unchanged in behaviour: the **Dictate** button in the composer, live dictation to Azure Speech, recorded clips, and the server part that keeps the Azure Speech key and hands the page a short-lived token. The plugin id stays `voice`, so existing `plugins.voice` `settings` and `serverSettings` keep applying.
- Install with `pi install npm:@gang-of-beads/pi-web-voice`; the Gang of Beads preset installs it too.
