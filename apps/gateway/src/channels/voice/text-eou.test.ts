// Checks the in-process text end-of-turn seam on the real model files, with no mocks: the Qwen2
// tokenizer gives the Hugging Face ids, LiveKit's chat text is built the same way, the real ONNX model
// separates complete from cut-off turns at the default threshold, system prompts never reach it, and a
// missing model leaves the room on VAD alone. The model tests are skipped where the files are absent.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { asLanguageCode, llm } from "@livekit/agents";
import { formatTurnsForEou, loadQwen2Tokenizer, normalizeTurnText, type EouTurn } from "./qwen2-bpe";
import { DEFAULT_TEXT_EOU_THRESHOLD, loadTextEou, loadTextEouIfAvailable, resolveTextEouPaths } from "./text-eou";

type Role = EouTurn["role"];
type Case = [id: string, complete: 0 | 1, turns: [Role, string][]];

// Labelled turns (zh, en, fr, zh-en mix, multi-turn) from a phone-call fixture.
const CASES: Case[] = [
  ["zh_comp_1", 1, [["user","帮我查一下明天上海的天气怎么样"]]],
  ["zh_comp_2", 1, [["user","好的那明天上午十点我们准时开会"]]],
  ["zh_comp_3", 1, [["user","不用了谢谢你先这样吧"]]],
  ["zh_comp_short", 1, [["user","可以没问题"]]],
  ["zh_inc_phone", 0, [["user","我的电话号码是一三八零零幺三"]]],
  ["zh_inc_because", 0, [["user","我觉得这个方案有点问题主要是因为"]]],
  ["zh_inc_cut1", 0, [["user","明天上午十点我们开个短会把本地语音服务的"]]],
  ["zh_inc_cut2", 0, [["user","这次回去我打算带两件轻便的外套万一"]]],
  ["zh_en_mix_comp", 1, [["user","我已经把 Qwen3 TTS 部署在本地 Mac 上了现在延迟也很低"]]],
  ["zh_en_mix_inc", 0, [["user","我已经把 Qwen3 TTS 部署在本地 Mac 上了然后"]]],
  ["en_comp_1", 1, [["user","Could you check the server status before we deploy the update"]]],
  ["en_comp_2", 1, [["user","Sure that sounds good to me"]]],
  ["en_inc_phone", 0, [["user","My phone number is five five five um"]]],
  ["en_inc_cut1", 0, [["user","I was thinking we could maybe reschedule"]]],
  ["fr_comp_1", 1, [["user","Bonjour pouvez-vous vérifier mon rendez-vous de demain"]]],
  ["fr_inc_cut1", 0, [["user","Je pensais qu'on pourrait peut-être déplacer"]]],
  ["ctx_zh_num_comp", 1, [["assistant","请问你们一共有几位客人"],["user","三位"]]],
  ["ctx_zh_phone_inc", 0, [["assistant","请问您的手机号码是多少"],["user","一三八"]]],
  ["ctx_zh_phone_comp", 1, [["assistant","请问您的手机号码是多少"],["user","一三八零零一三八零零零"]]],
  ["ctx_zh_hesitate", 0, [["assistant","您想预约周几的会议室"],["user","嗯让我想想好像是"]]],
  ["ctx_en_short_comp", 1, [["assistant","How many tickets would you like to book"],["user","Two"]]],
  ["ctx_en_card_inc", 0, [["assistant","What is your confirmation number"],["user","Four two"]]],
];

// Hugging Face `tokenizers` ids of the formatted text of some of those cases (same fixture).
const REFERENCE_IDS: [string, number[]][] = [
  ["zh_comp_1", [151644,872,198,108965,32876,100158,104807,100633,9370,104307,104472]],
  ["zh_en_mix_comp", [151644,872,198,108660,99360,2804,16948,18,98540,18137,225,101,100463,18493,104603,8978,64118,34187,99601,112881,104526,99285]],
  ["en_inc_cut1", [151644,872,198,72,572,7274,582,1410,7196,592,8796]],
  ["fr_inc_cut1", [151644,872,198,3756,22601,2782,922,53286,91115,24666,84715,7439,90212]],
  ["ctx_zh_phone_inc", [151644,77091,198,109194,101214,75355,16476,111558,151645,198,151644,872,198,14777,44991,99568]],
  ["ctx_en_card_inc", [151644,77091,198,12555,374,697,19539,1372,151645,198,151644,872,198,34024,1378]],
];

/** The fixture itself, used for every case when HOMEAGENT_TEST_EOU_FIXTURE names it. */
const FIXTURE = process.env.HOMEAGENT_TEST_EOU_FIXTURE ?? "";

const turnsOf = (c: Case): EouTurn[] => c[2].map(([role, content]) => ({ role, content }));
const caseById = (id: string) => CASES.find((c) => c[0] === id) ?? [id, 0, []];
const paths = resolveTextEouPaths();

