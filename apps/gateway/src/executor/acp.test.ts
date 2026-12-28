// Proves ACP startup, replay, permissions, cancellation and cleanup with a real stdio fake, and checks the agy profile.
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acpArgs, AcpModelError, agyEnv, agySrtSettings, AGY_STATE, openAcp } from "./acp";
import type { AcpOptions } from "./acp";
import { PROTECTED_HOME, PROTECTED_WRITE } from "./protected-paths";

const fake = join(import.meta.dir, "acp-fake-agent.ts");

test("acpArgs supports sandbox and a state name without a bypass flag", () => {
  for (const sandbox of [false, true]) {
    for (const appDataDir of [undefined, AGY_STATE]) {
      const args = acpArgs({ sandbox, appDataDir });
      expect(args).toEqual(["acp", ...sandbox ? ["--sandbox"] : [], ...appDataDir ? ["--app-data-dir=homeagent-acp"] : []]);
      expect(args).not.toContain("--dangerously-skip-permissions");
    }
  }
});

test("a state path fails before spawning the fake", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "acp-args-"));
  const events: string[] = [];
  try {
    for (const appDataDir of ["../x", "a/b"]) {
      await expect(openAcp({ command: [process.execPath, fake, "fail-init"], sandbox: false, cwd,
        env: {}, appDataDir, onStage: (name) => { events.push(name); }, onStderr: (chunk) => { events.push(chunk); },
      })).rejects.toThrow("Invalid ACP appDataDir");
    }
    expect(events).toEqual([]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("ACP signs in before loading and sends replay only to onUpdate", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "acp-load-"));
  const stages: { name: string; fields?: Record<string, unknown> }[] = [];
  const updates: string[] = [];
  try {
    const session = await openAcp({ command: [process.execPath, fake], sandbox: false, cwd, env: {},
      authMethod: "fake-sign-in", resumeSessionId: "s-1",
      onStage: (name, fields) => { stages.push({ name, fields }); },
      onUpdate({ update }) {
        if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") updates.push(update.content.text);
      },
    });
    try {
      expect(session.sessionId).toBe("s-1");
      expect(updates).toEqual(["replayed"]);
      expect(await session.prompt("hello")).toEqual({ stopReason: "end_turn", text: "reject_once auth=fake-sign-in loaded=s-1 model=none" });
      expect(stages.slice(0, 2)).toEqual([
        { name: "acp_auth", fields: { method: "fake-sign-in", ms: expect.any(Number) } },
        { name: "acp_open", fields: { sessionId: "s-1", loadSession: true, loaded: true, ms: expect.any(Number) } },
      ]);
    } finally {
      await session.close();
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

for (const entry of [
  { options: { authMethod: "other" }, args: [], error: "agent does not offer sign-in method other" },
  { options: { resumeSessionId: "s-1" }, args: ["no-load"], error: "agent cannot load sessions" },
  { options: { resumeSessionId: "s-1" }, args: ["fail-load"], error: "Resource not found: s-1", code: -32002 },
]) {
  test(`ACP closes without a session on ${entry.error}`, async () => {
    const cwd = await mkdtemp(join(tmpdir(), "acp-start-"));
    const stages: string[] = [];
    try {
      const opening = openAcp({ command: [process.execPath, fake, ...entry.args], sandbox: false, cwd, env: {},
        ...entry.options, onStage: (name) => { stages.push(name); },
      });
      await expect(opening).rejects.toMatchObject({ message: entry.error, ...entry.code === undefined ? {} : { code: entry.code } });
      expect(stages).toEqual(["acp_closed"]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
}

test("agy receives only the isolated OAuth environment, not the API key", () => {
  expect(agyEnv({ PATH: "/bin", HOME: "/Users/alice", TMPDIR: "/old", LANG: "C", GEMINI_API_KEY: "not-a-real-key" }, "/new")).toEqual({
    PATH: "/bin:/Users/alice/.local/bin", HOME: "/Users/alice", LANG: "C", TMPDIR: "/new",
    CLAUDE_CODE_TMPDIR: "/new", WSL_DISTRO_NAME: "homeagent",
  });
});

test("the agy srt profile grants only work, temp and the three private state directories", async () => {
  const root = await mkdtemp(join(tmpdir(), "acp-profile-"));
  const base = await realpath(root);
  const work = join(base, "work");
  const temp = join(base, "tmp");
  const home = join(base, "home");
  const outside = join(base, "outside");
  try {
    await Promise.all([work, temp, home, outside].map((path) => mkdir(path)));
    const settings = agySrtSettings({ work, temp, home, hosts: ["example.com"] });
    const dirs = ["homeagent-acp", "artifacts", "config/projects"].map((name) => join(home, ".gemini", name));
    expect(settings).toEqual({
      network: { allowedDomains: ["example.com"], deniedDomains: [] },
      filesystem: {
        allowWrite: [work, temp, ...dirs],
        denyRead: [...PROTECTED_HOME.map((name) => join(home, name)), join(work, ".env*"), join(work, "**/.env*")],
        denyWrite: PROTECTED_WRITE.map((name) => join(home, name)),
      },
    });
    expect(settings.filesystem.allowWrite).not.toContain(outside);
    for (const dir of dirs) {
      const info = await stat(dir);
      expect(info.isDirectory()).toBe(true);
      expect(info.mode & 0o077).toBe(0);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const entry of [
  { name: "absent callback denies", expected: "reject_once" },
  { name: "allow chooses only once", expected: "allow_once", permission: async () => "allow" as const },
  { name: "throw denies", expected: "reject_once", permission: async () => { throw new Error("gate failed"); } },
  { name: "missing reject cancels", expected: "cancelled", extra: "no-reject", permission: async () => "deny" as const },
]) {
  test(entry.name, async () => {
    const cwd = await mkdtemp(join(tmpdir(), "acp-test-"));
    const stages: { name: string; fields?: Record<string, unknown> }[] = [];
    const updates: unknown[] = [];
    const session = await openAcp({ command: [process.execPath, fake, ...entry.extra ? [entry.extra] : []],
      sandbox: false, cwd, env: {}, permission: entry.permission,
      onStage: (name, fields) => { stages.push({ name, fields }); },
      onUpdate: (update) => { updates.push(update); },
    });
    try {
      expect(session.sessionId).toBe("fake-session");
      const expected = { stopReason: "end_turn", text: `${entry.expected} auth=none loaded=none model=none` } as const;
      expect(await session.prompt("hello")).toEqual(expected);
      expect(await session.prompt("again")).toEqual(expected);
      expect(updates).toHaveLength(2);
      expect(stages.some((stage) => stage.name === "acp_auth")).toBe(false);
      expect(stages.find((stage) => stage.name === "acp_open")?.fields).toEqual({
        sessionId: "fake-session", loadSession: true, loaded: false, ms: expect.any(Number),
        models: { current: "fake-default", available: ["fake-default", "fake-model"] },
      });
      expect(stages.filter((stage) => stage.name === "acp_permission")).toHaveLength(2);
      expect(stages.find((stage) => stage.name === "acp_permission")?.fields).toEqual({
        kind: "edit", answer: entry.expected === "allow_once" ? "allow" : "deny",
      });
    } finally {
      await session.close();
      await session.close();
      await rm(cwd, { recursive: true, force: true });
    }
    expect(stages.filter((stage) => stage.name === "acp_closed")).toHaveLength(1);
  });
}

test("startup failure retains only stderr tail and closes the child", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "acp-fail-"));
  const stages: string[] = [];
  let stderr = "";
  try {
    await openAcp({ command: [process.execPath, fake, "fail-init"], sandbox: false, cwd, env: {},
      onStage: (name) => { stages.push(name); },
      onStderr(chunk) { stderr += chunk; throw new Error("observer failed"); },
    });
    throw new Error("Expected startup failure");
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const message = error.message;
    // SDK JSON-RPC hides ordinary thrown errors behind Internal error.
    expect(message).toContain("Internal error");
    expect(message.endsWith("x".repeat(1996) + "TAIL")).toBe(true);
    expect(message).not.toContain("x".repeat(2000));
    expect(stderr).toBe("x".repeat(2500) + "TAIL");
    expect(stages.filter((name) => name === "acp_closed")).toHaveLength(1);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

for (const mode of ["self-exit", "ignore-term"]) {
  test(`close observes ${mode} exactly once`, async () => {
    const cwd = await mkdtemp(join(tmpdir(), "acp-close-"));
    const stages: string[] = [];
    let observedExit!: () => void;
    const exit = new Promise<void>((resolve) => { observedExit = resolve; });
    const session = await openAcp({ command: [process.execPath, fake, mode], sandbox: false, cwd, env: {},
      onStage: (name) => { stages.push(name); if (name === "acp_closed") observedExit(); },
    });
    try {
      await session.prompt("hello");
      if (mode === "self-exit") await exit;
    } finally {
      await session.close();
      await session.close();
      await rm(cwd, { recursive: true, force: true });
    }
    expect(stages.filter((name) => name === "acp_closed")).toHaveLength(1);
  });
}

test("abort cancels an active prompt and exposes permission details", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "acp-abort-"));
  const controller = new AbortController();
  let request: Parameters<NonNullable<AcpOptions["permission"]>>[0] | undefined;
  let permissionSeen!: () => void;
  const seen = new Promise<void>((resolve) => { permissionSeen = resolve; });
  let releasePermission!: () => void;
  const released = new Promise<void>((resolve) => { releasePermission = resolve; });
  const session = await openAcp({ command: [process.execPath, fake], sandbox: true, cwd, env: {},
    onStage() {}, permission: async (detail) => {
      request = detail;
      permissionSeen();
      // Keep the permission pending through abort until the fake confirms cancellation,
      // rather than racing the SDK's asynchronous notification write with our answer.
      await new Promise<void>((resolve) => controller.signal.addEventListener("abort", () => resolve(), { once: true }));
      await released;
      return "deny";
    },
  });
  try {
    const pending = session.prompt("wait", controller.signal);
    await seen;
    controller.abort();
    expect(await pending).toEqual({ stopReason: "cancelled", text: "" });
    expect(request).toEqual({ title: "Fake write", kind: "edit", locations: ["/tmp/fake.txt"], rawInput: { command: "echo fake" } });
  } finally {
    releasePermission();
    await session.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

for (const { name, model, resumeSessionId } of [
  { name: "ACP sets the model before prompting a new session and records the offered models", model: "fake-model" },
  { name: "ACP sets the model before prompting a loaded session", model: "fake-model", resumeSessionId: "s-1" },
  { name: "ACP does not set or record an omitted model" },
]) {
  test(name, async () => {
    const cwd = await mkdtemp(join(tmpdir(), "acp-model-"));
    const stages: { name: string; fields?: Record<string, unknown> }[] = [];
    let stderr = "";
    try {
      const session = await openAcp({ command: [process.execPath, fake, "trace-model"], sandbox: false, cwd, env: {},
        model, resumeSessionId, onStage: (name, fields) => { stages.push({ name, fields }); },
        onStderr: (chunk) => { stderr += chunk; },
      });
      try {
        expect((await session.prompt("hello")).text.endsWith(`model=${model ?? "none"}`)).toBe(true);
        expect(stages.filter((stage) => stage.name === "acp_model")).toEqual(model === undefined ? [] : [
          { name: "acp_model", fields: { model, ms: expect.any(Number) } },
        ]);
        expect(stages.find((stage) => stage.name === "acp_open")?.fields?.models).toEqual(resumeSessionId ? undefined : {
          current: "fake-default", available: ["fake-default", "fake-model"],
        });
      } finally {
        await session.close();
      }
      expect(stderr).toBe(model === undefined ? "" : "session/set_model\n");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
}

for (const { name, model, reason } of [
  { name: "ACP closes without sending set_model when the model is not offered", model: "nope", reason: "unknown" },
  { name: "ACP closes without sending set_model when the model is empty", model: "", reason: "unknown" },
  { name: "ACP closes when the agent refuses set_model and preserves its error text", model: "fake-model", reason: "refused" },
]) {
  test(name, async () => {
    const cwd = await mkdtemp(join(tmpdir(), "acp-model-fail-"));
    const stages: string[] = [];
    let stderr = "";
    try {
      const opening = openAcp({
        command: [process.execPath, fake, "trace-model", ...reason === "refused" ? ["refuse-model"] : []],
        sandbox: false, cwd, env: {}, model, onStage: (name) => { stages.push(name); },
        onStderr: (chunk) => { stderr += chunk; },
      }).then(async (session) => { await session.close(); });
      await expect(opening).rejects.toBeInstanceOf(AcpModelError);
      await expect(opening).rejects.toMatchObject({ model, reason });
      if (reason === "refused") await expect(opening).rejects.toThrow("fake model refused");
      expect(stderr).toBe(reason === "refused" ? "session/set_model\n" : "");
      expect(stages).toEqual(["acp_open", "acp_closed"]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
}
