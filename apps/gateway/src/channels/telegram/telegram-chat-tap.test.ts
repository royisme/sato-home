// Purpose: a tap on a button the agent made (k-chan-1, `channels/telegram/telegram-chat.ts` `onTap`): one owner turn in
// intake's queue for the Telegram conversation (k-coord-1), with the label read from the tapped message's
// keyboard, over the fakes in `test/fixtures/telegram-chat.ts`. Caller: `bun test`.

import { expect, test } from "bun:test";
import { telegramTapInput } from "./telegram-tags";
import { CHAT, OWNER_INPUT_AT, chatOver, message, settle } from "../../../test/fixtures/telegram-chat";
import type { TgCallback } from "./telegram-poll";

const markdown = { markdown: true } as const;
const tap = (over: Partial<TgCallback> = {}): TgCallback => ({
  id: "cb-1",
  chatId: CHAT,
  fromId: CHAT,
  messageId: 500,
  data: "ag:0:1",
  keyboard: [[{ text: "Yes", callback_data: "ag:0:0" }, { text: "No", callback_data: "ag:0:1" }]],
  ...over,
});

// Purpose: a tap on an agent-made button becomes one owner turn with the tap tag through the chat queue.
test("a tap on an agent-made button becomes one owner turn with the tap tag through the chat queue", async () => {
  const h = chatOver();
  try {
    // A typed turn is running: the tap is answered at once but its turn waits behind it.
    h.chat.onMessage(message());
    await settle();
    await h.chat.onTap(tap());
    await settle();
    expect(h.api.calls.filter((call) => call.method === "answerCallbackQuery")).toEqual([
      { method: "answerCallbackQuery", params: { callback_query_id: "cb-1" } },
    ]);
    expect(h.script.inputs).toEqual(["[message_id 77]\n任务怎么样了？"]);

    await h.script.resolve("在做了。");
    await h.script.resolve("好的，选了 No。");
    await h.chat.idle();
    expect(h.script.inputs[1]).toBe(telegramTapInput("No", 500));
    // The reply is threaded on the tapped message, and the tap counts as the owner's input.
    expect(h.telegram.sends).toEqual([
      { text: "在做了。", options: { ...markdown, replyTo: 77 } },
      { text: "好的，选了 No。", options: { ...markdown, replyTo: 500 } },
    ]);
    expect(h.ownerInputs).toEqual([OWNER_INPUT_AT, OWNER_INPUT_AT]);

    // A tap whose data is not the button at that place starts no turn.
    await h.chat.onTap(tap({ id: "cb-2", data: "ag:0:5" }));
    await h.chat.onTap(tap({ id: "cb-3", data: "ag:0:0", keyboard: [[{ text: "Yes", callback_data: "ap:x" }]] }));
    await h.chat.idle();
    expect(h.script.inputs).toHaveLength(2);
    expect(h.stages.filter((stage) => stage.stage === "telegram_tap_unknown")).toHaveLength(2);
  } finally {
    await h.chat.idle();
  }
});
