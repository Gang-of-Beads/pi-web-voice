# pi-web-voice

A [PI WEB](https://github.com/Gang-of-Beads/pi-web) plugin for voice: a **Dictate** button in the composer turns what you say into prompt text, and the **Voice** page in **Go to** reads the agent's replies aloud or talks them over with you.

- Live dictation streams to Azure Speech, an OpenAI Realtime compatible service or Deepgram, and words appear in the draft while you speak.
- Without streaming, the clip is recorded and sent to a speech-to-text endpoint when you stop, such as Azure Speech or a Whisper-compatible service.
- Replies are read with an Azure neural voice, or with the browser's own voice when Azure Speech is not configured.
- In conversation mode the assistant tells you what it did in a few spoken sentences and listens to you continuously, through a small model you grant to Voice; what you agree on becomes the draft you send.
- Service keys stay on the machine; the page only gets a token that expires.

## Requirements

- A PI WEB release later than 2.202610.12. Earlier releases bundle their own copy of this plugin, which wins over an installed one (Settings → PI WEB plugins reports the duplicate id).
- PI WEB opened over HTTPS (or on `localhost`): browsers allow the microphone only on a secure page. See [remote access](https://github.com/Gang-of-Beads/pi-web/blob/main/docs/install.md#remote-access).
- A speech-to-text service you configure, such as an Azure Speech resource.
- For conversation mode: a PI WEB release newer than 2.202610.14 that lets plugins call models (`plugins.<id>.models`), and live dictation configured (a `streaming` block).
- For reading replies aloud: a PI WEB release newer than 2.202610.14. On older releases the Voice page offers only **Read the last reply**, and says that reading replies as they end needs a newer PI WEB. A PI WEB that cannot open a plugin's page from a button shows a small **Voice on this device** dialog instead, with this device's rows; the Voice page is still in **Go to**.

## Install

```sh
pi install npm:@gang-of-beads/pi-web-voice
```

The installer's [Gang of Beads preset](https://github.com/Gang-of-Beads/pi-web/blob/main/docs/install.md#gang-of-beads-preset) installs it too. To follow `main` instead of releases, install `git:github.com/Gang-of-Beads/pi-web-voice`.

The plugin has a server part, so restart the PI WEB session daemon, then reload the PI WEB tab. To remove it, run `pi remove npm:@gang-of-beads/pi-web-voice` and restart the daemon again.

## Configure

The composer shows **Dictate** only once `plugins.voice.settings` names a service with an `endpoint`. For Azure Speech, name the service in `settings` and put the key in `serverSettings`, which no browser receives ([private plugin settings](https://github.com/Gang-of-Beads/pi-web/blob/main/docs/config.md#private-plugin-settings)):

```json
{
  "plugins": {
    "voice": {
      "settings": {
        "endpoint": "https://westeurope.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1",
        "language": "en-US",
        "streaming": {
          "protocol": "azure-speech",
          "url": "wss://westeurope.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1"
        },
        "azureSpeech": { "region": "westeurope", "resource": "example-speech" }
      },
      "serverSettings": {
        "azureSpeech": { "key": "replace-with-your-key" }
      }
    }
  }
}
```

Then restart the session daemon and reload the tab; a changed `settings` or `serverSettings` block applies at the daemon's next start, and the plugin's card shows **Restart required** until then.

| Key | Meaning |
|---|---|
| `settings.endpoint` | Required. Where a recorded clip is uploaded when you stop. |
| `settings.language` | Sent with the clip, and with the live connection to Azure Speech, which refuses the connection without it. |
| `settings.model` | Sent with the clip, for services that choose a model per request. |
| `settings.streaming` | Makes dictation live: `protocol` (`azure-speech`, `openai-realtime` or `deepgram`) and `url`, the socket address. Without this block, dictation records a clip. See [Live transcription services](#live-transcription-services). |
| `settings.streaming.model` | The transcription model: required for `openai-realtime` (such as `gpt-4o-transcribe`), optional for `deepgram` (such as `nova-3`). |
| `settings.streaming.language` | The language for the live connection, instead of `settings.language`; for `openai-realtime` an ISO-639-1 code such as `zh`. |
| `serverSettings.streaming.key` | The `openai-realtime` or `deepgram` key. |
| `settings.azureSpeech.region` | The resource's region. Required for Azure Speech. |
| `settings.azureSpeech.resource` | The resource's custom subdomain; tokens are requested from it, or from the region's endpoint when it is absent. |
| `serverSettings.azureSpeech.key` | The subscription key. |

- **Live protocols.** A `streaming` block that names `browser`, or has no `url`, shows the reason in the composer instead of recording a clip. `streaming.tokenEndpoint` is ignored.
- **Other services.** An `endpoint` with no `azureSpeech` block, such as a Whisper-compatible service on the same host, receives the clip as a form upload (`file`, plus `model` and `language` when set), without a credential.
- **Failure messages.** A dictation failure stays above the input for five seconds, or until you close it with × on a host that supports dismissible composer statuses. Closing the message does not retry dictation, send anything or change the draft. Listening and transcription progress do not expire. A new failure gets its own five seconds.
- **Sessions.** A dictation and its status line belong to the session you started it in. Switching to another session or machine stops the dictation and releases the microphone, and text that arrives afterwards goes into the draft of the session it was started in. A new session finishing its start while you dictate is not a switch: the dictation goes on in it.

### Live transcription services

The page connects to the socket itself, with a short-lived token the server part mints from the key in `serverSettings`; the key never reaches a browser. A `ws://` url is refused unless it names this machine (`localhost`, `127.0.0.0/8`, `::1`), because minting would send the key in clear text: the card and the composer say "Live transcription refuses to send the key over ws:// to <host>; use wss://".

| `protocol` | `url` | How the token is minted |
|---|---|---|
| `azure-speech` | `wss://<region>.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1` | Azure's ten-minute token, from `serverSettings.azureSpeech.key` (above). |
| `openai-realtime` | `wss://api.openai.com/v1/realtime`, or a compatible service's socket | `POST <url as https>/client_secrets` with `Authorization: Bearer <key>`, creating a transcription session with `streaming.model`, `streaming.language` and server voice detection; the answer's `value` is the token. |
| `deepgram` | `wss://api.deepgram.com/v1/listen` (or a regional host) | `POST https://<host>/v1/auth/grant` with `Authorization: Token <key>`; the answer's `access_token` is the token. |

- **OpenAI Realtime compatible.** The page sends 24 kHz PCM16 audio as `input_audio_buffer.append` and reads `conversation.item.input_audio_transcription.delta` / `.completed`, with the token in the `openai-insecure-api-key.<token>` socket subprotocol and `intent=transcription` added to the url unless it names an `intent` or `model`. A self-hosted service must answer the `client_secrets` request with `{ "value": "<token>" }` and accept that token on its socket. Azure OpenAI's sockets take credentials only in headers, which a browser cannot set, so Azure OpenAI is not expected to work directly.
- **Deepgram.** The page sends 16 kHz `linear16` audio with interim results on (`streaming.model` and `streaming.language` ride in the url) and passes the token as the `bearer` socket subprotocol. These Deepgram details were written from its published documentation without a live check; the plugin's card and the composer say what failed if the service disagrees.

## Under another frontend

PI WEB lets a plugin bring a frontend that draws the whole page in place of PI WEB's own. Such a page has no composer of PI WEB's and no keys on its messages, so **Dictate** and **Read aloud** are drawn nowhere there, and PI WEB tells the plugin so (`context.presents`). The Voice page, which every frontend is handed, then carries the plugin by itself:

- A **Dictate** section appears on the page, once a service is configured: one key that reads **Dictate**, then **Stop dictating** while it listens, with the same states on the line under it. What you say is written into the session's draft, which is the draft such a frontend shows in the field you write in (`visit.draft`); with live transcription the words appear there as you speak.
- **Read the last reply**, **Read replies aloud** and the conversation work as they do everywhere; the conversation's draft is that same draft, and "send it" sends it.
- Reading one particular earlier reply needs the key on that reply, which only PI WEB's own frontend draws.

Under PI WEB's own frontend, and on a PI WEB from before `presents`, nothing changes: Dictate stays in the composer and the page has no Dictate section.

## Read replies aloud

Open the **Voice** page from **Go to**; it belongs to the session on screen. Dictate is the plugin's only button in the composer. The page's first section, **This device**:

- **Read replies aloud** (off until you turn it on): when a run of the session on screen ends, this device reads its last reply. The choice belongs to this browser; another phone or computer has its own. Only a PI WEB tab that is on screen speaks, and a run another device asked for is not read here.
- **Read the last reply**: reads the session's last reply now (**Stop reading** while something is read).
- Which voice speaks: the Azure voice, or "the browser voice (lower quality)".

Each assistant message also has a **Read aloud** button (a speaker, left of Copy) that reads that message; while it reads, the button shows a stop mark and a tap stops it. A reply still being written has no such button yet. Reading another message, or a reply that ends, replaces what was being read.

While something is read, the Voice page shows **Stop reading** and a line that says what is going on.

What is read, and what is not:

| The run | What you hear |
|---|---|
| Completed | Its last reply. |
| Failed | One line: "The run failed" (in Chinese for a Chinese voice). |
| Stopped or interrupted | Nothing. |
| Ended in a way the page could not tell | Nothing; the Voice page says so and offers the last reply. |

- A reply is read as sentences: code blocks become "code block omitted", tables "a table with N rows", links their text, and a bare address "a link"; headings, lists and emphasis are read as plain words. Chinese words are used when at least 30 % of the reply's letters are Chinese.
- A long reply stops after `speech.maxChars` characters, at the end of a sentence, and says the rest is on screen.
- A run that only used tools has no words to read, and the Voice page says so; the reply before it is not read instead.
- Speech stops when a new run starts in that session, when you press Stop, start dictating, leave the session, or the page goes to the background (it does not resume by itself).
- On a phone, sound can only start after a tap: tap **Read the last reply** or **Read aloud** once after opening PI WEB.

| Key | Meaning |
|---|---|
| `settings.speech.voice` | The Azure voice. Default `zh-CN-XiaoxiaoNeural`, which also reads English words in a Chinese reply. |
| `settings.speech.maxChars` | Where a reading stops. Default `700`. |

Without an `azureSpeech` block the browser's own voice reads, and the Voice page says "browser voice (lower quality)". A browser with no voice of its own shows no Read aloud buttons.

## Conversation mode

**Start conversation** on the Voice page turns the session on screen into a spoken conversation with the assistant itself, called **pi** there. pi tells you what it did when a reply ends instead of reading it, you answer by voice, and an instruction you agree on is written into the composer as the draft, where you can read and change it before it is sent. It speaks in the first person ("I changed three files…") and writes instructions in your own words. The model behind it only talks; it acts through two tools: writing the draft, and, only in **Auto send**, sending it.

1. When a run ends (or at once, if the session is idle), pi says in two to four sentences what it did and found, in the language you last spoke, else the reply's, and ends with the reply's open question if it has one. It says only what the reply says.
2. While the conversation is on, the microphone listens all the time through the live transcription service (a `streaming` block is required); there is no button to press per sentence. Your words show on the page's state line as you speak, and when the service settles a phrase and you then stay silent for `conversation.endSilenceMs` (1.2 s by default), what you said is your turn.
3. When you tell it what to do next, it writes that as the draft and asks whether to send it. A draft you typed yourself is never overwritten: pi says it left it as it is, and **Use pi's draft** on the Voice page replaces it with the proposal. Declining leaves the draft as it is.
4. Press **Send** as usual, or say one of the fixed phrases "发送", "发吧", "确认", "send", "send it" or "yes, send" (nothing else counts, and the model is not asked). The plugin then presses Send for the draft on screen, with any changes you made; the message's details say "Sent with Voice". It never sends a proposal that did not go into the draft, and on a PI WEB without this it says "Tap Send to send it". The next reply is reported the same way.

The conversation writes and sends through the Voice page itself, so it works with the page full screen on a phone and without opening the session's chat first: the draft it writes is the one you find in the composer when you go back. A draft that starts with `/` or is a `!` shell command is never sent: pi says "Your draft starts with a command, so I did not send it." On a PI WEB older than pages that write the draft, it goes through the composer instead, so open the session's chat once before you start, and on a phone keep the chat on screen to send.

The conversation lives only on the Voice page: its state, the words it hears and every failure show on the page's state line, not in the composer, and **End conversation** ends it. **Dictate** works as always during a conversation; only one recogniser listens at a time, so while you dictate the conversation stops listening and the page says "Listening paused while you dictate", and it listens again when the dictation ends.

The page's **Conversation** section says which model talks ("Model: provider/model-id, reasoning off"), asked from the machine each time the page opens, or why there is none; without a usable model **Start conversation** is disabled. It also shows the state line ("Listening… what you are saying", "Thinking…", "Speaking…"), **End conversation**, **Stop speaking** while pi speaks, and **Use pi's draft** while a proposal is kept out of your own text.

- **Send mode** is this device's choice, **Draft** until you pick another. **Draft**: pi writes the draft and you send it, as above. **Auto send**: pi may also send the draft when it judges you agreed (or write it and send it at once when you ask for both); the plugin sends the session's draft as Send would, also with the Voice page full screen on a phone, pi says "Sent", and the page's state line shows what went. It never sends text you typed in place of a draft it could not write, and with an empty draft or a PI WEB without the composer's send it says why and sends nothing. The spoken phrases above work in both modes. A change applies from your next words. Auto send needs the model port on the machine; with an older version of this plugin there it is shown greyed out.
- **While pi speaks** is this device's choice too. **Pause listening** (the default): the microphone is closed while pi speaks, so nothing is sent to the transcription service and pi cannot hear itself; it listens again by itself when the speech ends or you press **Stop speaking**. **Keep listening**: the microphone stays open with the browser's echo cancellation and noise suppression on, and your first words stop pi's speech at once and are heard as your turn. It works best with headphones: from a loudspeaker, pi's own voice can reach the microphone and stop it.
- When the page goes to the background or the screen locks, the conversation pauses and the microphone closes; it listens again when the page is back on screen, and never resumes speaking by itself.

The **Preview** section lists the conversation like the chat, with only two names: what you said (**You**), pi's replies (**pi**), each draft pi wrote for you (**You · Draft**), each message sent as yours (**You · Sent**), and each of the model's tool calls that was not acted on (**pi · Not done**, with why: the request was not usable, asked twice, or this send mode does not offer it). It is kept only in this browser page, until the conversation ends: ending it, or switching to another session, drops it. Closing the Voice page does not end the conversation.

The model sees the session's last instruction, its final reply, what was said since that reply (at most ten turns), the current draft, and what came of its own tool calls in its last answer (the draft written or kept out, what was sent, a send refused, a call ignored); not the tool output or earlier turns. Its words are spoken as they come; it writes or sends only through its tools, and the plugin checks every call's arguments before acting on it. A turn you start while it is still answering replaces that answer.

Grant Voice a model in the machine's config, next to `settings` (a cheap model without reasoning is enough), then restart the session daemon:

```json
{
  "plugins": {
    "voice": {
      "models": ["provider/model-id"],
      "settings": { "conversation": { "model": "provider/model-id", "reasoning": "off", "endSilenceMs": 1200 } }
    }
  }
}
```

| Key | Meaning |
|---|---|
| `models` | The models Voice may call on this machine (PI WEB's model grant). Without it there is no conversation: the Voice page says "No model is granted to Voice. Add plugins.voice.models in config." |
| `settings.conversation.model` | Which granted model talks. Default: the first one in `models`. |
| `settings.conversation.reasoning` | `off` (default), `minimal` or `low`. Anything else is refused, and the plugin's card says so. |
| `settings.conversation.endSilenceMs` | How long you stay silent after a settled phrase before it counts as your turn: a whole number of milliseconds from 400 to 5000, default 1200. Anything else is refused on the card. |

When a step fails, the page's state line says which and why, in the problem style: the model's refusal (no login on this machine, an unknown model, busy) or its error in its own words, a transcript that cannot be read, the microphone or transcription service ("Could not hear you: …"), or speech. After a model or speech failure the conversation keeps listening and your next words clear the line; after a microphone or transcription failure the microphone stays closed until you end and start the conversation again (or the page comes back from the background). A transcription service that ends a long connection is reconnected by itself. A run that was stopped, interrupted or failed while the conversation waited is announced in one fixed line, without the model.

### Move a key out of public settings

Earlier PI WEB releases read the key from `settings.azureSpeech.key`. A key there still works, but every browser that opens PI WEB can read it. To move it:

1. Add `"serverSettings": { "azureSpeech": { "key": "…" } }` to the `voice` entry, by editing the config file or with a `serverSettingsUpdates` write.
2. Remove `key` from `settings.azureSpeech`.
3. Restart the session daemon, then reload the tab.

The old key has been readable by browsers; rotate it in Azure if that matters for your deployment.

## Health

The plugin's card in **Settings → PI WEB Plugins** says where the key comes from:

| Card | Meaning |
|---|---|
| Healthy | The key is in `serverSettings`. |
| Healthy, "not configured" | `settings.azureSpeech.region` is not set, so Azure Speech is not used on this machine. |
| Degraded, key readable by browsers | The key, or a copy of it, is in `settings.azureSpeech.key`. Move it as above. |
| Degraded, no key | A region is set but `serverSettings.azureSpeech.key` is not. |
| Degraded, older PI WEB | The host does not pass private settings to plugins. Upgrade PI WEB. |
| Degraded, live transcription | The `streaming` block names `browser`, or an `openai-realtime` / `deepgram` block misses its `url`, `model` (OpenAI) or `serverSettings.streaming.key`; the card names what is missing. |
| Degraded, conversation | `settings.conversation` is malformed, or it is set and no model is granted to Voice (`models`). |

When no token can be had, the composer says why and sends nothing.

## Privacy

Voice sends your audio only to the services you configure, and only while you dictate. Reading aloud sends the reply's text, not audio.

- **Microphone.** Pressing **Dictate** opens the microphone, after the browser's permission prompt; it is released when the dictation stops. A conversation keeps it open while it is on (see above) and releases it when it ends.
- **Live dictation** connects from the page straight to `settings.streaming.url`. For `openai-realtime` and `deepgram`, the server part asks that service for a short-lived token with `serverSettings.streaming.key` through the plugin's `speech.stream-token` operation.
- **Recorded clips** are uploaded from the page to `settings.endpoint`, with `Authorization: Bearer <token>` when an `azureSpeech` block is set.
- **Reading aloud** sends the words being read from the page to `https://<region>.tts.speech.microsoft.com` with the same token, and only while it reads. The page asks the server part for the last reply's words through the plugin's `reply.latest` operation. With the browser's own voice, the words stay on the device (some systems' voices are online services of their own).
- **Conversation mode** streams the microphone to the live transcription service the whole time the conversation is on (except while pi speaks in **Pause listening**, and while the page is in the background). The server part sends the session's last instruction, final reply, the conversation since that reply and the draft to the model granted to Voice, through PI WEB's own model logins on that machine; the page never sees a key. The conversation itself stays in the page.
- **Read replies aloud**, **Send mode** and **While pi speaks** are stored in this browser's local storage (`pi-web-voice.read-replies`, `pi-web-voice.send-mode`, `pi-web-voice.duplex`).
- **Tokens.** The server part runs in the PI WEB session daemon, keeps the key, and exchanges it for a ten-minute token at `https://<resource>.cognitiveservices.azure.com/sts/v1.0/issueToken`, or `https://<region>.api.cognitive.microsoft.com/sts/v1.0/issueToken` without a `resource`. The page asks for a token through the plugin's `speech.token` operation.
- **On disk.** The key sits in PI WEB's config file in plaintext; `serverSettings` keeps it from browsers, not from the machine.

The plugin is machine-specific: with several machines, each machine's own copy uses that machine's settings and key.

## Development

```sh
npm install
npm run check
```

`npm run check` type-checks, runs the tests, and builds two bundles with esbuild: `dist/browser/pi-web-plugin.js` for the page and `dist/server-plugin.js` for the daemon. `dist/` is committed so that `pi install git:` works without a build step, and the check fails when it is out of date.

To try a change in a running PI WEB, link the working copy as a local plugin, restart the session daemon and reload the tab:

```sh
mkdir -p ~/.pi-web/plugins
ln -s "$PWD" ~/.pi-web/plugins/voice
```

See [PI WEB's plugin documentation](https://github.com/Gang-of-Beads/pi-web/blob/main/docs/plugins.md) for the plugin contract.

## Contributing

Issues and pull requests are welcome. Please keep changes small and focused, run `npm run check` before opening a pull request, and describe what you changed and how you checked it in a running PI WEB.

## Releasing

Update `version` in `package.json` and `package-lock.json`, give `CHANGELOG.md` a section for it, commit, and push a matching `v<version>` tag. The release workflow checks the package, publishes it to npm, and creates the GitHub Release from that CHANGELOG section.

## License

[MIT](LICENSE)