describe("LiveKit chat text", () => {
  test("normalization drops punctuation but keeps apostrophes and hyphens", () => {
    expect(normalizeTurnText("  Hello, World!  Je pensais qu'on — peut-être…  ")).toBe("hello world je pensais qu'on peut-être");
    expect(normalizeTurnText("帮我查一下，明天的天气？")).toBe("帮我查一下明天的天气");
    expect(normalizeTurnText("Qwen3 TTS 1.5")).toBe("qwen3 tts 15");
  });

  test("keeps the last six turns, joins same-role turns and drops the final im_end", () => {
    const turns: EouTurn[] = [
      { role: "user", content: "old" },
      ...Array.from({ length: 4 }, (_, i): EouTurn => ({ role: i % 2 ? "user" : "assistant", content: `T${i}` })),
      { role: "user", content: "One," },
      { role: "user", content: "two" },
    ];
    expect(formatTurnsForEou(turns)).toBe(
      "<|im_start|>assistant\nt0<|im_end|>\n<|im_start|>user\nt1<|im_end|>\n<|im_start|>assistant\nt2<|im_end|>\n<|im_start|>user\nt3 one two",
    );
  });
});

describe.skipIf(paths === undefined)("real model files", () => {
  test("the tokenizer gives the Hugging Face ids", () => {
    const tokenizer = loadQwen2Tokenizer(paths?.tokenizerPath ?? "");
    const embedded = REFERENCE_IDS.map(([id, ids]) => [tokenizer.encode(formatTurnsForEou(turnsOf(caseById(id)))), ids]);
    const fixture = existsSync(FIXTURE)
      ? readFileSync(FIXTURE, "utf8").trim().split("\n").map((line) => {
          const row = JSON.parse(line) as { turns: EouTurn[]; ids: number[] };
          return [tokenizer.encode(formatTurnsForEou(row.turns)), row.ids];
        })
      : [];
    for (const [got, want] of [...embedded, ...fixture]) expect(got).toEqual(want);
    expect(tokenizer.encode("<|im_start|>user\n")).toEqual([151644, 872, 198]);
  });

  test("the ONNX model separates complete and cut-off turns at the default threshold", async () => {
    const detector = await loadTextEou();
    const times: number[] = [];
    const wrong: string[] = [];
    for (const c of CASES) {
      const chat = llm.ChatContext.empty();
      for (const turn of turnsOf(c)) chat.addMessage(turn);
      const started = performance.now();
      const prob = await detector.predictEndOfTurn(chat);
      times.push(performance.now() - started);
      if ((prob >= DEFAULT_TEXT_EOU_THRESHOLD ? 1 : 0) !== c[1]) wrong.push(`${c[0]} ${prob.toFixed(4)}`);
    }
    expect(wrong).toEqual([]);
    expect(times.sort((a, b) => a - b)[times.length >> 1]).toBeLessThan(100);
    expect(await detector.unlikelyThreshold()).toBe(DEFAULT_TEXT_EOU_THRESHOLD);
    expect(await Promise.all(["zh-CN", "und", "fr", "sw"].map((code) => detector.supportsLanguage(asLanguageCode(code))))).toEqual([true, true, true, false]);
    expect(await detector.unlikelyThreshold(asLanguageCode("sw"))).toBeUndefined();
  });

  test("system and developer prompts never reach the model, and empty text ends the turn", async () => {
    const detector = await loadTextEou();
    const userOnly = llm.ChatContext.empty();
    userOnly.addMessage({ role: "user", content: "我觉得这个方案有点问题主要是因为" });
    const withPrompts = llm.ChatContext.empty();
    withPrompts.addMessage({ role: "system", content: "You are a helpful assistant. Answer briefly." });
    withPrompts.addMessage({ role: "developer", content: "Always finish the sentence." });
    withPrompts.addMessage({ role: "user", content: "我觉得这个方案有点问题主要是因为" });
    expect(await detector.predictEndOfTurn(withPrompts)).toBe(await detector.predictEndOfTurn(userOnly));
    const onlyPunctuation = llm.ChatContext.empty();
    onlyPunctuation.addMessage({ role: "system", content: "prompt" });
    onlyPunctuation.addMessage({ role: "user", content: "……" });
    expect(await detector.predictEndOfTurn(onlyPunctuation)).toBe(1);
  });
});

describe("missing model", () => {
  test("an explicit directory without the files does not fall back, and the room keeps VAD alone", async () => {
    const missing = "/nonexistent/text-eou-model";
    expect(resolveTextEouPaths(missing)).toBeUndefined();
    expect(resolveTextEouPaths(undefined, {}, "/nonexistent-home")).toBeUndefined();
    const stages: [string, Record<string, unknown>][] = [];
    expect(await loadTextEouIfAvailable({ modelDir: missing }, (stage, fields) => stages.push([stage, fields ?? {}]))).toBeUndefined();
    expect(stages).toEqual([["text_eou_off", { reason: "model_missing" }]]);
    expect(loadTextEou({ modelDir: missing })).rejects.toThrow("not found");
  });
});
