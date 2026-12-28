// `device.ts provision <name> <serial-port>` (s-dev-7, docs/device-design.md B8): writes the six
// NVS keys of the satellite (ssid, pass, gw_host, gw_port, token, cert) to the board. The values are
// read here, put in a mode-700 temp directory only as long as the image is built, and never printed.
import { X509Certificate } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { loadEnvFile, resolveKey } from "../config/env-store";

/** The NVS partition of apps/esp32/partitions.csv. */
export const NVS_OFFSET = "0x9000";
export const NVS_SIZE = "0x6000";
const DEFAULT_PORT = "8788";
// The same rule as `pair` (device-registry.ts), so every paired device can be provisioned.
const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

type Env = Record<string, string | undefined>;
/** Runs one command; a non-zero exit is reported by its code. The default is `Bun.spawnSync`. */
export type RunCommand = (command: string[]) => { exitCode: number };

export type ProvisionOptions = {
  home: string;
  name: string;
  serialPort: string;
  env: Env;
  /** Optional voice-notes pairing JSON file (`--recording <file>`, k-vnotes-2). */
  recordingFile?: string;
  /** Commands run through this; tests pass a fake `esptool` and a fake generator. */
  run?: RunCommand;
  /** Where the temp directory goes; defaults to the system one. */
  tempRoot?: string;
};

type RecordingPairing = { host: string; port: string; token: string; cert: string };
export type RecordingCsvValues = { host: string; port: string; token: string; certFile: string };

/** Reads and validates a voice-notes pairing file (docs/arch/recording.md, k-vnotes-2); errors never print a value. */
function readRecordingPairing(file: string, expectedBoard: string): RecordingPairing {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    throw new Error(`recording pairing file could not be read: ${file}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`recording pairing file is not valid JSON: ${file}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`recording pairing file must be a JSON object: ${file}`);
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.board !== "string" || obj.board !== expectedBoard) {
    throw new Error(`recording pairing file ${file} is not for board ${expectedBoard} (key: board)`);
  }
  const str = (key: "host" | "port" | "token" | "cert"): string => {
    const value = obj[key];
    if (typeof value !== "string" || value.length === 0) {
      throw new Error(`recording pairing file ${file} is missing non-empty string key: ${key}`);
    }
    return value;
  };
  return { host: str("host"), port: str("port"), token: str("token"), cert: str("cert") };
}

/** The provisioning values: a non-blank shell variable, else env.json (s-env-1). */
export function readOwnerEnv(home: string, env: Env): Env {
  const file = loadEnvFile(home);
  const keys = ["HOMEAGENT_WIFI_SSID", "HOMEAGENT_WIFI_PASS", "HOMEAGENT_DEVICE_HOST", "HOMEAGENT_DEVICE_PORT"];
  return { ...env, ...Object.fromEntries(keys.flatMap((key) => { const value = resolveKey(key, env, file); return value === undefined ? [] : [[key, value]]; })) };
}

/** The host rule of `cert` (d-boardhost-1): an IP address, else a host name; the same text is in apps/voice-notes/src/pairing.ts. */
const HOST_NAME = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
export const isHost = (value: string): boolean => isIP(value) !== 0 || HOST_NAME.test(value);

/** The host the board dials: the first DNS name of the certificate's subject alternative names, else its first IP address. */
export function certHost(certPem: string): string {
  const names = new X509Certificate(certPem).subjectAltName ?? "";
  const match = /DNS:([^,\s]+)/.exec(names) ?? /IP Address:([0-9a-fA-F.:]+)/.exec(names);
  if (match === null) throw new Error("device.crt has no DNS or IP SAN; make it again with `homeagent device cert <ip-or-name>`");
  return match[1]!;
}

