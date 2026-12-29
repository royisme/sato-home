# Configuration

Generated from `apps/gateway/src/config/schema.ts` and `config/meta.ts`; do not edit by hand.
Regenerate with `bun scripts/gen-config-doc.ts`.

These are persisted settings in `~/.homeagent/config.json` (`HOMEAGENT_HOME` overrides the directory).
Keys are not persisted here; the generator reads only the schema and metadata, never the config file or credentials.

Defaults include inherited object defaults; `~` denotes the current user's home directory.
`[]` marks an array item; its child defaults apply to a new item, and — means no default.
Allowed values show schema constraints; custom refinements are stated in the descriptions.
Runtime model allowlists may further restrict a switch.
Telegram Yes means the controller can persist the field through `home_write`; `/model` offers only its model picker subset.
A persisted edit takes effect on restart unless the caller also applies it at runtime.

## controller

| Path | Type | Default | Allowed values | Risk | Description | Telegram can change |
| --- | --- | --- | --- | --- | --- | --- |
| <code>controller</code> | <code>object</code> | <code>{"llm":{"provider":"google","model":"gemini-3.5-flash-lite","thinking":"minimal"},"allowlist":["gemini-3.5-flash-lite","gemini-3.5-flash"],"mouth":{"provider":"google","model":"gemini-3.5-flash-lite","thinking":"low","enabled":false},"judge":{"model":"off"}}</code> | See child fields | normal | The controller's conversation model settings. | Yes |
| <code>controller.allowlist</code> | <code>string[]</code> | <code>["gemini-3.5-flash-lite","gemini-3.5-flash"]</code> | Each item: minLength: 1 | normal | Controller model ids admitted by the owner's model picker. | Yes |
| <code>controller.judge</code> | <code>object</code> | <code>{"model":"off"}</code> | See child fields | normal | The model that decides, for each owner message on voice, whether the agent's brain is woken (Google's Decisions API for google/* ids). | Yes |
| <code>controller.judge.model</code> | <code>string</code> | <code>"off"</code> | minLength: 1 | normal | The judge's model id: an id starting with "google/" is asked at Google's Decisions API with GEMINI_API_KEY; "off" means no judge call, so the brain wakes only by the conversation's states or the mouth's hand-off (k-jevoff-1, k-geminidecision-1). | Yes |
| <code>controller.llm</code> | <code>object</code> | <code>{"provider":"google","model":"gemini-3.5-flash-lite","thinking":"minimal"}</code> | See child fields | normal | The conversation model run by Pi Durable. | Yes |
| <code>controller.llm.model</code> | <code>string</code> | <code>"gemini-3.5-flash-lite"</code> | minLength: 1 | normal | The model identifier sent to the provider. | Yes |
| <code>controller.llm.provider</code> | <code>string</code> | <code>"google"</code> | minLength: 1 | normal | The provider that serves this model. | Yes |
| <code>controller.llm.thinking</code> | <code>string</code> | <code>"minimal"</code> | minLength: 1 | normal | The thinking level requested from the controller model. | Yes |
| <code>controller.mouth</code> | <code>object</code> | <code>{"provider":"google","model":"gemini-3.5-flash-lite","thinking":"low","enabled":false}</code> | See child fields | normal | The agent's small voice model. It must be in the controller catalog. | Yes |
| <code>controller.mouth.enabled</code> | <code>boolean</code> | <code>true</code> | Any boolean | normal | On: the small voice model answers every owner message on voice (device, page) first, and the brain may follow. Off: the brain alone answers voice, as on Telegram. | Yes |
| <code>controller.mouth.model</code> | <code>string</code> | <code>"gemini-3.5-flash-lite"</code> | minLength: 1 | normal | The model identifier sent to the provider. | Yes |
| <code>controller.mouth.provider</code> | <code>string</code> | <code>"google"</code> | minLength: 1 | normal | The provider that serves this model. | Yes |
| <code>controller.mouth.thinking</code> | <code>string</code> | <code>"low"</code> | minLength: 1 | normal | The thinking level requested from the mouth's model. | Yes |
| <code>controller.strong</code> | <code>object</code> | — | See child fields | normal | The model the agent's own turns run on (routine, self-wake, dream, a task's end while the owner is away); it must be in the controller catalog. Without it they run on the owner's current controller model. | Yes |
| <code>controller.strong.model</code> | <code>string</code> | — | minLength: 1 | normal | The model identifier sent to the provider. | Yes |
| <code>controller.strong.provider</code> | <code>string</code> | — | minLength: 1 | normal | The provider that serves this model. | Yes |
| <code>controller.strong.thinking</code> | <code>string</code> | — | minLength: 1 | normal | The thinking level requested from the strong model. | Yes |
| <code>ptc</code> | <code>object</code> | <code>{}</code> | See child fields | security | Tool batches in controller turns (run_tool_batch, k-ptc-1); off by default, owner-only. | No |
| <code>ptc.enabled</code> | <code>boolean</code> | <code>false</code> | Any boolean | security | Whether run_tool_batch runs its steps during controller turns (k-ptc-1); off, it refuses every batch. | No |

## general

| Path | Type | Default | Allowed values | Risk | Description | Telegram can change |
| --- | --- | --- | --- | --- | --- | --- |
| <code>browser</code> | <code>object</code> | <code>{}</code> | See child fields | security | The isolated-profile browser preview (k-browser-1); off by default, owner-only. | No |
| <code>browser.allowedOrigins</code> | <code>string[]</code> | <code>[]</code> | Each item: minLength: 1 | security | The http or https origins the preview may open besides local development previews. | No |
| <code>browser.enabled</code> | <code>boolean</code> | <code>false</code> | Any boolean | security | Whether the isolated-profile browser preview session starts at gateway start (k-browser-1); off by default. | No |
| <code>browser.helperCommand</code> | <code>string[]</code> | <code>[]</code> | Each item: minLength: 1 | security | The argv of the browser helper subprocess; empty keeps the browser off even when enabled. | No |
| <code>browser.profileName</code> | <code>string</code> | <code>"preview"</code> | Any string | security | The isolated profile folder name under <workspace>/browser-profiles. | No |
| <code>desktop</code> | <code>object</code> | <code>{}</code> | See child fields | security | The controlled desktop helper (k-desktop-1); off by default, owner-only. | No |
| <code>desktop.allowedApps</code> | <code>string[]</code> | <code>[]</code> | Each item: minLength: 1 | security | The app names the desktop helper may act on; forbidden targets (password managers, keychain, system settings) stay refused in desktop/policy.ts. | No |
| <code>desktop.enabled</code> | <code>boolean</code> | <code>false</code> | Any boolean | security | Whether the controlled desktop helper starts at gateway start (k-desktop-1); off by default. | No |
| <code>desktop.helperCommand</code> | <code>string[]</code> | <code>[]</code> | Each item: minLength: 1 | security | The argv of the desktop helper subprocess; empty keeps the desktop off even when enabled. | No |
| <code>desktop.osPermissionsGranted</code> | <code>boolean</code> | <code>false</code> | Any boolean | security | Whether the owner granted macOS Accessibility and Screen Recording to the helper by hand. | No |
| <code>desktop.ownerPauseMs</code> | <code>integer</code> | <code>30000</code> | Any integer | security | How long, in ms, the desktop lease stays paused after the owner's own input. | No |
| <code>discord</code> | <code>object</code> | <code>{}</code> | See child fields | security | The Discord channel (k-discord-1); off by default, owner-only. | No |
| <code>discord.allowDMs</code> | <code>boolean</code> | <code>false</code> | Any boolean | security | Whether allowed users may reach the agent by direct message. | No |
| <code>discord.allowedChannels</code> | <code>string[]</code> | <code>[]</code> | Each item: minLength: 1 | security | The channel ids of an allowed guild; empty means every channel of an allowed guild. | No |
| <code>discord.allowedGuilds</code> | <code>string[]</code> | <code>[]</code> | Each item: minLength: 1 | security | The Discord guild ids where allowed users may reach the agent. | No |
| <code>discord.allowedUsers</code> | <code>string[]</code> | <code>[]</code> | Each item: minLength: 1 | security | The Discord user ids that may reach the agent; empty means nobody. | No |
| <code>discord.enabled</code> | <code>boolean</code> | <code>false</code> | Any boolean | security | Whether the Discord channel connects at gateway start (k-discord-1); off by default, and it needs DISCORD_BOT_TOKEN. | No |
| <code>discord.gatewayUrl</code> | <code>string</code> | <code>"wss://gateway.discord.gg"</code> | minLength: 1 | security | The Discord Gateway WebSocket URL. | No |
| <code>discord.restBaseUrl</code> | <code>string</code> | <code>"https://discord.com/api/v10"</code> | minLength: 1 | security | The Discord REST base URL. | No |
| <code>keys</code> | <code>object</code> | <code>{"page":false,"telegram":false}</code> | See child fields | security | Where a language-model provider key may be typed besides the owner's command line; both off by default. | No |
| <code>keys.page</code> | <code>boolean</code> | <code>false</code> | Any boolean | security | Whether the page's provider form may take a key in a write-only field; off, a body with a key is refused. | No |
| <code>keys.telegram</code> | <code>boolean</code> | <code>false</code> | Any boolean | security | Whether Telegram's key card may take a key by reply; the message then passes Telegram's servers. | No |
| <code>language</code> | <code>string</code> | <code>"en"</code> | <code>"zh"</code>, <code>"en"</code> | normal | The language of Telegram's fixed messages. | Yes |
| <code>memory</code> | <code>object</code> | <code>{"notesToExecutor":false}</code> | See child fields | security | The owner's saved notes and what may travel with a task. | Yes |
| <code>memory.notesToExecutor</code> | <code>boolean</code> | <code>false</code> | Any boolean | security | Whether the owner's notes about a project may travel with a task's brief (they leave the Mac for the executor's model vendor). | Yes |
| <code>relay</code> | <code>object</code> | <code>{}</code> | See child fields | security | The end-to-end encrypted relay (k-relay-1); off by default, owner-only. | No |
| <code>relay.enabled</code> | <code>boolean</code> | <code>false</code> | Any boolean | security | Whether the end-to-end encrypted relay starts at gateway start (k-relay-1); off by default. | No |
| <code>relay.host</code> | <code>string</code> | <code>"127.0.0.1"</code> | minLength: 1 | security | The bind host for mode server. | No |
| <code>relay.mode</code> | <code>string</code> | <code>"off"</code> | <code>"off"</code>, <code>"client"</code>, <code>"server"</code> | security | off starts nothing; client joins a relay at url as the host peer; server runs a blind relay on host and port. | No |
| <code>relay.port</code> | <code>integer</code> | <code>0</code> | Any integer | security | The bind port for mode server; 0 picks a free port. | No |
| <code>relay.roomId</code> | <code>string</code> | <code>""</code> | Any string | security | The relay room identifier; the pairing token is read from HOMEAGENT_RELAY_TOKEN only. | No |
| <code>relay.url</code> | <code>string</code> | <code>""</code> | Any string | security | The relay's WebSocket URL for mode client. | No |
| <code>taps</code> | <code>object</code> | <code>{"inboxEnabled":true,"gitEnabled":true,"calendarMinutesAhead":0}</code> | See child fields | normal | Local proactive event taps feeding plain facts into self through the input door. | Yes |
| <code>taps.calendarMinutesAhead</code> | <code>integer</code> | <code>0</code> | Any integer | normal | Lookahead window in minutes for upcoming macOS calendar events posted once to self; 0 keeps the calendar tap off. | Yes |
| <code>taps.gitEnabled</code> | <code>boolean</code> | <code>true</code> | Any boolean | normal | Whether the host checks git repositories directly under <workspace>/workspace for HEAD or conflict state transitions. | Yes |
| <code>taps.inboxEnabled</code> | <code>boolean</code> | <code>true</code> | Any boolean | normal | Whether the host watches <workspace>/inbox for new or updated files and posts plain file facts to self. | Yes |
| <code>voiceNoteReply</code> | <code>string</code> | <code>"text_and_voice"</code> | <code>"text_and_voice"</code>, <code>"voice"</code>, <code>"text"</code> | normal | How Telegram answers the owner's voice note; set from Telegram's /voicereply menu. | Yes |
| <code>wake</code> | <code>object</code> | <code>{"everyMinutes":60}</code> | See child fields | normal | The owner's period: how long after the newest turn of self the host's timer wakes it when the agent set no time; 0 turns the timer off. | No |
| <code>wake.everyMinutes</code> | <code>integer</code> | <code>60</code> | Any integer | normal | How often, in minutes, the host's timer may wake the controller by itself; 0 turns the self-wake off. | No |
| <code>web</code> | <code>object</code> | <code>{"bind":"loopback","allowedHosts":[],"publicUrl":""}</code> | See child fields | security | Controlled web listener binding, allowed remote hosts and mobile deep-link base URL; owner-only. | No |
| <code>web.allowedHosts</code> | <code>string[]</code> | <code>[]</code> | Each item: minLength: 1 | security | Non-loopback host names or IP literals accepted on Host and Origin headers when remote web access is enabled (for example Tailscale IP or MagicDNS host). | No |
| <code>web.bind</code> | <code>string</code> | <code>"loopback"</code> | <code>"loopback"</code>, <code>"tailscale"</code>, <code>"lan"</code> | security | Where the web gateway listens: loopback binds 127.0.0.1 only; tailscale binds 127.0.0.1 plus the Mac's Tailscale IPv4 address (100.64.0.0/10); lan binds 0.0.0.0. Non-loopback binds require HOMEAGENT_WEB_PASSWORD at startup (staying on 127.0.0.1 if unset or if no Tailscale address is found) and check Host/Origin against allowedHosts. | No |
| <code>web.publicUrl</code> | <code>string</code> | <code>""</code> | Any string | security | Optional external base URL (such as https://mac.tailnet.ts.net:8787) used to mint single-use mobile links on Telegram; empty disables remote links. | No |
| <code>webSearch</code> | <code>object</code> | <code>{}</code> | See child fields | normal | The web_search engine and grounding model (k-models-control-1). | Yes |
| <code>webSearch.defaultBlockedDomains</code> | <code>string[]</code> | <code>[]</code> | Each item: minLength: 1 | normal | Domains excluded from web_search results by default unless explicitly allowed. | Yes |
| <code>webSearch.engine</code> | <code>string</code> | <code>"auto"</code> | <code>"auto"</code>, <code>"tavily"</code>, <code>"brave"</code>, <code>"exa"</code>, <code>"gemini"</code> | normal | The engine web_search uses: auto, tavily, brave, exa or gemini (Google Search grounding); auto lets the host choose from the keys it has. | Yes |
| <code>webSearch.model</code> | <code>string</code> | <code>""</code> | Any string | normal | Optional Gemini model id for Google Search grounding; empty uses the default controller choice. | Yes |

## roles

| Path | Type | Default | Allowed values | Risk | Description | Telegram can change |
| --- | --- | --- | --- | --- | --- | --- |
| <code>roles</code> | <code>object</code> | <code>{"vision":{"model":"google/gemini-3.5-flash-lite","allowlist":["google/gemini-3.5-flash-lite"]}}</code> | See child fields | normal | The controller's helper role models. | Yes |
| <code>roles.vision</code> | <code>object</code> | <code>{"model":"google/gemini-3.5-flash-lite","allowlist":["google/gemini-3.5-flash-lite"]}</code> | See child fields | normal | The multimodal reader role and its permitted models. | Yes |
| <code>roles.vision.allowlist</code> | <code>string[]</code> | <code>["google/gemini-3.5-flash-lite"]</code> | Each item: minLength: 1 | security | The permitted helper model identifiers. | Yes |
| <code>roles.vision.model</code> | <code>string</code> | <code>"google/gemini-3.5-flash-lite"</code> | minLength: 1 | normal | The active helper model identifier. | Yes |

## task

| Path | Type | Default | Allowed values | Risk | Description | Telegram can change |
| --- | --- | --- | --- | --- | --- | --- |
| <code>executor</code> | <code>object</code> | <code>{"sandbox":"off","allowedDomains":["registry.npmjs.org","github.com"],"hardStops":[]}</code> | See child fields | security | The task executor's sandbox settings. | No |
| <code>executor.allowedDomains</code> | <code>string[]</code> | <code>["registry.npmjs.org","github.com"]</code> | Each item: minLength: 1 | security | The network hosts a task may reach when executor.sandbox is srt, as host or host:port. | No |
| <code>executor.hardStops</code> | <code>object[]</code> | <code>[]</code> | Each item: See child fields | security | Bash rules the owner added after reviewing verdicts; they apply to every task, sandboxed or not. | No |
| <code>executor.hardStops[].decision</code> | <code>string</code> | <code>"ask"</code> | <code>"ask"</code>, <code>"deny"</code> | security | ask parks a card for the owner; deny refuses the command and explains it to the task. | No |
| <code>executor.hardStops[].pattern</code> | <code>string</code> | — | minLength: 1 | security | A regular expression matched against the raw Bash command. | No |
| <code>executor.sandbox</code> | <code>string</code> | <code>"off"</code> | <code>"srt"</code>, <code>"off"</code> | security | The task sandbox: off (the default) runs commands on the host in the task's directory, so real work such as a download, mo or brew needs no card, and only the hard stops (sudo, git push, keys, paths outside the agent home) ask or refuse; the owner accepted that trade-off. srt is the optional strict mode that runs each task inside Anthropic Sandbox Runtime. | No |
| <code>reviewer</code> | <code>object</code> | <code>{"models":[],"maxPerTask":10}</code> | See child fields | security | The reviewer that may allow a gray-zone action before the owner is asked. | No |
| <code>reviewer.maxPerTask</code> | <code>integer</code> | <code>10</code> | Any integer | security | How many reviews one task may use; after that every gray-zone action asks the owner. | No |
| <code>reviewer.models</code> | <code>string[]</code> | <code>[]</code> | Each item: minLength: 1; custom validation (see description) | security | The reviewer's model identifiers in order; this build has no reviewer route, so the list stays empty and every gray-zone action asks the owner. | No |
| <code>task</code> | <code>object</code> | <code>{"defaultModel":"google/gemini-3.5-flash-lite","allowlist":["google/gemini-3.5-flash-lite"]}</code> | See child fields | normal | The background task model settings. | Yes |
| <code>task.agyModel</code> | <code>string</code> | <code>"gemini-4-hydrogen-high"</code> | minLength: 1 | normal | The model agy runs for homeAgent (a guest's turn, the ACP probe): a full id from agy's own list, set on every session before its first prompt, so agy's own default never runs. | Yes |
| <code>task.allowlist</code> | <code>string[]</code> | <code>["google/gemini-3.5-flash-lite"]</code> | Each item: minLength: 1 | normal | The model identifiers permitted for background tasks. | Yes |
| <code>task.canaryModel</code> | <code>string</code> | — | minLength: 1 | normal | The model the daily canary and the verify smoke run's canary task run on; unset, the canary runs on task.defaultModel. | Yes |
| <code>task.defaultModel</code> | <code>string</code> | <code>"google/gemini-3.5-flash-lite"</code> | minLength: 1 | normal | The default model identifier for later background tasks. | Yes |

## voice

| Path | Type | Default | Allowed values | Risk | Description | Telegram can change |
| --- | --- | --- | --- | --- | --- | --- |
| <code>voice</code> | <code>object</code> | <code>{"stt":{"provider":"elevenlabs","model":"scribe_v3_live"},"tts":{"provider":"fish","model":"s2.1-pro-free"},"sttBatchModel":"gemini-3.8-flash","waitLineMs":1500}</code> | See child fields | normal | The audio channel's speech models. | Yes |
| <code>voice.stt</code> | <code>object</code> | <code>{"provider":"elevenlabs","model":"scribe_v3_live"}</code> | See child fields | normal | The speech-to-text model for the audio channel; for a local service the model is the provider's name, and the loaded model is in the service's own /v1/models. | Yes |
| <code>voice.stt.model</code> | <code>string</code> | <code>"scribe_v3_live"</code> | minLength: 1 | normal | The model identifier sent to the provider. | Yes |
| <code>voice.stt.provider</code> | <code>string</code> | <code>"elevenlabs"</code> | minLength: 1 | normal | The provider that serves this model. | Yes |
| <code>voice.sttBatchModel</code> | <code>string</code> | <code>"gemini-3.8-flash"</code> | Any string | normal | The Gemini model that transcribes a whole recording, and a live turn when the picked provider fails. | Yes |
| <code>voice.tts</code> | <code>object</code> | <code>{"provider":"fish","model":"s2.1-pro-free"}</code> | See child fields | normal | The text-to-speech model for the audio channel; for a local service the model is the provider's name, and the loaded model is in the service's own /v1/models. | Yes |
| <code>voice.tts.model</code> | <code>string</code> | <code>"s2.1-pro-free"</code> | minLength: 1 | normal | The model identifier sent to the provider. | Yes |
| <code>voice.tts.provider</code> | <code>string</code> | <code>"fish"</code> | minLength: 1 | normal | The provider that serves this model. | Yes |
| <code>voice.waitLineMs</code> | <code>integer</code> | <code>1500</code> | Any integer | normal | How long after a spoken reply is submitted without its first text one of the agent's own wait lines may be spoken ahead of it (k-filler-1); 0 turns the wait line off. | Yes |
