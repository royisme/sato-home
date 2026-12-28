// `device.ts provision` (s-dev-7, d-boardhost-1): the CSV holds the six keys, gw_host is the certificate's first DNS name, else its first IP,
// a certificate that names a host needs the bind address 0.0.0.0, an IP-only one also accepts that IP, and the temp directory is gone after.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { idfPython, provision, type RunCommand } from "../src/ops/device-provision";
import { pairDevice } from "../src/ops/device-registry";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const IP = "192.168.7.20";
const env = { HOMEAGENT_WIFI_SSID: "home net", HOMEAGENT_WIFI_PASS: 'p,"w', HOMEAGENT_DEVICE_HOST: "0.0.0.0", HOMEAGENT_DEVICE_PORT: "9001" };

const setup = (san = `IP:${IP}`): string => {
  const home = mkdtempSync(join(tmpdir(), "prov-"));
  homes.push(home);
  mkdirSync(join(home, "tls"), { recursive: true });
  const made = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
    "-keyout", join(home, "tls/device.key"), "-out", join(home, "tls/device.crt"), "-days", "2", "-subj", "/CN=t", "-addext", `subjectAltName=${san}`]);
  expect(made.exitCode).toBe(0);
  pairDevice(home, "desk_1");
  return home;
};

/** A fake generator and a fake esptool: they record what they saw, and the CSV is read while it exists. */
const fakes = () => {
  const seen: { commands: string[][]; csv?: string; dir?: string; mode?: number } = { commands: [] };
  const run: RunCommand = (command) => {
    seen.commands.push(command);
    if (command.includes("generate")) {
      const csv = command[command.indexOf("generate") + 1]!;
      seen.csv = readFileSync(csv, "utf8");
      seen.dir = join(csv, "..");
      seen.mode = statSync(seen.dir).mode & 0o777;
    }
    return { exitCode: 0 };
  };
  return { seen, run };
};

test("the CSV holds the six keys, gw_host is the certificate IP, and the temp directory is removed", () => {
  const home = setup();
  const { seen, run } = fakes();
  provision({ home, name: "desk_1", serialPort: "/dev/cu.test", env, run });
  const token = readFileSync(join(home, "devices/desk_1.token"), "utf8").trim();
  const lines = seen.csv!.trim().split("\n");
  expect(lines).toContain("ha,namespace,,");
  expect(lines).toContain("ssid,data,string,home net");
  expect(lines).toContain('pass,data,string,"p,""w"');
  expect(lines).toContain(`gw_host,data,string,${IP}`);
  expect(lines).toContain("gw_port,data,string,9001");
  expect(lines).toContain(`token,data,string,${token}`);
  expect(lines).toContain(`cert,file,binary,${join(home, "tls/device.crt")}`);
  // Without --recording, no rec_* keys appear in the CSV (k-vnotes-2).
  expect(lines.some((line) => line.startsWith("rec_"))).toBe(false);
  expect(seen.mode).toBe(0o700);
  expect(seen.commands[0]![0]).toBe(idfPython({}));
  expect(seen.commands[1]).toEqual(expect.arrayContaining(["-p", "/dev/cu.test", "write_flash", "0x9000"]));
  expect(existsSync(seen.dir!)).toBe(false);
});

test("a bind address that is neither the certificate IP nor 0.0.0.0 fails, and nothing runs", () => {
  const home = setup();
  const { seen, run } = fakes();
  expect(() => provision({ home, name: "desk_1", serialPort: "p", env: { ...env, HOMEAGENT_DEVICE_HOST: "10.0.0.9" }, run })).toThrow(IP);
  expect(seen.commands).toEqual([]);
  provision({ home, name: "desk_1", serialPort: "p", env: { ...env, HOMEAGENT_DEVICE_HOST: IP }, run });
  expect(seen.commands.length).toBe(2);
});

test("a certificate with a DNS name and an IP gives the name as gw_host, and then only 0.0.0.0 may be the bind address", () => {
  const home = setup(`DNS:mac.local,IP:${IP}`);
  const { seen, run } = fakes();
  provision({ home, name: "desk_1", serialPort: "p", env, run });
  expect(seen.csv!.trim().split("\n")).toContain("gw_host,data,string,mac.local");
  const refused = fakes();
  expect(() => provision({ home, name: "desk_1", serialPort: "p", env: { ...env, HOMEAGENT_DEVICE_HOST: IP }, run: refused.run }))
    .toThrow("HOMEAGENT_DEVICE_HOST must be 0.0.0.0 when device.crt names mac.local (its address can change)");
  expect(refused.seen.commands).toEqual([]);
});

