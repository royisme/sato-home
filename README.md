# sato-home

sato-home runs a personal agent on one Mac.
Talk to it in a browser, on Telegram, or by voice while Pi or Claude Code works in the background.

![Build log space with a bar chart in Artifacts and an approval request for cp latest.csv baseline.csv.](.github/sato-home.png)

*Sample data shown. The chart opens in Artifacts while a custom approval rule pauses `cp latest.csv baseline.csv` for confirmation.*

[简体中文](README.zh-CN.md)

## Before you start

- A Mac with [Bun](https://bun.sh/), Node.js (24 LTS recommended), and [pnpm](https://pnpm.io/).
- Store `GEMINI_API_KEY` and `FISH_AUDIO_API_KEY` with `scripts/homeagent config set <KEY> --stdin`. The gateway checks both at startup, even for text chat.
- For background tasks, put `pi` on your PATH and configure access to its task model. The Claude Code backend uses the Claude Agent SDK and needs its own authentication.

The gateway keeps the journal and working files on your Mac.
Configured providers receive model inputs and may charge for requests.

**Tasks run directly on your Mac by default.** Many commands run without a prompt.
For sandboxing, set [`executor.sandbox`](docs/config.md#task) to `"srt"` before starting.

## Quick start

Run these commands from the repository root.

```sh
bun install
bun run webui:build
bun run start
```

Open the [web page](http://127.0.0.1:8787/webui/). Next to **Spaces**, choose **Add a space** and name it **Build log**.
Ask for a chart.

> Draw a bar chart titled “Build time (s)” with Mon 42, Tue 28, Wed 19.

Click **Expand** below the chart to open it in **Artifacts**. Use the model picker beside the send button to change this space’s model.

## Using sato-home

For [voice](http://127.0.0.1:8787/voice/), enable sound and microphone access.
For Telegram, set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` before startup. Voice notes use FFmpeg.
Try `/tasks` to check progress or `/approvals` to see pending requests. Use the buttons to approve or deny a request.

## How it works

The [gateway](apps/gateway/src/) runs the conversation and dispatches longer jobs to an [executor](apps/gateway/src/executor/).
The [web UI](apps/webui/) shows each space’s messages, charts, and pending requests.
The agent keeps notes and reusable skills in its working directory. It can summarize older turns to make room for new ones.

## Documentation

- [Choose the conversation model](docs/config.md#controller) or [configure speech](docs/config.md#voice).
- [Set task models and command rules](docs/config.md#task).
- [Check which Telegram and voice controls are available](docs/features.md).
- [Read the starting persona](persona/).

## License

[MIT](LICENSE)
