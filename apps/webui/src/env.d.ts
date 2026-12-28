// The page token the gateway writes into the served index.html (`index.html`'s `__TOKEN__` slot,
// replaced in `apps/gateway/src/channels/page/gateway.ts`); `api.ts` reads it.
interface Window {
  __HA_TOKEN__?: string;
}