test("a failing esptool still removes the temp directory and the error holds no secret", () => {
  const home = setup();
  const { seen, run } = fakes();
  const failing: RunCommand = (command) => (command.includes("write_flash") ? { exitCode: 2 } : run(command));
  let message = "";
  try {
    provision({ home, name: "desk_1", serialPort: "p", env, run: failing });
  } catch (error) {
    message = String(error);
  }
  expect(message).toContain("esptool");
  expect(message).not.toContain(readFileSync(join(home, "devices/desk_1.token"), "utf8").trim());
  expect(existsSync(seen.dir!)).toBe(false);
});

test("missing pair, cert or Wi-Fi values are refused with the fix", () => {
  const home = mkdtempSync(join(tmpdir(), "prov-"));
  homes.push(home);
  expect(() => provision({ home, name: "desk_1", serialPort: "p", env, run: fakes().run })).toThrow("pair");
  const ready = setup();
  expect(() => provision({ home: ready, name: "desk_1", serialPort: "p", env: { HOMEAGENT_DEVICE_HOST: "0.0.0.0" }, run: fakes().run })).toThrow("HOMEAGENT_WIFI");
});

test("the interpreter is the override, then the IDF venv, then python3", () => {
  const dir = mkdtempSync(join(tmpdir(), "py-"));
  homes.push(dir);
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin/python"), "");
  expect(idfPython({ IDF_PYTHON_ENV_PATH: dir })).toBe(join(dir, "bin/python"));
  expect(idfPython({ IDF_PYTHON_ENV_PATH: dir, HOMEAGENT_IDF_PYTHON: join(dir, "none") })).toBe("python3");
});

test("with --recording, the CSV adds the four rec_* rows, writes rec_cert in the mode-700 temp dir, and errors print no token (k-vnotes-2)", () => {
  const home = setup();
  const recToken = "rec-" + "a".repeat(60);
  const recCertPem = "-----BEGIN CERTIFICATE-----\nFAKE-REC-CERT\n-----END CERTIFICATE-----\n";
  const pairingFile = join(home, "desk_1-recording.json");
  writeFileSync(
    pairingFile,
    JSON.stringify({ board: "desk_1", host: "192.168.7.21", port: "8789", token: recToken, cert: recCertPem }),
    { mode: 0o600 },
  );

  let recCertContents = "";
  let recCertPath = "";
  const seen: { commands: string[][]; csv?: string; dir?: string; mode?: number } = { commands: [] };
  const run: RunCommand = (command) => {
    seen.commands.push(command);
    if (command.includes("generate")) {
      const csv = command[command.indexOf("generate") + 1]!;
      seen.csv = readFileSync(csv, "utf8");
      seen.dir = join(csv, "..");
      seen.mode = statSync(seen.dir).mode & 0o777;
      const certLine = seen.csv.trim().split("\n").find((line) => line.startsWith("rec_cert,file,binary,"))!;
      recCertPath = certLine.slice("rec_cert,file,binary,".length);
      recCertContents = readFileSync(recCertPath, "utf8");
    }
    return { exitCode: 0 };
  };

  provision({ home, name: "desk_1", serialPort: "/dev/cu.test", env, recordingFile: pairingFile, run });
  const lines = seen.csv!.trim().split("\n");
  expect(lines).toContain("rec_host,data,string,192.168.7.21");
  expect(lines).toContain("rec_port,data,string,8789");
  expect(lines).toContain(`rec_token,data,string,${recToken}`);
  expect(lines).toContain(`rec_cert,file,binary,${recCertPath}`);
  expect(recCertPath.startsWith(seen.dir!)).toBe(true);
  expect(recCertContents).toBe(recCertPem);
  expect(seen.mode).toBe(0o700);
  expect(existsSync(seen.dir!)).toBe(false);

  // Missing key, bad JSON, and wrong board stop provisioning with the file/key named and never print the token.
  const missingPort = join(home, "missing-port.json");
  writeFileSync(missingPort, JSON.stringify({ board: "desk_1", host: "192.168.7.21", token: recToken, cert: recCertPem }));
  let msg = "";
  try {
    provision({ home, name: "desk_1", serialPort: "/dev/cu.test", env, recordingFile: missingPort, run: fakes().run });
  } catch (error) {
    msg = String(error);
  }
  expect(msg).toContain("port");
  expect(msg).not.toContain(recToken);

  const wrongBoard = join(home, "wrong-board.json");
  writeFileSync(wrongBoard, JSON.stringify({ board: "other", host: "192.168.7.21", port: "8789", token: recToken, cert: recCertPem }));
  msg = "";
  try {
    provision({ home, name: "desk_1", serialPort: "/dev/cu.test", env, recordingFile: wrongBoard, run: fakes().run });
  } catch (error) {
    msg = String(error);
  }
  expect(msg).toContain(wrongBoard);
  expect(msg).not.toContain(recToken);

  const badJson = join(home, "bad.json");
  writeFileSync(badJson, "{not-json");
  expect(() =>
    provision({ home, name: "desk_1", serialPort: "/dev/cu.test", env, recordingFile: badJson, run: fakes().run }),
  ).toThrow(badJson);
});