/** One NVS CSV field; a value with a comma, a quote or a line break is quoted. */
const field = (value: string): string => (/[",\n\r]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value);

/** The CSV the NVS generator reads: namespace `ha`, five strings, the certificate blob, and optional recording link keys (k-vnotes-2). */
export function nvsCsv(
  values: Record<"ssid" | "pass" | "gw_host" | "gw_port" | "token", string>,
  certFile: string,
  recording?: RecordingCsvValues,
): string {
  const rows = [
    "key,type,encoding,value",
    "ha,namespace,,",
    ...Object.entries(values).map(([key, value]) => `${key},data,string,${field(value)}`),
    `cert,file,binary,${field(certFile)}`,
    ...(recording === undefined
      ? []
      : [
          `rec_host,data,string,${field(recording.host)}`,
          `rec_port,data,string,${field(recording.port)}`,
          `rec_token,data,string,${field(recording.token)}`,
          `rec_cert,file,binary,${field(recording.certFile)}`,
        ]),
  ];
  return `${rows.join("\n")}\n`;
}

/** The ESP-IDF python (it has esptool and the NVS generator): an override, the active IDF shell, or the default venv. */
export function idfPython(env: Env): string {
  const venv = env.IDF_PYTHON_ENV_PATH ?? join(homedir(), ".espressif/python_env/idf5.4_py3.9_env");
  const python = env.HOMEAGENT_IDF_PYTHON ?? join(venv, "bin/python");
  return existsSync(python) ? python : "python3";
}

const defaultRun: RunCommand = (command) => ({ exitCode: Bun.spawnSync(command, { stdout: "ignore", stderr: "ignore" }).exitCode });

/** Builds the NVS image and writes it to the board. Throws a message without any secret in it. */
export function provision(options: ProvisionOptions): void {
  const { home, name, serialPort } = options;
  const run = options.run ?? defaultRun;
  if (!NAME.test(name)) throw new Error("device name: 1-32 chars of a-z, 0-9, _ or -");
  const env = readOwnerEnv(home, options.env);

  const tokenFile = join(home, "devices", `${name}.token`);
  if (!existsSync(tokenFile)) throw new Error(`no token for ${name}; run \`device.ts pair ${name}\` first`);
  const certFile = join(home, "tls", "device.crt");
  if (!existsSync(certFile)) throw new Error("no device.crt; run `homeagent device cert <ip-or-name>` first");
  const ssid = env.HOMEAGENT_WIFI_SSID;
  const pass = env.HOMEAGENT_WIFI_PASS;
  if (!ssid || pass === undefined) throw new Error("set HOMEAGENT_WIFI_SSID and HOMEAGENT_WIFI_PASS in ~/.homeagent/env.json");

  const host = certHost(readFileSync(certFile, "utf8"));
  const bind = env.HOMEAGENT_DEVICE_HOST;
  if (isIP(host) !== 0) {
    if (bind === undefined || (bind !== host && bind !== "0.0.0.0")) {
      throw new Error(`HOMEAGENT_DEVICE_HOST must be ${host} (the IP in device.crt) or 0.0.0.0`);
    }
  } else if (bind !== "0.0.0.0") {
    throw new Error(`HOMEAGENT_DEVICE_HOST must be 0.0.0.0 when device.crt names ${host} (its address can change)`);
  }
  const recordingPairing = options.recordingFile === undefined ? undefined : readRecordingPairing(options.recordingFile, name);

  const dir = mkdtempSync(join(options.tempRoot ?? tmpdir(), "homeagent-nvs-"));
  try {
    chmodSync(dir, 0o700);
    const csv = join(dir, "nvs.csv");
    const image = join(dir, "nvs.bin");
    let recordingCsv: RecordingCsvValues | undefined;
    if (recordingPairing !== undefined) {
      const recCertFile = join(dir, "rec.crt");
      writeFileSync(recCertFile, recordingPairing.cert, { mode: 0o600 });
      recordingCsv = {
        host: recordingPairing.host,
        port: recordingPairing.port,
        token: recordingPairing.token,
        certFile: recCertFile,
      };
    }
    writeFileSync(
      csv,
      nvsCsv(
        { ssid, pass, gw_host: host, gw_port: env.HOMEAGENT_DEVICE_PORT ?? DEFAULT_PORT, token: readFileSync(tokenFile, "utf8").trim() },
        certFile,
        recordingCsv,
      ),
      { mode: 0o600 },
    );
    const python = idfPython(env);
    const idf = env.IDF_PATH ?? join(homedir(), "esp/v5.4.1/esp-idf");
    const generator = join(idf, "components/nvs_flash/nvs_partition_generator/nvs_partition_gen.py");
    if (run([python, generator, "generate", csv, image, NVS_SIZE]).exitCode !== 0) throw new Error("the NVS image could not be built (ESP-IDF python needs esp_idf_nvs_partition_gen; set HOMEAGENT_IDF_PYTHON)");
    if (run([python, "-m", "esptool", "--chip", "esp32s3", "-p", serialPort, "write_flash", NVS_OFFSET, image]).exitCode !== 0) {
      throw new Error("esptool could not write the NVS image (check the serial port and that the board is in download mode)");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
