// k-models-control-1: Telegram /model switches self (a pick and Follow main), the web search engine and grounding
// model, the thinking level of the controller, self and the mouth, and the judge's Off; the reviewer chain stays
// read-only. A fake Telegram server and a real config store in a temporary HOMEAGENT_HOME; no model, no mock.module.
// Caller: `bun test`.
import { afterEach, expect, test } from "bun:test";
import { startFakeTelegram } from "../../../test/fixtures/fake-telegram";
import { storeRig } from "../../../test/model-store-rig";
import { createTelegramApi } from "./telegram-api";
import { MODEL_CONTROL_LINES } from "./telegram-card-lines";
import { MODEL_LINES } from "./telegram-lines";
import { CALLBACK_LIMIT_BYTES, createModelPicker, modelMainScreen, modelProviderScreen } from "./telegram-model";

type Button = { text: string; callback_data: string };
const tap = (data: string) => ({ id: "cb", chatId: 42, fromId: 42, messageId: 7, data });
const flat = (markup: unknown): Button[] => (markup as { inline_keyboard: Button[][] }).inline_keyboard.flat();

const cleanups: (() => void)[] = [];
afterEach(() => { for (const clean of cleanups.splice(0)) clean(); });

function setup() {
  const t = storeRig();
  const server = startFakeTelegram();
  cleanups.push(() => { server.stop(); t.clean(); });
  const picker = createModelPicker({
    api: createTelegramApi({ token: "123:T", baseUrl: server.baseUrl }), choice: t.choice, controls: true, language: () => "en",
    stages: () => ({ self: t.choice.strong(), reviewer: t.read().reviewer.models, search: "auto · gemini", since: 0, calls: [], time: String, label: (conv) => conv }),
  });
  const last = () => server.calls.filter((call) => call.method === "editMessageText").at(-1)!.body as { text: string; reply_markup: unknown };
  const toast = () => server.calls.filter((call) => call.method === "answerCallbackQuery").at(-1)!.body.text as string | undefined;
  return { t, picker, last, toast };
}

test("the main screen with controls shows the thinking line and the self, web search and thinking buttons; reviewer has none", async () => {
  const { picker } = setup();
  const main = await picker.show() as { text: string; replyMarkup: unknown };
  expect(main.text).toContain("Thinking: Controller Minimal · Self Minimal · Small voice model Low");
  expect(main.text).toContain("Not switched here\nSelf: Follows the controller\nReviewer:");
  const data = flat(main.replyMarkup).map((button) => button.callback_data);
  expect(data).toEqual(expect.arrayContaining(["m:self", "m:search", "m:think"]));
  expect(data.some((item) => item.includes("reviewer") || item.startsWith("m:r"))).toBe(false);
});

test("self: a model pick saves controller.strong, and Follow main clears it", async () => {
  const { t, picker, last, toast } = setup();
  await picker.onCallback(tap("m:self"));
  expect(last().text).toBe(MODEL_CONTROL_LINES.en.selfScreen("Follows the controller"));
  expect(flat(last().reply_markup)[0]).toEqual({ text: "✓ Follow main", callback_data: "m:self:f" });
  await picker.onCallback(tap("m:self:r0"));
  expect(last().text).toBe(MODEL_CONTROL_LINES.en.selfModels("google"));
  await picker.onCallback(tap("m:self:r0:1"));
  expect(t.read().controller.strong).toEqual({ provider: "google", model: "gemini-3.5-flash", thinking: "minimal" });
  expect(toast()).toBe(MODEL_LINES.en.switched("gemini-3.5-flash"));
  expect(last().text).toContain("Self: google/gemini-3.5-flash");
  await picker.onCallback(tap("m:self"));
  expect(flat(last().reply_markup)[0]).toEqual({ text: "Follow main", callback_data: "m:self:f" });
  await picker.onCallback(tap("m:self:f"));
  expect(t.read().controller.strong).toBeUndefined();
  expect(toast()).toBe(MODEL_CONTROL_LINES.en.followingMain);
  await picker.onCallback(tap("m:self:r9:0"));
  expect(toast()).toBe(MODEL_LINES.en.expired);
});

test("search: the engine and the grounding model are saved, and Default clears the model", async () => {
  const { t, picker, last } = setup();
  await picker.onCallback(tap("m:search"));
  const buttons = flat(last().reply_markup);
  expect(buttons.find((button) => button.callback_data === "m:search:e0")!.text).toBe("✓ auto");
  await picker.onCallback(tap("m:search:e1"));
  expect(t.read().webSearch.engine).toBe("tavily");
  expect(flat(last().reply_markup).find((button) => button.callback_data === "m:search:e1")!.text).toBe("✓ tavily");
  await picker.onCallback(tap("m:search:m2"));
  expect(t.read().webSearch.model).toBe("gemini-3.5-flash");
  await picker.onCallback(tap("m:search:m0"));
  expect(t.read().webSearch.model).toBe("");
});

test("thinking: controller, self and mouth levels are switched from one row of five", async () => {
  const { t, picker, last } = setup();
  await picker.onCallback(tap("m:think"));
  expect(flat(last().reply_markup).map((button) => button.callback_data).slice(0, 3)).toEqual(["m:think:controller", "m:think:self", "m:think:mouth"]);
  await picker.onCallback(tap("m:think:controller"));
  const row = (last().reply_markup as { inline_keyboard: Button[][] }).inline_keyboard[0]!;
  expect(row.map((button) => button.text)).toEqual(["Off", "✓ Minimal", "Low", "Medium", "High"]);
  await picker.onCallback(tap("m:think:controller:high"));
  expect(t.read().controller.llm.thinking).toBe("high");
  await picker.onCallback(tap("m:think:self:medium"));
  expect(t.read().controller.strong?.thinking).toBe("medium");
  await picker.onCallback(tap("m:think:mouth:off"));
  expect(t.read().controller.mouth.thinking).toBe("off");
});

test("judge: the provider screen has Off, and tapping it saves off", async () => {
  const { t, picker, toast } = setup();
  const screen = modelProviderScreen(t.choice, "en", "j");
  expect(flat(screen.replyMarkup)).toContainEqual({ text: "Off", callback_data: "m:j:off" });
  await picker.onCallback(tap("m:j:off"));
  expect(t.read().controller.judge.model).toBe("off");
  expect(toast()).toBe(MODEL_LINES.en.switched("Off"));
  expect(flat(modelProviderScreen(t.choice, "zh", "j").replyMarkup)).toContainEqual({ text: "✓ 关闭", callback_data: "m:j:off" });
});

test("every new callback fits Telegram's 64 bytes, and the plain main screen keeps its old buttons", async () => {
  const { t, picker, last } = setup();
  const seen: Button[] = [];
  for (const data of ["m:self", "m:self:r0", "m:search", "m:think", "m:think:controller"]) {
    await picker.onCallback(tap(data));
    seen.push(...flat(last().reply_markup));
  }
  for (const button of seen) expect(Buffer.byteLength(button.callback_data)).toBeLessThanOrEqual(CALLBACK_LIMIT_BYTES);
  expect(flat(modelMainScreen(t.choice, "en").replyMarkup).some((button) => button.callback_data === "m:self")).toBe(false);
});
