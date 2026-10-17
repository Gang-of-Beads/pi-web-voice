# Changelog

## 0.1.0

- First release. The Voice plugin moves out of PI WEB's bundled plugins into this repository, unchanged in behaviour: the **Dictate** button in the composer, live dictation to Azure Speech, recorded clips, and the server part that keeps the Azure Speech key and hands the page a short-lived token. The plugin id stays `voice`, so existing `plugins.voice` `settings` and `serverSettings` keep applying.
- Install with `pi install npm:@gang-of-beads/pi-web-voice`; the Gang of Beads preset installs it too.
