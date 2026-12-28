// What the cascade sends to the speech engine (`voice/cascade-provider.ts`, k-voice-1): each spoken
// sentence is plain speech, a link or URL still arriving never splits a sentence, and a sentence
// with nothing to say reaches neither TTS nor the record. A fake `tts`, no model, no audio device.

import { expect, test } from "bun:test";
import { CascadeProvider } from "./cascade-provider";

const rig = () => {
  const ttsCalls: string[] = [];
  const recorded: string[] = [];
  const provider = new CascadeProvider({
    stt: () => {
      throw new Error("no stt in this test");
    },
    tts: (text) => {
      ttsCalls.push(text);
      return (async function* () {
        yield new Uint8Array(2);
      })();
    },
    now: () => 0,
  });
  provider.on("spokenText", (text) => void recorded.push(text));
  return { provider, ttsCalls, recorded };
};

const stream = (...parts: string[]) =>
  (async function* () {
    for (const part of parts) yield part;
  })();

test("markdown and a bare URL are cleaned before the engine", async () => {
  const h = rig();
  await h.provider.speak(stream("**好的**，见 https://example.com 。"), new AbortController().signal);
  expect(h.ttsCalls).toEqual(["好的，见 。"]);
  expect(h.recorded).toEqual(h.ttsCalls);
});

test("a sentence that is only a URL reaches no TTS and no record", async () => {
  const h = rig();
  await h.provider.speak(stream("https://example.com/a?b=1"), new AbortController().signal);
  expect(h.ttsCalls).toEqual([]);
  expect(h.recorded).toEqual([]);
});

test("a link split across deltas, with ? and & in its target, is one cleaned sentence", async () => {
  const h = rig();
  await h.provider.speak(stream("见 [菜单](https://x.com/", "s?q=a&b=1) 好吗", "？"), new AbortController().signal);
  expect(h.ttsCalls).toEqual(["见 菜单 好吗？"]);
});

test("a bare URL with a question mark and a full stop inside never splits a sentence", async () => {
  const h = rig();
  await h.provider.speak(stream("看 https://x.com/a?b=1.", "html 好吗？"), new AbortController().signal);
  expect(h.ttsCalls).toEqual(["看 好吗？"]);
});

test("a bold run over two sentences reaches the engine as two sentences with no star", async () => {
  const h = rig();
  await h.provider.speak(stream("**明天下雨。记得带伞。**"), new AbortController().signal);
  expect(h.ttsCalls).toEqual(["明天下雨。", "记得带伞。"]);
});

test("ellipses do not split sentences so v4 pauses stay inside one utterance", async () => {
  const h = rig();
  await h.provider.speak(
    stream("It was long ... nobody listens. ", "嗯…好吧。"),
    new AbortController().signal,
  );
  expect(h.ttsCalls).toEqual(["It was long ... nobody listens.", "嗯…好吧。"]);
});
