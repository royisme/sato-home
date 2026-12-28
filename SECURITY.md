# Security

sato-home is a personal agent that runs on one Mac and acts for its owner. This page states what it protects,
what it does not, and how to report a problem.

## Where your data lives

- The journal, the agent's working files, its notes and skills stay on your Mac, under `~/.homeagent`
  (`HOMEAGENT_HOME` overrides the directory). Nothing is sent to a sato-home server; there is none.
- Provider keys are stored in `~/.homeagent/env.json` by `scripts/homeagent config set <KEY> --stdin`. The file is
  written with mode `0600` (readable by your user only). `config list` and `config get` never print a secret value.
- The providers you configure (speech, models, Telegram) receive the inputs sent to them and may charge for requests.

## How tasks run

- By default (`executor.sandbox: "off"`) a background task runs its commands directly on your Mac, in the task's
  directory, as your user. Many commands run without a prompt; hard stops such as `sudo`, `git push`, reading keys
  and paths outside the agent home ask you or are refused.
- For a stricter mode, set `executor.sandbox` to `"srt"` before starting: each task then runs inside
  Anthropic Sandbox Runtime, and its network may reach only `executor.allowedDomains`.
  See [docs/config.md](docs/config.md#task).
- By default the web UI and the voice page listen on `127.0.0.1` only (`web.bind: "loopback"`). Binding to Tailscale
  or the LAN is opt-in, needs `HOMEAGENT_WEB_PASSWORD` at startup and checks the Host and Origin of each request; see
  [docs/config.md](docs/config.md). Do not expose the gateway port to a network you do not trust.

## Reporting a vulnerability

Please report a vulnerability privately through the repository's GitHub security advisory form
("Report a vulnerability" on the Security tab), not in a public issue. Include the version or commit, the steps to
reproduce it and what an attacker gains. We aim to acknowledge a report within seven days and to agree on a
disclosure date with you once a fix is ready.
