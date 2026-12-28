// The callback router (s-tg-12): every callback_data starts with a tag and a ":" (`ap:` approvals,
// `m:` models, later more). The text before the first ":" picks the handler; anything without a
// route goes to the fallback, which answers it as expired (the approval handler does today).

import type { TgCallback } from "./telegram-poll";

export type CallbackHandler = (cb: TgCallback) => Promise<void>;

export function routeCallback(routes: Record<string, CallbackHandler>, fallback: CallbackHandler): CallbackHandler {
  return (cb) => {
    const tag = cb.data.split(":")[0] ?? "";
    // `Object.hasOwn`: a tag like "constructor" is not a route.
    return (Object.hasOwn(routes, tag) ? routes[tag]! : fallback)(cb);
  };
}
