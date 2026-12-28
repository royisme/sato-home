// Purpose: verifies library hash routing, schedule/row/size formatting against Telegram `/routines`,
// and one-time boundary validation on the five read-only library calls of `api.ts` (k-webui-7).
import { describe, expect, it } from "vitest";
import { createChatApi } from "../src/api";
import {
  coreMemoryLine,
  formatBytes,
  formatSchedule,
  memoryDetailMeta,
  memoryDisplayName,
  noteMemoryLine,
  type RoutineItem,
  readLatest,
  readSpaceRoutines,
  routineDetailTitle,
  routineRowLine,
  routineRowTitle,
  routineSpaceText,
  routineWhenValue,
} from "../src/library";
import { hashFor, libraryHash, libraryOfHash, openRoomOf } from "../src/route";

function apiAnswering(answer: (url: string) => Response) {
  const urls: string[] = [];
  const api = createChatApi({
    fetch: async (url) => {
      urls.push(url);
      return answer(url);
    },
    token: () => "tok/7",
  });
  return { api, urls };
}

describe("libraryOfHash", () => {
  it("parses the six library forms and round-trips encoded keys", () => {
    expect(libraryOfHash("#/routines")).toEqual({ page: "routines", key: null });
    expect(libraryOfHash("#/memory")).toEqual({ page: "memory", key: null });
    expect(libraryOfHash("#/skills")).toEqual({ page: "skills", key: null });

    const routineUrl = libraryHash("routines", "rtn-1");
    expect(routineUrl).toBe("#/routines/rtn-1");
    expect(libraryOfHash(routineUrl)).toEqual({ page: "routines", key: "rtn-1" });

    const noteUrl = libraryHash("memory", "memory/2026-11-05.md");
    expect(noteUrl).toBe("#/memory/memory%2F2026-11-05.md");
    expect(libraryOfHash(noteUrl)).toEqual({ page: "memory", key: "memory/2026-11-05.md" });

    const skillUrl = libraryHash("skills", "daily-brief");
    expect(skillUrl).toBe("#/skills/daily-brief");
    expect(libraryOfHash(skillUrl)).toEqual({ page: "skills", key: "daily-brief" });
  });

  it("returns null for room hashes, trailing slash, extra segments, and malformed escapes", () => {
    const roomHash = hashFor("thread:id:12");
    expect(libraryOfHash(roomHash)).toBeNull();
    expect(libraryOfHash(hashFor("main"))).toBeNull();
    expect(openRoomOf(roomHash, [{ conv: "thread:id:12" }])).toBe("thread:id:12");

    expect(libraryOfHash("#/routines/")).toBeNull();
    expect(libraryOfHash("#/memory/")).toBeNull();
    expect(libraryOfHash("#/skills/")).toBeNull();
    expect(libraryOfHash("#/memory/%ZZ")).toBeNull();
    expect(libraryOfHash("#/routines/a/b")).toBeNull();
    expect(libraryOfHash("#/apps")).toBeNull();
    expect(libraryOfHash("#/")).toBeNull();
    expect(libraryOfHash("")).toBeNull();
  });
});

