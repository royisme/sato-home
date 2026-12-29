// The device listener's settings (s-dev-1). They come from the resolved environment (`resolveEnv`:
// the shell over `~/.homeagent/env.json`), not from the persisted config: the chat controller can
// write that file, and a LAN listener must be the owner's own act. Off unless HOMEAGENT_DEVICE_HOST
// is set.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DeviceOptions } from "../channels/page/device-server";
import { createWakeVerifier, WAKE_VERIFY_MODEL_SUBDIR } from "../channels/device/wake-verify";
import { deviceForToken } from "./device-registry";

type Env = Record<string, string | undefined>;

export type DeviceListener = { host: string; port: number; tls?: { cert: string; key: string } };
export type DeviceConfig = { enabled: false } | { enabled: true; error: string } | ({ enabled: true; error?: undefined } & DeviceListener);

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);
export const TLS_REQUIRED_LINE = "device listener not started: a non-loopback host needs HOMEAGENT_DEVICE_TLS_CERT and HOMEAGENT_DEVICE_TLS_KEY";

export function deviceConfig(env: Env, read: (path: string) => string = (path) => readFileSync(path, "utf8")): DeviceConfig {
  const host = env.HOMEAGENT_DEVICE_HOST;
  if (host === undefined || host === "") return { enabled: false };
  const port = Number(env.HOMEAGENT_DEVICE_PORT ?? 8788);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { enabled: true, error: "device listener not started: bad HOMEAGENT_DEVICE_PORT" };
  const cert = env.HOMEAGENT_DEVICE_TLS_CERT;
  const key = env.HOMEAGENT_DEVICE_TLS_KEY;
  if (cert === undefined || cert === "" || key === undefined || key === "") {
    return LOOPBACK.has(host) ? { enabled: true, host, port } : { enabled: true, error: TLS_REQUIRED_LINE };
  }
  try {
    return { enabled: true, host, port, tls: { cert: read(cert), key: read(key) } };
  } catch {
    return { enabled: true, error: "device listener not started: the TLS files cannot be read" };
  }
}

/**
 * The options the voice loop takes: the listener's settings and the device a token belongs to. A
 * setting that cannot start the listener logs one fixed line and starts none.
 */
export function deviceOptions(env: Env, home: string): { device?: DeviceOptions } {
  const config = deviceConfig(env);
  if (!config.enabled) return {};
  if (config.error !== undefined) {
    console.log(config.error);
    return {};
  }
  return {
    device: {
      ...config,
      authenticate: (token) => deviceForToken(home, token),
      livekitUrl: env.LIVEKIT_URL,
      livekitApiKey: env.LIVEKIT_API_KEY,
      livekitApiSecret: env.LIVEKIT_API_SECRET,
      verifyWake: createWakeVerifier({ modelDir: join(home, WAKE_VERIFY_MODEL_SUBDIR) }),
    },
  };
}
