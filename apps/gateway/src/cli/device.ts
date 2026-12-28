// `homeagent device pair|revoke|list|cert|provision` (s-dev-1, s-dev-7): manages the devices the
// LAN listener (HOMEAGENT_DEVICE_HOST) lets in. Moved under the CLI from scripts/device.ts (s-cli-1)
// with no change in behaviour. `pair` writes the token to a mode-600 file and prints only its path;
// the token never reaches stdout. `tools` and `call` (k-devctl-1) reach the running gateway's
// device door on the loopback port, with the page's token and no Origin, through the same code a
// controller turn uses.
import { X509Certificate } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { SERVER_PORT, tokenInPage } from "../channels/page/gateway";
import { readDoorTokenFile } from "../ops/door-token";
import { isHost, provision } from "../ops/device-provision";
import { listDevices, pairDevice, revokeDevice } from "../ops/device-registry";

type Env = Record<string, string | undefined>;

/** The part of `fetch` the door commands need; the real fetch and a test fake both fit. */
export type DoorFetch = (input: string, init?: RequestInit) => Promise<Response>;

/** A JSON object, not an array or any other JSON value (the `input` of a door call). */
const jsonObjectOf = (text: string): object | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as object) : undefined;
};

/** Fetches the device door token from `<home>/run/door.token` or the running gateway's loopback page. */
export async function readDoorToken(fetchImpl: DoorFetch, home?: string): Promise<string | undefined> {
  if (home !== undefined) {
    const fromFile = readDoorTokenFile(home);
    if (fromFile !== undefined) return fromFile;
  }
  try {
    const page = await fetchImpl(`http://127.0.0.1:${SERVER_PORT}/`);
    const fromHtml = page.ok ? tokenInPage(await page.text()) : undefined;
    if (fromHtml !== undefined) return fromHtml;
  } catch {
    return home === undefined && fetchImpl === fetch ? readDoorTokenFile() : undefined;
  }
  return home === undefined && fetchImpl === fetch ? readDoorTokenFile() : undefined;
}

/** The `device tools` command (k-devctl-1); `fetch` is injected for tests. */
export async function deviceToolsCommand(fetchImpl: DoorFetch = fetch): Promise<number> {
  const token = await readDoorToken(fetchImpl);
  if (token === undefined) {
    console.error(`The gateway does not answer on 127.0.0.1:${SERVER_PORT}.`);
    return 1;
  }
  const answer = await fetchImpl(`http://127.0.0.1:${SERVER_PORT}/device/tools?token=${token}`);
  if (!answer.ok) {
    console.error(`${answer.status} ${await answer.text()}`);
    return 1;
  }
  const list = (await answer.json()) as { card: { name: string; state: string; notes: string[] }; tools: { name: string; description: string; parameters: object }[] };
  console.log(`${list.card.name}: ${list.card.state}`);
  for (const note of list.card.notes) console.log(note);
  for (const tool of list.tools) {
    console.log();
    console.log(tool.name);
    console.log(tool.description);
    console.log(`input: ${JSON.stringify(tool.parameters)}`);
  }
  return 0;
}

/** The `device call <name> [json]` command (k-devctl-1); `fetch` is injected for tests. */
export async function deviceCallCommand(name: string, json: string | undefined, fetchImpl: DoorFetch = fetch): Promise<number> {
  const input = jsonObjectOf(json ?? "{}");
  if (input === undefined) {
    console.error("error: [json] must be a JSON object");
    return 1;
  }
  const token = await readDoorToken(fetchImpl);
  if (token === undefined) {
    console.error(`The gateway does not answer on 127.0.0.1:${SERVER_PORT}.`);
    return 1;
  }
  const answer = await fetchImpl(`http://127.0.0.1:${SERVER_PORT}/device/call?token=${token}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, input }),
  });
  if (!answer.ok) {
    console.error(`${answer.status} ${await answer.text()}`);
    return 1;
  }
  const result = (await answer.json()) as { ok: boolean; text: string };
  console.log(result.text);
  return result.ok ? 0 : 1;
}

/** Pairs a named device, writing its mode-600 token file. */
export function pairDeviceCommand(name: string, home: string): number {
  try {
    console.log(`paired ${name}: token file ${pairDevice(home, name)} (copy it to the device, then keep it private)`);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

/** Revokes a named device. */
export function revokeDeviceCommand(name: string, home: string): number {
  try {
    if (!revokeDevice(home, name)) throw new Error(`no device ${name}`);
    console.log(`revoked ${name}`);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

/** Lists paired devices. */
export function listDevicesCommand(home: string): number {
  try {
    for (const device of listDevices(home)) console.log(`${device.name}  ${device.createdAt}`);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

/** Generates a self-signed TLS certificate for the device listener. */
export function certDeviceCommand(host: string, home: string): number {
  try {
    if (!isHost(host)) throw new Error(`${host} is not an IP address or a host name`);
    const dir = join(home, "tls");
    mkdirSync(dir, { recursive: true });
    const [cert, key] = [join(dir, "device.crt"), join(dir, "device.key")];
    const made = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
      "-keyout", key, "-out", cert, "-days", "3650", "-subj", "/CN=homeagent-device", "-addext", `subjectAltName=${isIP(host) === 0 ? "DNS" : "IP"}:${host}`]);
    if (made.exitCode !== 0) throw new Error(`openssl failed: ${made.stderr.toString().trim()}`);
    console.log(`cert ${cert}\nkey ${key}\nsha256 ${new X509Certificate(readFileSync(cert)).fingerprint256}`);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

/** Writes NVS provisioning data to a serial port for a device. */
export function provisionDeviceCommand(
  name: string,
  serialPort: string,
  options: { recording?: string },
  home: string,
  env: Env,
): number {
  try {
    if (options.recording === "") throw new Error("error: --recording requires a non-empty file path");
    provision({
      home,
      name,
      serialPort,
      env,
      ...(options.recording === undefined ? {} : { recordingFile: options.recording }),
    });
    console.log(`provisioned ${name} on ${serialPort} (the NVS image was written; nothing secret printed)`);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
