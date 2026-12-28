// `scripts/homeagent` (docs/config-cli-design.md section 4, docs/code/cli.md C1-C9): the unified CLI
// over the existing modules — `config` over config.json and env.json, `key` over shared-keys.json,
// `doctor` over ops/doctor.ts, `service` over ops/launchd.ts, `device` over the device modules and `provider` over
// pi's models.json (k-provstore-1).
// The shim runs this file under `bun --no-env-file`; heavy modules load lazily inside their actions
// (C6) and terminal prompts use Inquirer on stderr (C7-C8).
import { Argument, Command, CommanderError } from "@commander-js/extra-typings";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { DoctorRunner } from "../ops/doctor";
import type { CliIo } from "./config-cli";
import type { EnvIo } from "./env-cli";
import { hideTyped } from "./usage-error";

type Env = Record<string, string | undefined>;

/** The repository root: this file sits at <root>/apps/gateway/src/cli/main.ts. */
export const repoRoot = () => resolve(import.meta.dir, "../../../..");

/** What a command runs against; tests inject fakes, the real entry uses the process. */
export type CliWorld = {
  env: Env;
  /** The repository root: doctor checks node_modules and apps/webui relative to it. */
  root: string;
  /** Runs one command for the doctor checks; the default execs argv[0]. */
  run?: DoctorRunner;
  /** pi's models.json for `provider` (k-provstore-1); the default is `~/.pi/agent/models.json`. */
  piModels?: string;
};

