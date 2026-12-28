// Purpose: prove the read-only library routes (`/api/routines`, `/api/memory`, `/api/skills`) list and read the agent's own files safely behind the page token, refuse traversal/symlinks/writes, and split skill front matter with `frontOf` (k-libread-1).

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Routine } from "../../reach/routines";
import { startGateway, tokenInPage, type GatewayState, type TurnLike } from "./gateway";
import {
  createLibraryDoor,
  frontOf,
  handleLibraryRequest,
  LIBRARY_READ_CAP,
  type LibraryDeps,
} from "./library";

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(options?: { routines?: Routine[]; omitRoutines?: boolean; timeZone?: string; spaceName?: (conv: string) => string | undefined }) {
  const root = mkdtempSync(join(tmpdir(), "homeagent-library-"));
  temps.push(root);
  const personaDir = join(root, "home");
  const skillRoot = join(root, "skill-lib");
  mkdirSync(personaDir, { recursive: true });
  const timeZone = options?.timeZone ?? "America/New_York";
  const deps: LibraryDeps = {
    personaDir,
    skillRoot,
    timeZone,
    ...(options?.spaceName === undefined ? {} : { threads: { nameOf: options.spaceName } }),
    ...(options?.omitRoutines === true
      ? {}
      : { routines: { list: async () => options?.routines ?? [] } }),
  };
  const door = createLibraryDoor(deps);
  const call = (method: string, pathname: string) => {
    const url = new URL(`http://127.0.0.1${pathname}`);
    return handleLibraryRequest(new Request(url, { method }), url, door);
  };
  return { root, personaDir, skillRoot, door, call };
}

const json = (response: Response) => response.json() as Promise<Record<string, unknown>>;

const EMPTY_STATE: GatewayState = {
  voice: "IDLE",
  tasks: [],
  requests: [],
  notifications: [],
  oralApproval: null,
  history: { day: "2026-12-01", timeZone: "UTC", approvals: [], tasks: [] },
  notes: null,
};

test("routines lists fake rows unchanged in order with local `due`, and returns 404 without a routines dep", async () => {
  // 2026-11-05T22:00:00Z is 2026-11-05T17:00:00-05:00 in America/New_York (EST, after DST ends).
  const firstDue = Date.UTC(2026, 10, 5, 22, 0);
  const secondDue = Date.UTC(2026, 10, 6, 14, 30);
  const rows: Routine[] = [
    {
      id: "r1",
      title: "Evening check",
      text: "Review open items",
      dueAt: firstDue,
      repeat: "daily",
      repeatTime: "17:00",
      enabled: true,
    },
    {
      id: "r2",
      text: "Weekly digest",
      dueAt: secondDue,
      repeat: "weekly",
      repeatTime: "09:30",
      repeatWeekday: 5,
      enabled: false,
    },
  ];
  const f = fixture({ routines: rows, timeZone: "America/New_York" });
  const response = await f.call("GET", "/api/routines");
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await json(response)).toEqual({
    timeZone: "America/New_York",
    routines: [
      { ...rows[0], due: "2026-11-05T17:00:00-05:00", revision: 0 },
      { ...rows[1], due: "2026-11-06T09:30:00-05:00", revision: 0 },
    ],
  });

  const withoutRoutines = fixture({ omitRoutines: true });
  const missing = await withoutRoutines.call("GET", "/api/routines");
  expect(missing.status).toBe(404);
  expect(missing.headers.get("cache-control")).toBe("no-store");
  expect(await missing.text()).toBe("no routines");
});