describe("library formatting", () => {
  const daily: RoutineItem = {
    id: "r-daily",
    title: "Morning brief",
    text: "Check today's weather and calendar.",
    dueAt: 1796295000000,
    due: "2026-12-03 08:30",
    repeat: "daily",
    repeatTime: "08:30",
    enabled: true,
  };
  const weeklySun: RoutineItem = {
    id: "r-sun",
    title: "Weekly review",
    text: "Summarize open items.",
    dueAt: 1796583600000,
    due: "2026-12-06 18:00",
    repeat: "weekly",
    repeatTime: "18:00",
    repeatWeekday: 0,
    enabled: true,
  };
  const weeklySat: RoutineItem = {
    id: "r-sat",
    text: "Check backups.",
    dueAt: 1796497200000,
    due: "2026-12-05 09:15",
    repeat: "weekly",
    repeatTime: "09:15",
    repeatWeekday: 6,
    enabled: false,
  };
  const once: RoutineItem = {
    id: "r-once",
    title: "Renew passport",
    text: "Remind me to book the renewal slot.",
    dueAt: 1796911200000,
    due: "2026-12-10 10:00",
    repeat: "once",
    enabled: true,
  };

  it("matches Telegram /routines schedule words in English and Chinese", () => {
    expect(formatSchedule(daily, "en")).toBe("Every day at 08:30");
    expect(formatSchedule(daily, "zh")).toBe("每天 08:30");

    expect(formatSchedule(weeklySun, "en")).toBe("Every Sunday at 18:00");
    expect(formatSchedule(weeklySun, "zh")).toBe("每周日 18:00");

    expect(formatSchedule(weeklySat, "en")).toBe("Every Saturday at 09:15");
    expect(formatSchedule(weeklySat, "zh")).toBe("每周六 09:15");

    expect(formatSchedule(once, "en")).toBe("Once at 2026-12-10 10:00");
    expect(formatSchedule(once, "zh")).toBe("一次 2026-12-10 10:00");
  });

  it("formats routine row line two for on and off states without showing next date when off or once", () => {
    expect(routineRowLine(daily, "en")).toBe("Every day at 08:30 · next 2026-12-03 08:30");
    expect(routineRowLine(daily, "zh")).toBe("每天 08:30 · 下次 2026-12-03 08:30");

    expect(routineRowLine(weeklySun, "en")).toBe("Every Sunday at 18:00 · next 2026-12-06 18:00");
    expect(routineRowLine(once, "en")).toBe("Once at 2026-12-10 10:00");
    expect(routineRowLine(once, "zh")).toBe("一次 2026-12-10 10:00");

    expect(routineRowLine({ ...daily, enabled: false }, "en")).toBe("off · Every day at 08:30");
    expect(routineRowLine(weeklySat, "en")).toBe("off · Every Saturday at 09:15");
    expect(routineRowLine(weeklySat, "zh")).toBe("未启用 · 每周六 09:15");
    expect(routineRowLine({ ...once, enabled: false }, "en")).toBe("off · Once at 2026-12-10 10:00");
  });

  it("formats routine titles and detail time zone lines without inventing titles", () => {
    expect(routineRowTitle(daily)).toBe("Morning brief");
    expect(routineRowTitle(weeklySat)).toBe("Check backups.");
    expect(routineDetailTitle(daily, "en")).toBe("Morning brief");
    expect(routineDetailTitle(weeklySat, "en")).toBe("Routine");
    expect(routineDetailTitle(weeklySat, "zh")).toBe("例程");
    expect(routineWhenValue(daily, "America/Toronto", "en")).toBe("Every day at 08:30, your time (America/Toronto)");
    expect(routineWhenValue(daily, "America/Toronto", "zh")).toBe("每天 08:30，本地时间（America/Toronto）");
  });

  it("names the space a routine came from, and no space for a global one (evo-c1)", () => {
    expect(routineSpaceText(daily, "en")).toBeNull();
    const bound = { ...daily, space: { id: 7, conv: "thread:id:7", name: "Kitchen" } };
    expect(routineSpaceText(bound, "en")).toBe("From Kitchen");
    expect(routineSpaceText(bound, "zh")).toBe("来自 Kitchen");
  });

  it("formats byte sizes around the 1,024-byte boundary and memory display lines", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1023)).toBe("1023 B");
    expect(formatBytes(1024)).toBe("1.0 KB");
    expect(formatBytes(2560)).toBe("2.5 KB");

    expect(memoryDisplayName("USER.md")).toBe("USER.md");
    expect(memoryDisplayName("memory/2026-11-05.md")).toBe("2026-11-05");

    const now = 1_796_295_000_000;
    const core = { path: "USER.md", bytes: 512, changedAt: now - 3 * 3_600_000 };
    const note = { path: "memory/2026-11-05.md", bytes: 1536, changedAt: now - 2 * 86_400_000 };
    expect(coreMemoryLine(core, now, "en")).toBe("About you · 512 B · 3h");
    expect(coreMemoryLine(core, now, "zh")).toBe("关于你 · 512 B · 3h");
    expect(noteMemoryLine(note, now, "en")).toBe("1.5 KB · 2d");
  });

  it("shows the same full memory file size when the text is whole or cut", () => {
    const now = 1_796_295_000_000;
    const changedAt = now - 2 * 86_400_000;
    const whole = { text: "Whole note", truncated: false, changedAt, bytes: 1200 };
    const cut = { ...whole, text: "Cut note", truncated: true };
    expect(memoryDetailMeta(whole, now, "en")).toBe("1.2 KB · changed 2d");
    expect(memoryDetailMeta(cut, now, "en")).toBe("1.2 KB · changed 2d");
    expect(memoryDetailMeta(whole, now, "zh")).toBe("1.2 KB · 更新于 2d");
    expect(memoryDetailMeta(cut, now, "zh")).toBe("1.2 KB · 更新于 2d");
  });
});