/** Dispatches one CLI invocation; returns the exit code. */
export async function runCli(
  argv: string[],
  io: CliIo,
  world: CliWorld = { env: process.env, root: repoRoot() },
): Promise<number> {
  let code = 0;

  const program = new Command("homeagent")
    .description("Operator CLI for the homeagent gateway, configuration, keys, services, and devices.")
    .exitOverride()
    .configureOutput({
      writeOut: (text) => io.out(text.replace(/\n$/, "")),
      outputError: (text, write) => write(hideTyped(text)),
      writeErr: (text) => io.err(text.replace(/\n$/, "")),
    })
    .showHelpAfterError()
    .allowExcessArguments(false);

  const config = program
    .command("config")
    .description("Read and update config.json and env.json settings.")
    .showHelpAfterError()
    .allowExcessArguments(false);

  config
    .command("list [group]")
    .description("List settings (all groups, or one of general, voice, controller, task, roles, env).")
    .showHelpAfterError()
    .allowExcessArguments(false)
    .action(async (group) => {
      const { listConfig } = await import("./config-cli");
      code = listConfig(group, io, world.env);
    });

  config
    .command("get <path>")
    .description("Print one config field as JSON, or one env key's state.")
    .showHelpAfterError()
    .allowExcessArguments(false)
    .action(async (path) => {
      const { getConfig } = await import("./config-cli");
      code = getConfig(path, io, world.env);
    });

  config
    .command("set <path> [value]")
    .description("Set a config field or env key (secrets prompt without echo or read --stdin).")
    .option("--yes", "Skip the confirmation prompt on risky or replacing writes.")
    .option("--stdin", "Read an env key value from stdin.")
    .showHelpAfterError()
    .allowExcessArguments(false)
    .action(async (path, value, opts) => {
      const { setConfig } = await import("./config-cli");
      code = await setConfig(path, value, opts, io as EnvIo, world.env);
    });

  config
    .command("unset <path>")
    .description("Remove an override from config.json or a key from env.json.")
    .option("--yes", "Skip the confirmation prompt when removing a required env key.")
    .showHelpAfterError()
    .allowExcessArguments(false)
    .action(async (path, opts) => {
      const { unsetConfigKey } = await import("./config-cli");
      code = await unsetConfigKey(path, opts, io, world.env);
    });

  config
    .command("hardstop <pattern...>")
    .description("Add a standing hard-stop regex rule for the executor.")
    .option("--deny", "Refuse matching commands outright instead of asking.")
    .showHelpAfterError()
    .allowExcessArguments(false)
    .action(async (pattern, opts) => {
      const { hardstopConfig } = await import("./config-cli");
      code = hardstopConfig(pattern.join(" ").trim(), opts, io, world.env);
    });

  config
    .command("domains <host>")
    .description("Add a host[:port] to the sandboxed task network allowlist.")
    .showHelpAfterError()
    .allowExcessArguments(false)
    .action(async (host) => {
      const { domainsConfig } = await import("./config-cli");
      code = domainsConfig(host, io, world.env);
    });

  const key = program
    .command("key")
    .description("Manage shared keys in ~/.homeagent/shared-keys.json.")
    .showHelpAfterError()
    .allowExcessArguments(false);

  key
    .command("list")
    .description("List shared key names.")
    .showHelpAfterError()
    .allowExcessArguments(false)
    .action(async () => {
      const { listSharedKeysCommand } = await import("./key-cli");
      code = listSharedKeysCommand(io as EnvIo, world.env);
    });

  key
    .command("set <name>")
    .description("Save a shared key from a hidden prompt, --stdin, or --from <HOST_KEY>.")
    .option("--stdin", "Read the shared key value from stdin.")
    .option("--from <HOST_KEY>", "Copy the value from an ENV_KEYS variable.")
    .showHelpAfterError()
    .allowExcessArguments(false)
    .action(async (name, opts) => {
      const { setSharedKeyCommand } = await import("./key-cli");
      code = await setSharedKeyCommand(name, opts, io as EnvIo, world.env);
    });

  key
    .command("rm <name>")
    .description("Remove a shared key.")
    .showHelpAfterError()
    .allowExcessArguments(false)
    .action(async (name) => {
      const { rmSharedKeyCommand } = await import("./key-cli");
      code = rmSharedKeyCommand(name, io as EnvIo, world.env);
    });

  const provider = program
    .command("provider")
    .description("Manage the language-model providers in pi's ~/.pi/agent/models.json.")
    .showHelpAfterError()
    .allowExcessArguments(false);

  const providerDeps = async () => {
    const { piModelsPath } = await import("../agent/pi-providers");
    return {
      path: world.piModels ?? piModelsPath(), shell: world.env,
    };
  };

  provider
    .command("list")
    .description("List the provider blocks: name, address, key state (never the key) and models.")
    .showHelpAfterError()
    .allowExcessArguments(false)
    .action(async () => {
      const { providerListCommand } = await import("./provider-cli");
      code = providerListCommand(io, await providerDeps());
    });

  provider
    .command("key <name>")
    .description("Set a provider's key from a hidden prompt, or from stdin when not in a terminal; never from an argument.")
    .showHelpAfterError()
    .allowExcessArguments(false)
    .action(async (name) => {
      const { providerKeyCommand } = await import("./provider-cli");
      code = await providerKeyCommand(name, io as EnvIo, await providerDeps());
    });

  program
    .command("doctor")
    .description("Run diagnostic checks on paths, dependencies, and launchd state.")
    .showHelpAfterError()
    .allowExcessArguments(false)
    .action(async () => {
      const { doctor, formatCheck, runCommand } = await import("../ops/doctor");
      const checks = doctor({ env: world.env, home: homedir(), root: world.root, run: world.run ?? runCommand });
      for (const check of checks) io.out(formatCheck(check));
      code = checks.some((check) => check.status === "failed") ? 1 : 0;
    });

  program
    .command("service")
    .description("Install, uninstall, or inspect the launchd gateway service.")
    .addArgument(new Argument("<action>", "service action").choices(["install", "uninstall", "status"] as const))
    .showHelpAfterError()
    .allowExcessArguments(false)
    .action(async (action) => {
      const { runService } = await import("../ops/launchd");
      code = await runService(action, { root: world.root, env: world.env });
    });

  const device = program
    .command("device")
    .description("Manage paired LAN devices, TLS certificates, provisioning, and gateway device tools.")
    .showHelpAfterError()
    .allowExcessArguments(false);

  device
    .command("pair <name>")
    .description("Pair a new device and print its mode-600 token file path.")
    .showHelpAfterError()
    .allowExcessArguments(false)
    .action(async (name) => {
      const { homeDir } = await import("../config/store");
      const { pairDeviceCommand } = await import("./device");
      code = pairDeviceCommand(name, homeDir(world.env));
    });

  device
    .command("revoke <name>")
    .description("Revoke a paired device.")
    .showHelpAfterError()
    .allowExcessArguments(false)
    .action(async (name) => {
      const { homeDir } = await import("../config/store");
      const { revokeDeviceCommand } = await import("./device");
      code = revokeDeviceCommand(name, homeDir(world.env));
    });

  device
    .command("list")
    .description("List paired devices.")
    .showHelpAfterError()
    .allowExcessArguments(false)
    .action(async () => {
      const { homeDir } = await import("../config/store");
      const { listDevicesCommand } = await import("./device");
      code = listDevicesCommand(homeDir(world.env));
    });

  device
    .command("cert <ip-or-name>")
    .description("Generate a self-signed TLS certificate for the device listener.")
    .showHelpAfterError()
    .allowExcessArguments(false)
    .action(async (host) => {
      const { homeDir } = await import("../config/store");
      const { certDeviceCommand } = await import("./device");
      code = certDeviceCommand(host, homeDir(world.env));
    });

  device
    .command("provision <name> <serial-port>")
    .description("Write NVS provisioning data to a device over serial.")
    .option("--recording <file>", "Pairing recording file to embed.")
    .showHelpAfterError()
    .allowExcessArguments(false)
    .action(async (name, serialPort, opts) => {
      const { homeDir } = await import("../config/store");
      const { provisionDeviceCommand } = await import("./device");
      code = provisionDeviceCommand(name, serialPort, opts, homeDir(world.env), world.env);
    });

  device
    .command("tools")
    .description("List device tools exposed by the running gateway.")
    .showHelpAfterError()
    .allowExcessArguments(false)
    .action(async () => {
      const { deviceToolsCommand } = await import("./device");
      code = await deviceToolsCommand();
    });

  device
    .command("call <name> [json]")
    .description("Call one device tool on the running gateway.")
    .showHelpAfterError()
    .allowExcessArguments(false)
    .action(async (name, json) => {
      const { deviceCallCommand } = await import("./device");
      code = await deviceCallCommand(name, json);
    });

  program
    .command("input <from> <text>")
    .description(
      'Give the agent an input in its own conversation self, from a program on this Mac. <from> names the program (1 to 40 of a-z, 0-9, ".", "_", "-"); <text> says what happened (at most 2000 characters). The agent decides what it means.',
    )
    .option("--key <id>", "Caller idempotency key (1 to 80 of letters, digits, '.', '_', ':', '-').")
    .option("--settle-ms <ms>", "Coalesce bursts from the same program for this many milliseconds (0..30000).")
    .showHelpAfterError()
    .allowExcessArguments(false)
    .action(async (from, text, opts) => {
      if (opts.settleMs !== undefined && !/^\d+$/.test(opts.settleMs)) {
        io.err("error: option '--settle-ms <ms>' argument '***' is invalid.");
        code = 1;
        return;
      }
      const { inputCommand } = await import("./input");
      const options = {
        ...(opts.key === undefined ? {} : { key: opts.key }),
        ...(opts.settleMs === undefined ? {} : { settleMs: Number(opts.settleMs) }),
      };
      code = await inputCommand(from, text, undefined, Object.keys(options).length === 0 ? undefined : options);
    });

  try {
    await program.parseAsync(argv, { from: "user" });
    return code;
  } catch (error) {
    if (error instanceof CommanderError) return error.exitCode;
    if (error instanceof Error && error.name === "ExitPromptError") return 130;
    io.err(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (import.meta.main) {
  const isTty = Boolean(process.stdin.isTTY);
  const io: EnvIo = {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    confirm: isTty
      ? async (message) =>
          (await import("@inquirer/confirm")).default({ message, default: false }, { output: process.stderr })
      : async () => false,
    readStdin: () => Bun.stdin.text(),
    color: Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined,
    ...(isTty
      ? {
          readSecret: async (message) =>
            (await import("@inquirer/password")).default(
              { message, mask: false, toggleMask: false },
              { output: process.stderr },
            ),
        }
      : {}),
  };
  process.exit(await runCli(process.argv.slice(2), io));
}