test("routines ?conv= filters to one space, states its live space, reason and revision, and refuses a bad conv (evo-c1)", async () => {
  const rows: Routine[] = [
    {
      id: "r-space", title: "Oven check", text: "Check the oven.", dueAt: Date.UTC(2026, 10, 6, 14, 0),
      repeat: "once", enabled: true, conv: "thread:id:7", planRevision: 3,
      reason: "owner asked at breakfast", sourceSeq: 42, originCall: "42:1",
    },
    {
      id: "r-global", text: "Global sweep.", dueAt: Date.UTC(2026, 10, 6, 15, 0),
      repeat: "daily", repeatTime: "10:00", enabled: false,
    },
  ];
  let spaceName = "Kitchen";
  const f = fixture({
    routines: rows,
    spaceName: (conv) => (conv === "thread:id:7" ? spaceName : undefined),
  });

  const filtered = await f.call("GET", "/api/routines?conv=thread%3Aid%3A7");
  expect(filtered.status).toBe(200);
  const filteredBody = await json(filtered);
  expect(filteredBody.routines).toEqual([{
    id: "r-space", title: "Oven check", text: "Check the oven.", dueAt: Date.UTC(2026, 10, 6, 14, 0),
    due: "2026-11-06T09:00:00-05:00", repeat: "once", enabled: true, revision: 3,
    reason: "owner asked at breakfast",
    space: { id: 7, conv: "thread:id:7", name: "Kitchen" },
  }]);

  // A rename shows at once: the name is resolved live, never stored on the routine.
  spaceName = "Renamed Kitchen";
  const renamed = await json(await f.call("GET", "/api/routines?conv=thread:id:7"));
  expect((renamed.routines as { space?: { name: string } }[])[0]?.space?.name).toBe("Renamed Kitchen");

  // Without ?conv every routine lists as before, the global one with no space or reason.
  const all = await json(await f.call("GET", "/api/routines"));
  const listed = all.routines as Record<string, unknown>[];
  expect(listed.map((row) => row.id)).toEqual(["r-space", "r-global"]);
  expect(listed[1]).toMatchObject({ revision: 0, enabled: false });
  expect(listed[1]).not.toHaveProperty("space");
  expect(listed[1]).not.toHaveProperty("reason");
  expect(listed[0]).not.toHaveProperty("sourceSeq");
  expect(listed[0]).not.toHaveProperty("originCall");

  for (const bad of ["nope", "thread:Kitchen", "thread:id:", "telegram"]) {
    const res = await f.call("GET", `/api/routines?conv=${encodeURIComponent(bad)}`);
    expect([bad, res.status]).toEqual([bad, 400]);
  }
});