describe("readSpaceRoutines", () => {
  const one = {
    id: "r1",
    text: "Check the oven.",
    dueAt: 1,
    due: "2026-12-03 08:30",
    repeat: "once",
    enabled: true,
    space: { id: 7, conv: "thread:id:7", name: "Kitchen" },
    reason: "asked twice",
    revision: 3,
  };
  const payload = { timeZone: "UTC", routines: [one] };

  it("reads one space's routines with ?conv= and the token", async () => {
    const urls: string[] = [];
    const deps = {
      fetch: async (url: string) => {
        urls.push(url);
        return Response.json(payload);
      },
      token: () => "tok/7",
    };
    await expect(readSpaceRoutines(deps, "thread:id:7")).resolves.toEqual(payload);
    expect(urls).toEqual(["/api/routines?conv=thread%3Aid%3A7&token=tok%2F7"]);
  });

  it("rejects a malformed space once at the boundary and a failed read with the server reason", async () => {
    const badSpace = {
      fetch: async () =>
        Response.json({
          ...payload,
          routines: [{ ...one, space: { id: "7", conv: "thread:id:7", name: "Kitchen" } }],
        }),
      token: () => "tok",
    };
    await expect(readSpaceRoutines(badSpace, "thread:id:7")).rejects.toThrow("unexpected answer from /api/routines");
    const failed = {
      fetch: async () => new Response("invalid conv", { status: 400 }),
      token: () => "tok",
    };
    await expect(readSpaceRoutines(failed, "x")).rejects.toThrow("invalid conv");
  });
});

describe("readLatest", () => {
  it("reads again on each call and drops the answer of a read a later change overtook", async () => {
    const answers: string[] = [];
    const resolvers: Array<(value: string) => void> = [];
    const read = () => new Promise<string>((resolve) => resolvers.push(resolve));
    const on = { data: (value: string) => answers.push(value), error: () => answers.push("error") };
    const cancelFirst = readLatest(read, on);
    cancelFirst();
    readLatest(read, on);
    expect(resolvers.length).toBe(2);
    resolvers[0]?.("stale");
    resolvers[1]?.("fresh");
    await Promise.resolve();
    await Promise.resolve();
    expect(answers).toEqual(["fresh"]);
  });
});

