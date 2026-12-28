// Proves ops/run.ts exits with the right code for each mode while supervision is gated.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { FATAL_CONFIG, OK, WEDGED } from "./exit-codes";

for (const [mode, code] of [
  ["manual", OK], ["shutdown", OK], ["guard", OK],
  ["keys", FATAL_CONFIG],
  ["startup", WEDGED], ["watchdog", WEDGED],
] as const) {
  test(`run.ts ${mode} exits ${code} with supervision gated`, async () => {
    mkdirSync(".local", { recursive: true });
    const dir = mkdtempSync(join(process.cwd(), ".local", "supervised-run-"));
    const home = join(dir, "home");
    const workspace = join(dir, "workspace");
    try {
      const child = Bun.spawn(["timeout", "300", process.execPath, "apps/gateway/test/fixtures/supervised-run.ts", mode], {
        env: { PATH: process.env.PATH, HOME: dir, HOMEAGENT_HOME: home, HOMEAGENT_WORKSPACE: workspace },
        stdout: "pipe", stderr: "pipe",
      });
      const [exit, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ]);
      expect({ exit, stderr }).toEqual({
        exit: code,
        stderr: mode === "keys" ? "provider keys required\n" : "",
      });
      const trace = JSON.parse(stdout.split("\n").find((line) => line.startsWith("fixture "))!.slice("fixture ".length));
      // k-brainmcp-1: run() starts the brain's MCP servers from `<workspace>/mcp.json`, so the child must never see the agent's real home.
      expect(trace.workspace).toBe(workspace);
      expect(trace.startup).toBe(mode !== "manual");
      expect(trace.watchdog).toBe(["shutdown", "watchdog"].includes(mode));
      expect(trace.disarmed).toBe(["shutdown", "watchdog"].includes(mode));
      expect(trace.health).toBe(["shutdown", "watchdog"].includes(mode));
      expect(trace.preflight).toBe(["shutdown", "startup", "watchdog"].includes(mode));
      expect(trace.bootout).toBe(mode === "guard");
      const marker = join(home, "last-exit.json");
      if (mode === "manual" || mode === "guard") {
        expect(existsSync(marker)).toBe(false);
      } else {
        const { reason } = JSON.parse(readFileSync(marker, "utf8"));
        expect(reason).toBe(mode === "shutdown" ? "SIGTERM" : mode === "watchdog" ? "watchdog: executor" : "unclean exit (crash or SIGKILL)");
      }
      if (mode === "manual") expect(existsSync(join(home, "starts.json"))).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}
