// The agent's own wait lines (k-filler-1): the `set_wait_lines` tool writes the agent's lines to
// the persona directory, and `pickWaitLine` reads one of them back as a finished sentence.

import { expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { outputText } from "./conversation-fixture";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWaitLinesTools, pickWaitLine, waitLinesFile } from "./wait-lines";

const api = {} as ToolExecutionApi;

const personaDir = () => mkdtempSync(join(tmpdir(), "wait-lines-"));

test("set_wait_lines writes the agent's lines and an empty list clears them", async () => {
  const dir = personaDir();
  try {
    const [setWaitLines] = createWaitLinesTools(() => dir);
    await setWaitLines.execute({ lines: ["让我想想。", "稍等一下。"] }, api, BACKGROUND_CONTEXT);
    expect(readFileSync(waitLinesFile(dir), "utf8")).toBe("让我想想。\n稍等一下。\n");

    const cleared = await setWaitLines.execute({ lines: [] }, api, BACKGROUND_CONTEXT);
    expect(readFileSync(waitLinesFile(dir), "utf8")).toBe("");
    expect(outputText(cleared)).toBe("cleared");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pickWaitLine reads one of the agent's lines and finishes it with a stop mark", async () => {
  const dir = personaDir();
  try {
    const [setWaitLines] = createWaitLinesTools(() => dir);
    // One line without an end mark and one with: the unfinished one gets a `。`, so the sentence
    // chain speaks the line at once instead of holding it for the reply's first sentence.
    await setWaitLines.execute({ lines: ["让我想想"] }, api, BACKGROUND_CONTEXT);
    expect(pickWaitLine(dir)).toBe("让我想想。");
    await setWaitLines.execute({ lines: ["One moment."] }, api, BACKGROUND_CONTEXT);
    expect(pickWaitLine(dir)).toBe("One moment.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing or empty wait-lines file yields no line", () => {
  const dir = personaDir();
  try {
    expect(pickWaitLine(dir)).toBeUndefined();
    writeFileSync(waitLinesFile(dir), "\n  \n");
    expect(pickWaitLine(dir)).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