describe("library api", () => {
  it("reads routines, memory, memory file, skills and skill detail with URL encoding and token", async () => {
    const routinesPayload = {
      timeZone: "America/Toronto",
      routines: [
        {
          id: "r1",
          title: "Brief",
          text: "Read headlines",
          dueAt: 1796295000000,
          due: "2026-12-03 08:30",
          repeat: "daily",
          repeatTime: "08:30",
          enabled: true,
        },
      ],
    };
    const memoryPayload = {
      core: [{ path: "USER.md", bytes: 200, changedAt: 1000 }],
      notes: [{ path: "memory/2026-11-05.md", bytes: 6, changedAt: 2000 }],
    };
    const memoryFilePayload = {
      path: "memory/2026-11-05.md",
      text: "# Note",
      truncated: false,
      changedAt: 2000,
      bytes: 6,
    };
    const skillsPayload = { skills: [{ slug: "brief", description: "Daily brief", bytes: 400, changedAt: 3000 }] };
    const skillDetailPayload = {
      slug: "brief",
      description: "Daily brief",
      front: "name: brief",
      body: "# Steps",
      truncated: false,
      changedAt: 3000,
    };

    const { api, urls } = apiAnswering((url) => {
      const path = url.split("?")[0];
      if (path === "/api/routines") return Response.json(routinesPayload);
      if (path === "/api/memory") return Response.json(memoryPayload);
      if (path === "/api/memory/memory%2F2026-11-05.md") return Response.json(memoryFilePayload);
      if (path === "/api/skills") return Response.json(skillsPayload);
      if (path === "/api/skills/brief") return Response.json(skillDetailPayload);
      return new Response("not found", { status: 404 });
    });

    expect(await api.listRoutines()).toEqual(routinesPayload);
    expect(await api.listMemory()).toEqual(memoryPayload);
    expect(await api.readMemoryFile("memory/2026-11-05.md")).toEqual(memoryFilePayload);
    expect(await api.listSkills()).toEqual(skillsPayload.skills);
    expect(await api.readSkill("brief")).toEqual(skillDetailPayload);
    expect(urls).toEqual([
      "/api/routines?token=tok%2F7",
      "/api/memory?token=tok%2F7",
      "/api/memory/memory%2F2026-11-05.md?token=tok%2F7",
      "/api/skills?token=tok%2F7",
      "/api/skills/brief?token=tok%2F7",
    ]);
  });

  it("returns null on 404 for single-item reads and rejects non-404 failures with the server reason", async () => {
    const { api: missing } = apiAnswering(() => new Response("no such skill", { status: 404 }));
    expect(await missing.readMemoryFile("memory/gone.md")).toBeNull();
    expect(await missing.readSkill("gone")).toBeNull();
    await expect(missing.listRoutines()).rejects.toThrow("no such skill");

    const { api: broken } = apiAnswering(() => new Response("disk unreadable", { status: 500 }));
    await expect(broken.readMemoryFile("USER.md")).rejects.toThrow("disk unreadable");
    await expect(broken.readSkill("brief")).rejects.toThrow("disk unreadable");
  });

  it("rejects malformed payloads once at the boundary naming the route", async () => {
    const badRoutines = apiAnswering(() =>
      Response.json({
        timeZone: "UTC",
        routines: [{ id: "r1", text: "x", dueAt: 1, due: "2026-12-03 08:30", repeat: "weekly", enabled: true }],
      }),
    ).api;
    await expect(badRoutines.listRoutines()).rejects.toThrow("unexpected answer from /api/routines");

    const badMemory = apiAnswering(() => Response.json({ core: [{ path: "USER.md" }], notes: [] })).api;
    await expect(badMemory.listMemory()).rejects.toThrow("unexpected answer from /api/memory");

    const badMemoryFile = apiAnswering(() => Response.json({ path: "USER.md", text: "hi" })).api;
    await expect(badMemoryFile.readMemoryFile("USER.md")).rejects.toThrow("unexpected answer from /api/memory/USER.md");

    const missingMemoryBytes = apiAnswering(() =>
      Response.json({ path: "USER.md", text: "hi", truncated: false, changedAt: 1000 }),
    ).api;
    await expect(missingMemoryBytes.readMemoryFile("USER.md")).rejects.toThrow(
      "unexpected answer from /api/memory/USER.md",
    );

    const badSkills = apiAnswering(() => Response.json({ skills: [{ slug: 123 }] })).api;
    await expect(badSkills.listSkills()).rejects.toThrow("unexpected answer from /api/skills");

    const badSkillDetail = apiAnswering(() => Response.json({ slug: "a", front: 42, body: "x" })).api;
    await expect(badSkillDetail.readSkill("a")).rejects.toThrow("unexpected answer from /api/skills/a");
  });
});