test("memory list returns core files in order, leaves out missing/persona/index/symlinks, and keeps notes newest first", async () => {
  const f = fixture();
  const memoryDir = join(f.personaDir, "memory");
  mkdirSync(memoryDir, { recursive: true });

  // Core files: USER.md and OPEN.md present, MEMORY.md missing, SOUL.md and IDENTITY.md excluded.
  writeFileSync(join(f.personaDir, "USER.md"), "user facts\n");
  writeFileSync(join(f.personaDir, "OPEN.md"), "open tasks\n");
  writeFileSync(join(f.personaDir, "SOUL.md"), "butler persona\n");
  writeFileSync(join(f.personaDir, "IDENTITY.md"), "butler identity\n");

  // Symlinked core file must not be listed.
  const outside = join(f.root, "outside.md");
  writeFileSync(outside, "outside secret\n");
  symlinkSync(outside, join(f.personaDir, "MEMORY.md"));

  // Notes: two plain notes with distinct mtimes, INDEX.md excluded, symlinked note excluded.
  const older = join(memoryDir, "2026-11-01.md");
  const newer = join(memoryDir, "2026-11-05.md");
  writeFileSync(older, "older note");
  writeFileSync(newer, "newer note!");
  utimesSync(older, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
  utimesSync(newer, new Date(1_700_000_100_000), new Date(1_700_000_100_000));
  writeFileSync(join(memoryDir, "INDEX.md"), "old index");
  symlinkSync(outside, join(memoryDir, "linked.md"));

  const response = await f.call("GET", "/api/memory");
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body = await json(response);
  const core = body.core as { path: string; bytes: number; changedAt: number }[];
  const notes = body.notes as { path: string; bytes: number; changedAt: number }[];
  expect(core.map((item) => item.path)).toEqual(["USER.md", "OPEN.md"]);
  expect(core[0]?.bytes).toBe("user facts\n".length);
  expect(typeof core[0]?.changedAt).toBe("number");
  expect(notes.map((item) => item.path)).toEqual(["memory/2026-11-05.md", "memory/2026-11-01.md"]);
  expect(notes[0]?.bytes).toBe("newer note!".length);
  expect(notes[0]?.changedAt).toBe(1_700_000_100_000);
  expect(notes[1]?.changedAt).toBe(1_700_000_000_000);

  // When all three core files are plain files, they appear in USER.md, MEMORY.md, OPEN.md order.
  rmSync(join(f.personaDir, "MEMORY.md"));
  writeFileSync(join(f.personaDir, "MEMORY.md"), "memory body");
  const allThree = await json(await f.call("GET", "/api/memory"));
  expect((allThree.core as { path: string }[]).map((item) => item.path)).toEqual([
    "USER.md",
    "MEMORY.md",
    "OPEN.md",
  ]);
});

test("memory read serves core and note files, enforces cap and refuses disallowed paths, symlinks and bad escapes", async () => {
  const f = fixture();
  const memoryDir = join(f.personaDir, "memory");
  mkdirSync(memoryDir, { recursive: true });
  const hashLine = "commit a1b2c3d4e5f60718293a4b5c6d7e8f90 stays unscrubbed";
  const noteText = "# 2026-11-05\n- hello";
  const utf8Text = "é".repeat(600);
  writeFileSync(join(f.personaDir, "USER.md"), hashLine);
  writeFileSync(join(f.personaDir, "SOUL.md"), "persona");
  writeFileSync(join(memoryDir, "2026-11-05.md"), noteText);
  writeFileSync(join(memoryDir, "utf8.md"), utf8Text);
  writeFileSync(join(memoryDir, "INDEX.md"), "old index");
  const outside = join(f.root, "outside.md");
  writeFileSync(outside, "outside");
  symlinkSync(outside, join(memoryDir, "link.md"));
  symlinkSync(outside, join(f.personaDir, "OPEN.md"));
  writeFileSync(join(memoryDir, "huge.md"), "x".repeat(LIBRARY_READ_CAP + 50));

  const coreRes = await f.call("GET", `/api/memory/${encodeURIComponent("USER.md")}`);
  expect(coreRes.status).toBe(200);
  expect(coreRes.headers.get("cache-control")).toBe("no-store");
  const coreBody = await json(coreRes);
  expect(coreBody.path).toBe("USER.md");
  expect(coreBody.text).toBe(hashLine);
  expect(coreBody.truncated).toBe(false);
  expect(typeof coreBody.changedAt).toBe("number");
  expect(coreBody.bytes).toBe(Buffer.byteLength(hashLine));

  const noteRes = await f.call("GET", `/api/memory/${encodeURIComponent("memory/2026-11-05.md")}`);
  expect(noteRes.status).toBe(200);
  const noteBody = await json(noteRes);
  expect(noteBody.path).toBe("memory/2026-11-05.md");
  expect(noteBody.text).toBe(noteText);
  expect(noteBody.truncated).toBe(false);
  expect(noteBody.bytes).toBe(Buffer.byteLength(noteText));

  const hugeRes = await f.call("GET", `/api/memory/${encodeURIComponent("memory/huge.md")}`);
  expect(hugeRes.status).toBe(200);
  const hugeBody = await json(hugeRes);
  expect((hugeBody.text as string).length).toBe(LIBRARY_READ_CAP);
  expect(hugeBody.truncated).toBe(true);
  expect(hugeBody.bytes).toBe(LIBRARY_READ_CAP + 50);

  const utf8Res = await f.call("GET", `/api/memory/${encodeURIComponent("memory/utf8.md")}`);
  expect(utf8Res.status).toBe(200);
  const utf8Body = await json(utf8Res);
  expect(utf8Body.bytes).toBe(Buffer.byteLength(utf8Text));
  expect(utf8Body.bytes).not.toBe(utf8Text.length);

  const rejected = [
    "SOUL.md",
    "memory/INDEX.md",
    "memory/ INDEX.md",
    "memory/../USER.md",
    "memory/a/b.md",
    "memory/link.md",
    "OPEN.md",
    "MEMORY.md",
    "memory/missing.md",
  ];
  for (const target of rejected) {
    const res = await f.call("GET", `/api/memory/${encodeURIComponent(target)}`);
    expect([target, res.status]).toEqual([target, 404]);
    expect(res.headers.get("cache-control")).toBe("no-store");
  }

  const badEscape = await f.call("GET", "/api/memory/%E0%A4%A");
  expect(badEscape.status).toBe(400);
  expect(badEscape.headers.get("cache-control")).toBe("no-store");
});

test("skills list returns plain skill folders with plain SKILL.md in code-unit order and ignores everything else", async () => {
  const f = fixture();
  // Missing skills/ directory yields an empty list.
  const emptyRes = await f.call("GET", "/api/skills");
  expect(emptyRes.status).toBe(200);
  expect(emptyRes.headers.get("cache-control")).toBe("no-store");
  expect(await json(emptyRes)).toEqual({ skills: [] });

  const skillsDir = join(f.skillRoot, "skills");
  mkdirSync(join(skillsDir, "zeta"), { recursive: true });
  mkdirSync(join(skillsDir, "Beta"), { recursive: true });
  mkdirSync(join(skillsDir, "alpha"), { recursive: true });
  mkdirSync(join(skillsDir, "no-skill-file"), { recursive: true });
  mkdirSync(join(skillsDir, "linked-md"), { recursive: true });
  mkdirSync(join(f.skillRoot, ".git"), { recursive: true });
  mkdirSync(join(f.skillRoot, "tool-notes"), { recursive: true });
  mkdirSync(join(f.skillRoot, ".claude-plugin"), { recursive: true });

  writeFileSync(
    join(skillsDir, "zeta", "SKILL.md"),
    "---\nname: zeta\ndescription: >\n  Folded\n  summary\n---\n# Zeta\n",
  );
  writeFileSync(join(skillsDir, "Beta", "SKILL.md"), "---\nname: Beta\n---\n# Beta\n");
  writeFileSync(
    join(skillsDir, "alpha", "SKILL.md"),
    "---\nname: alpha\ndescription: Lowercase alpha\n---\n# alpha\n",
  );
  writeFileSync(join(skillsDir, "stray.md"), "not a directory");
  writeFileSync(join(f.skillRoot, "tool-notes", "SKILL.md"), "outside skills/");

  const externalSkill = join(f.root, "external-skill");
  mkdirSync(externalSkill, { recursive: true });
  writeFileSync(join(externalSkill, "SKILL.md"), "---\ndescription: external\n---\nbody");
  symlinkSync(externalSkill, join(skillsDir, "linked-dir"));
  symlinkSync(join(externalSkill, "SKILL.md"), join(skillsDir, "linked-md", "SKILL.md"));

  const listed = await json(await f.call("GET", "/api/skills"));
  const skills = listed.skills as {
    slug: string;
    description?: string;
    bytes: number;
    changedAt: number;
  }[];
  // Code-unit order puts "Beta" (0x42) before "alpha" (0x61) before "zeta" (0x7a).
  expect(skills.map((item) => item.slug)).toEqual(["Beta", "alpha", "zeta"]);
  expect(skills[0]).not.toHaveProperty("description");
  expect(skills[1]?.description).toBe("Lowercase alpha");
  expect(skills[2]?.description).toBe("Folded summary");
  expect(skills[2]?.bytes).toBeGreaterThan(0);
  expect(typeof skills[2]?.changedAt).toBe("number");
});

test("skill read splits front, body and description, applies cap, and refuses invalid slugs and symlinks", async () => {
  const f = fixture();
  const skillsDir = join(f.skillRoot, "skills");
  mkdirSync(join(skillsDir, "demo"), { recursive: true });
  mkdirSync(join(skillsDir, "huge"), { recursive: true });
  mkdirSync(join(skillsDir, "linked-md"), { recursive: true });
  writeFileSync(
    join(skillsDir, "demo", "SKILL.md"),
    "---\nname: demo\ndescription: Run the demo\n---\n# Demo\nSteps here.\n",
  );
  writeFileSync(join(skillsDir, "huge", "SKILL.md"), "y".repeat(LIBRARY_READ_CAP + 25));

  const external = join(f.root, "external");
  mkdirSync(external, { recursive: true });
  writeFileSync(join(external, "SKILL.md"), "---\ndescription: outside\n---\nsecret");
  symlinkSync(external, join(skillsDir, "linked-dir"));
  symlinkSync(join(external, "SKILL.md"), join(skillsDir, "linked-md", "SKILL.md"));

  const res = await f.call("GET", "/api/skills/demo");
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  const body = await json(res);
  expect(body.slug).toBe("demo");
  expect(body.description).toBe("Run the demo");
  expect(body.front).toBe("name: demo\ndescription: Run the demo");
  expect(body.body).toBe("# Demo\nSteps here.\n");
  expect(body.truncated).toBe(false);
  expect(typeof body.changedAt).toBe("number");

  const hugeRes = await json(await f.call("GET", "/api/skills/huge"));
  expect((hugeRes.body as string).length).toBe(LIBRARY_READ_CAP);
  expect(hugeRes.front).toBeNull();
  expect(hugeRes.truncated).toBe(true);

  for (const slug of ["..", "."]) {
    const direct = f.door.skill(slug);
    expect([slug, direct.status]).toEqual([slug, 404]);
    expect(await direct.text()).toBe("no such skill");
    expect(direct.headers.get("cache-control")).toBe("no-store");
  }
  expect((await f.call("GET", "/api/skills/..")).status).toBe(404);
  for (const encoded of [encodeURIComponent("a/b"), "linked-dir", "linked-md", "missing"]) {
    const rejected = await f.call("GET", `/api/skills/${encoded}`);
    expect([encoded, rejected.status]).toEqual([encoded, 404]);
    expect(await rejected.text()).toBe("no such skill");
    expect(rejected.headers.get("cache-control")).toBe("no-store");
  }

  const badEscape = await f.call("GET", "/api/skills/%E0%A4%A");
  expect(badEscape.status).toBe(400);
  expect(badEscape.headers.get("cache-control")).toBe("no-store");
});

test("frontOf handles missing front matter, unclosed fences, one-line and block-scalar descriptions, and CRLF", () => {
  expect(frontOf("# Plain\nBody")).toEqual({ front: null, body: "# Plain\nBody" });

  const unclosed = "---\nname: broken\ndescription: nope\nBody";
  expect(frontOf(unclosed)).toEqual({ front: null, body: unclosed });

  expect(
    frontOf("---\nname: one\ndescription:   Single line  \n---\nBody line\n"),
  ).toEqual({
    front: "name: one\ndescription:   Single line  ",
    body: "Body line\n",
    description: "Single line",
  });

  expect(
    frontOf(
      "---\nname: folded\ndescription: >\n  First line\n  second line\ntags: a\n---\n# Title\n",
    ),
  ).toEqual({
    front: "name: folded\ndescription: >\n  First line\n  second line\ntags: a",
    body: "# Title\n",
    description: "First line second line",
  });

  for (const indicator of ["|", ">-", "|-"]) {
    expect(
      frontOf(`---\ndescription: ${indicator}\n  alpha\n  beta\n---\nbody`),
    ).toEqual({
      front: `description: ${indicator}\n  alpha\n  beta`,
      body: "body",
      description: "alpha beta",
    });
  }

  const lf = "---\nname: crlf\ndescription: Same split\n---\nLine 1\nLine 2\n";
  const crlf = lf.replace(/\n/g, "\r\n");
  expect(frontOf(crlf)).toEqual(frontOf(lf));
});

test("handleLibraryRequest returns 404 without a door and refuses POST on every library path", async () => {
  const noDoorUrl = new URL("http://127.0.0.1/api/routines");
  const noDoor = await handleLibraryRequest(new Request(noDoorUrl), noDoorUrl, undefined);
  expect(noDoor.status).toBe(404);
  expect(await noDoor.text()).toBe("no library door");
  expect(noDoor.headers.get("cache-control")).toBe("no-store");

  const f = fixture();
  for (const path of [
    "/api/routines",
    "/api/memory",
    "/api/memory/USER.md",
    "/api/skills",
    "/api/skills/demo",
  ]) {
    const res = await f.call("POST", path);
    expect([path, res.status]).toEqual([path, 404]);
    expect(await res.text()).toBe("not found");
    expect(res.headers.get("cache-control")).toBe("no-store");
  }
});

test("the page server answers /api/routines, /api/memory and /api/skills only with the page token and allowed origin", async () => {
  const f = fixture();
  writeFileSync(join(f.personaDir, "USER.md"), "owner");
  const gateway = startGateway({
    port: 0,
    library: f.door,
    createTurn: (): TurnLike => ({
      onFrame: () => {},
      onPlaybackAck: () => {},
      onDisconnect: () => {},
      stopReply: () => {},
    }),
    state: async () => EMPTY_STATE,
    onClientState: () => {},
    onNotificationAck: () => {},
  });
  try {
    const base = `http://127.0.0.1:${gateway.port}`;
    for (const path of [
      "/api/routines",
      "/api/memory",
      "/api/memory/USER.md",
      "/api/skills",
      "/api/skills/demo",
    ]) {
      const noToken = await fetch(`${base}${path}`);
      expect([path, noToken.status]).toEqual([path, 403]);
      expect(await noToken.text()).toBe("token required");
    }

    const html = await (await fetch(`${base}/`)).text();
    const token = tokenInPage(html);
    expect(token).toBeDefined();

    const badOrigin = await fetch(`${base}/api/memory?token=${token}`, {
      headers: { origin: "https://evil.example" },
    });
    expect(badOrigin.status).toBe(403);
    expect(await badOrigin.text()).toBe("origin not allowed");

    const allowed = await fetch(`${base}/api/memory?token=${token}`, {
      headers: { origin: base },
    });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("cache-control")).toBe("no-store");
    expect(await json(allowed)).toMatchObject({
      core: [{ path: "USER.md", bytes: 5 }],
      notes: [],
    });
  } finally {
    await gateway.stop();
  }
});
