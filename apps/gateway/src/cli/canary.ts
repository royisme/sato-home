// The `canary` entry (the root `canary` script): one run of the canary, one JSON line, exit 0 only when it passed.
// Its arguments come from `entry-args.ts`; the modules that read config, Telegram and the canary load after
// parsing, so `--help` loads none of them (docs/code/cli.md C6; r-hacli-2).

import { canaryArgs } from "./entry-args";

if (import.meta.main) {
  const asked = await canaryArgs(process.argv.slice(2), { out: (text) => console.log(text), err: (text) => console.error(text) });
  if (typeof asked === "number") process.exit(asked);
  const { resolveEnv } = await import("../config/env-store");
  const { createTelegram, parseAllowedChats } = await import("../channels/telegram/telegram");
  const { runCanary } = await import("../ops/canary");
  const env = resolveEnv();
  const telegram = asked.notify
    ? createTelegram({ token: env.TELEGRAM_BOT_TOKEN, allowedChats: parseAllowedChats(env.TELEGRAM_CHAT_ID) })
    : undefined;
  const result = await runCanary({ telegram });
  console.log(JSON.stringify(result));
  process.exit(result.ok ? 0 : 1);
}
