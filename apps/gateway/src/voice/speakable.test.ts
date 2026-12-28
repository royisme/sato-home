// The plain-speech guard (`voice/speakable.ts`, k-voice-1): one input per markdown rule, the texts
// that must pass unchanged, and the two helpers the streaming buffer uses. No model, no audio.

import { expect, test } from "bun:test";
import { speakable, unfinishedAt, withoutLinks } from "./speakable";

test("a fenced code block is removed", () => {
  expect(speakable("先看。```ts\nconst a = 1;\n```然后好。")).toBe("先看。 然后好。");
});

test("an image keeps its alt, a link keeps its label, a bare URL goes", () => {
  expect(speakable("![猫](https://x.com/a.png)")).toBe("猫");
  expect(speakable("见 [菜单](https://x.com/s?q=a&b=1) 好吗？")).toBe("见 菜单 好吗？");
  expect(speakable("见 [页](https://x.com/a_(b)) 好")).toBe("见 页 好");
  expect(speakable("见 https://example.com/a?b=1 好")).toBe("见 好");
  expect(speakable("http://example.com")).toBe("");
});

test("inline code, bold and strike keep their text; leftover marks are removed", () => {
  expect(speakable("运行 `ls` 命令")).toBe("运行 ls 命令");
  expect(speakable("**好的**，__收到__，~~不要~~")).toBe("好的，收到，不要");
  expect(speakable("**明天下雨。")).toBe("明天下雨。");
  expect(speakable("a ~~ b __ c ` d")).toBe("a b c d");
});

test("italic marks need a non-space inside both ends", () => {
  expect(speakable("这是*重点*内容")).toBe("这是重点内容");
  expect(speakable("这是_重点_内容")).toBe("这是重点内容");
  expect(speakable("*a* and _b_")).toBe("a and b");
});

test("a star between digits and an underscore inside a word are not marks", () => {
  expect(speakable("3*4=12，5*6=30")).toBe("3*4=12，5*6=30");
  expect(speakable("2 * 3 * 4")).toBe("2 * 3 * 4");
  expect(speakable("memory_search_tool")).toBe("memory_search_tool");
  expect(speakable("snake_case")).toBe("snake_case");
});

test("a heading keeps its text; quote marks, list markers and rules are removed; a pipe is a space", () => {
  expect(speakable("## 今天的安排")).toBe("今天的安排");
  expect(speakable("> 引用的话")).toBe("引用的话");
  expect(speakable("- 苹果\n* 香蕉\n+ 梨\n1. 一\n2) 二")).toBe("苹果。 香蕉。 梨。 一。 二。");
  expect(speakable("前\n---\n后")).toBe("前。 后。");
  expect(speakable("a|b")).toBe("a b");
});

test("whitespace collapses; a result with no letter or digit is empty", () => {
  expect(speakable("  好的 \n\n 在做   了  ")).toBe("好的。 在做 了。");
  expect(speakable("**")).toBe("");
  expect(speakable("---")).toBe("");
  expect(speakable("！？")).toBe("");
});

test("Chinese text, digits and ordinary punctuation pass unchanged", () => {
  expect(speakable("好的，在做了。明天 8 点见！可以吗？一、二,三.")).toBe("好的，在做了。明天 8 点见！可以吗？一、二,三.");
});

test("withoutLinks and unfinishedAt: complete links go, an unfinished one is located", () => {
  expect(withoutLinks("见 [菜单](https://x.com) 和 https://y.com 好")).toBe("见 菜单 和  好");
  expect(unfinishedAt("见 https://x.com/a?b")).toBe(2);
  expect(unfinishedAt("见 [菜单](https://x.com/a?b")).toBe(2);
  expect(unfinishedAt("见 ![图](https://x.com/a?b")).toBe(2);
  expect(unfinishedAt("见 [菜单](https://x.com) 好")).toBe("见 [菜单](https://x.com) 好".length);
});

test("a URL ends at the first character a URL cannot hold, so Chinese right after it is still spoken", () => {
  expect(speakable("详情请看https://example.com/menu，今天有打折。")).toBe("详情请看，今天有打折。");
  expect(speakable("链接：https://x.com/a?b=1&c=2点击查看")).toBe("链接：点击查看");
  expect(unfinishedAt("见https://x.com/s，好")).toBe("见https://x.com/s，好".length);
  expect(unfinishedAt("见https://x.com/s?q")).toBe(1);
});

test("a *** or ___ rule line leaves no stray mark", () => {
  expect(speakable("前\n***\n后")).toBe("前。 后。");
  expect(speakable("前\n___\n后")).toBe("前。 后。");
});

test("with several lines each line ends in a sentence mark so the voice pauses; one line is untouched", () => {
  expect(speakable("今天的安排：\n- 买菜\n- 取快递")).toBe("今天的安排。 买菜。 取快递。");
  expect(speakable("Plan:\n- milk\n- eggs")).toBe("Plan. milk. eggs.");
  expect(speakable("第一段。\n\n第二段")).toBe("第一段。 第二段。");
  expect(speakable("见 https://x.com\n好")).toBe("见。 好。");
  expect(speakable("前\n```\ncode\n```\n后")).toBe("前。 后。");
  expect(speakable("清单：苹果，香蕉")).toBe("清单：苹果，香蕉");
});
