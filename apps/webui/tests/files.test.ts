// Verifies a message's files as data: the picture and file lines leave an owner's text, a file named by a line and by `files` shows once, a gone file keeps its name, and the composer's rules (the text sent with two uploads, a failed upload blocking nothing but itself, the ninth picture refused).
import { describe, expect, it } from "vitest";
import type { ChatLine } from "../src/api";
import { admitFiles, canSend, type DraftFile, lineShown, sentText, splitOwnerText } from "../src/files";

const PICTURE = "[image ref 3f2a9c1e-7b, 120 KB, image/png]";
const FILE = "[file /home/a/workspace/法语/uploads/课表.pdf, 34 KB, application/pdf]";

const owner = (text: string, files?: ChatLine["files"]): ChatLine => ({
  seq: 1,
  at: 0,
  kind: "owner_said",
  text,
  missing: 0,
  ...(files === undefined ? {} : { files }),
});

describe("an owner's line", () => {
  it("takes the picture and file lines out of the words", () => {
    expect(splitOwnerText(`看一下这两个\n${PICTURE}\n${FILE}`)).toEqual({
      body: "看一下这两个",
      pictures: [120],
      fileLines: [{ path: "/home/a/workspace/法语/uploads/课表.pdf", kb: 34 }],
    });
  });

  it("keeps a line that only looks alike", () => {
    expect(splitOwnerText("see [file a, b] and [image ref x]").body).toBe("see [file a, b] and [image ref x]");
  });

  it("shows a file named by its line and by `files` once, then the other files", () => {
    const shown = lineShown(
      owner(`hi\n${FILE}`, [
        { path: "/home/a/workspace/法语/uploads/课表.pdf", name: "课表.pdf", bytes: 34_000 },
        { path: "/home/a/notes.md", name: "notes.md", bytes: 12 },
      ]),
    );
    expect(shown.cards.map((card) => card.id)).toEqual(["/home/a/workspace/法语/uploads/课表.pdf", "/home/a/notes.md"]);
    expect(shown.cards[0]).toMatchObject({
      name: "课表.pdf",
      size: 34_000,
      mimeType: "application/pdf",
      previewKind: "none",
      previewUrl: null,
    });
    expect(shown.gone).toEqual([]);
  });

  it("names a file whose line is not in `files` as gone", () => {
    const shown = lineShown(owner(FILE));
    expect(shown.body).toBe("");
    expect(shown.cards).toEqual([]);
    expect(shown.gone).toEqual(["课表.pdf"]);
  });

  it("leaves an agent's words whole and shows its files", () => {
    const text = `Saved to ${FILE}`;
    const shown = lineShown({
      ...owner(text, [{ path: "/home/a/r.txt", name: "r.txt", bytes: 3 }]),
      kind: "agent_said",
    });
    expect(shown.body).toBe(text);
    expect(shown.gone).toEqual([]);
    expect(shown.cards.map((card) => card.name)).toEqual(["r.txt"]);
  });
});

const draft = (key: string, phase: DraftFile["phase"], line: string | null, picture = false): DraftFile => ({
  key,
  name: key,
  size: 1,
  type: picture ? "image/png" : "application/pdf",
  picture,
  phase,
  error: phase === "failed" ? "file exceeds 50 MB" : null,
  line,
});

describe("the composer's files", () => {
  it("sends the typed words, then each uploaded file's line in the order added", () => {
    const drafts = [draft("a", "done", PICTURE, true), draft("b", "done", FILE)];
    expect(sentText("  看一下  ", drafts)).toBe(`看一下\n${PICTURE}\n${FILE}`);
    expect(sentText("", drafts)).toBe(`${PICTURE}\n${FILE}`);
    expect(canSend("", drafts)).toBe(true);
  });

  it("lets a failed upload block nothing but itself", () => {
    const drafts = [draft("a", "failed", null), draft("b", "done", FILE)];
    expect(canSend("", drafts)).toBe(true);
    expect(sentText("hi", drafts)).toBe(`hi\n${FILE}`);
    expect(canSend("hi", [draft("a", "failed", null)])).toBe(true);
    expect(canSend("", [draft("a", "failed", null)])).toBe(false);
  });

  it("holds Send while a file uploads", () => {
    expect(canSend("hi", [draft("a", "uploading", null)])).toBe(false);
  });

  it("refuses a ninth picture and takes any other file", () => {
    const held = Array.from({ length: 7 }, (_, index) => draft(`p${index}`, "done", PICTURE, true));
    const png = { type: "image/png", size: 10 };
    const pdf = { type: "application/pdf", size: 10 };
    const big = { type: "image/png", size: 6 * 1024 * 1024 };
    const { admitted, refused } = admitFiles(held, [png, png, pdf, big]);
    expect(admitted).toEqual([png, pdf, big]);
    expect(refused).toBe(1);
  });
});
