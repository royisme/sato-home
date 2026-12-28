// A typed message, a voice note and a tap give Telegram's name and their own tag, unchanged; the strip of
// the model-facing header leaves the owner's own words for the page (d-pagetext-1).
import { expect, test } from "bun:test";
import { userInput } from "../../agent/conversation-prompts";
import { TELEGRAM_TAG, TELEGRAM_VOICE_ONLY_TAG, TELEGRAM_VOICE_TAG, TELEGRAM_VOICE_TEXT_TAG, telegramChannel, telegramMessageLine, telegramOwnerWords, telegramReplyLine, telegramTapInput } from "./telegram-tags";

test("a typed message, a voice note and a tap give Telegram's name and their own tag", () => {
  expect(TELEGRAM_TAG).toBe("[telegram] The owner typed this on the phone; your reply is read as text.");
  expect(TELEGRAM_VOICE_TAG).toBe(
    "[telegram voice note] The owner said this in a voice note on the phone (transcribed by speech-to-text); your reply is sent as text, and the host also sends it as a voice note when it is at most 600 characters.",
  );
  expect(telegramChannel("text")).toEqual({ name: "telegram", tag: TELEGRAM_TAG });
  expect(telegramChannel("voice")).toEqual({ name: "telegram", tag: TELEGRAM_VOICE_TAG });
  expect(telegramChannel("tap")).toEqual({ name: "telegram" });
  expect(telegramMessageLine(77)).toBe("[message_id 77]");
  expect(telegramTapInput("No", 500)).toBe(
    '[telegram button] The owner tapped the button "No" on message 500 on the phone; your reply is read as text.',
  );
  expect(userInput("可以", undefined, telegramChannel("voice"))).toBe(`${TELEGRAM_VOICE_TAG}\n可以`);
  expect(userInput("hi", "the owner interrupted", telegramChannel("text"))).toBe(
    `${TELEGRAM_TAG}\n[the owner interrupted]\nhi`,
  );
  expect(userInput(telegramTapInput("No", 500), undefined, telegramChannel("tap"))).toBe(telegramTapInput("No", 500));
});

test("a voice note's tag states the delivery of the reply mode it runs in (d-tgvoicetag-1)", () => {
  expect(TELEGRAM_VOICE_TEXT_TAG).toBe(
    "[telegram voice note] The owner said this in a voice note on the phone (transcribed by speech-to-text); your reply is sent as text.",
  );
  expect(TELEGRAM_VOICE_ONLY_TAG).toBe(
    `[telegram voice note] The owner said this in a voice note on the phone (transcribed by speech-to-text); your reply is sent as one voice note when it is at most 600 characters. It is sent as text instead when it is longer or the voice note fails, and as text as well when it holds a link or a code block.`,
  );
  expect(telegramChannel("voice", "text_and_voice").tag).toBe(TELEGRAM_VOICE_TAG);
  expect(telegramChannel("voice", "voice").tag).toBe(TELEGRAM_VOICE_ONLY_TAG);
  expect(telegramChannel("voice", "text").tag).toBe(TELEGRAM_VOICE_TEXT_TAG);
  expect(telegramChannel("voice").tag).toBe(TELEGRAM_VOICE_TAG);
});

test("telegramReplyLine formats all three forms, cuts text at 300 chars and handles absent text", () => {
  // Purpose: prove telegramReplyLine renders bot+recorded (with and without tasks), bot+unrecorded, and owner message forms.
  const longText = "a".repeat(320);
  expect(
    telegramReplyLine(
      { messageId: 88, text: longText, byBot: true },
      { seq: 12, tasks: [{ id: "t-1", title: "Fix login" }, { id: "t-2", title: "Run check" }] },
    ),
  ).toBe(
    `[reply_to] The owner replied to message 88 sent in this chat (line #12; task t-1 "Fix login"; task t-2 "Run check"): "${"a".repeat(300)}"`,
  );
  expect(
    telegramReplyLine(
      { messageId: 89, text: 'line1\n"quote"', byBot: true },
      { seq: 13, tasks: [] },
    ),
  ).toBe('[reply_to] The owner replied to message 89 sent in this chat (line #13): "line1\\n\\"quote\\""');
  expect(telegramReplyLine({ messageId: 90, text: undefined, byBot: true })).toBe(
    "[reply_to] The owner replied to message 90 sent in this chat: (no text)",
  );
  expect(telegramReplyLine({ messageId: 91, text: "owner note", byBot: false })).toBe(
    '[reply_to] The owner replied to their own message 91: "owner note"',
  );
});

test("the strip of the model-facing header and reply line leaves the owner's own words, and every other text unchanged (d-pagetext-1)", () => {
  // Purpose: prove the page reads the owner's own words: the `[message_id N]` header and the `[reply_to]` fact line after it go, and nothing else does.
  const words = "是不是电视没打开就是这样的情况";
  expect(telegramOwnerWords([telegramMessageLine(4073), words].join("\n"))).toBe(words);
  // All three forms of the reply fact line (k-tgreplyto-1), each one line.
  const replies = [
    telegramReplyLine({ messageId: 88, text: "原话", byBot: true }, { seq: 12, tasks: [{ id: "t-1", title: "Fix login" }] }),
    telegramReplyLine({ messageId: 89, text: undefined, byBot: true }),
    telegramReplyLine({ messageId: 91, text: "owner note", byBot: false }),
  ];
  for (const reply of replies) {
    expect(telegramOwnerWords([telegramMessageLine(4073), reply, words].join("\n"))).toBe(words);
  }
  // No header, a first line that is not the header's form, and the owner's own words that merely hold the header later: unchanged.
  expect(telegramOwnerWords(words)).toBe(words);
  expect(telegramOwnerWords(`[message_id x]\n${words}`)).toBe(`[message_id x]\n${words}`);
  expect(telegramOwnerWords(`这个 [message_id 5] 是什么`)).toBe(`这个 [message_id 5] 是什么`);
  expect(telegramOwnerWords(`第一行\n[message_id 5]\n第三行`)).toBe(`第一行\n[message_id 5]\n第三行`);
  // A tap input behind the header loses only the header.
  const tap = telegramTapInput("OK", 9);
  expect(telegramOwnerWords([telegramMessageLine(9), tap].join("\n"))).toBe(tap);
});
