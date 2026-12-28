// The bots routes' shapes and answer checks (k-botform-1, k-botstore-1, k-chatmodel-1), split out of `api.ts`
// so the API module stays one concern under the size limit: the types of `GET /api/bots` and of a bot write, and
// the validators of their answers from `apps/gateway/src/channels/page/bots.ts`.
//
// Callers: `api.ts` (`listBots`, the bot writes, `setMainModel`), which re-exports the types for the screens.
import { type Fields, isObject, isString, isStrings } from "./api-validate";
import { isBotAvatarSummary } from "./avatar/api";
import type { BotAvatarSummary } from "./avatar/types";

/** One bot as `GET /api/bots` gives it (k-botstore-1): `spaces` are the names of the threads it is in. */
export type Bot = {
  name: string;
  model?: string;
  thinking?: string;
  text: string;
  version: string;
  spaces: string[];
  avatar?: BotAvatarSummary;
};

/** One space as `GET /api/bots` gives it: its members, its model override (k-chatmodel-1) and the version of its thread file. */
export type BotSpace = { conv: string; name: string; members: string[]; model?: string; version: string };

/** `GET /api/bots`: the bots by name, the spaces in list order, the main session's model, and the models and levels to pick. */
export type BotsList = { bots: Bot[]; spaces: BotSpace[]; main?: string; models: string[]; thinking: string[] };

/** `PUT /api/main-model`: switched now, pending until the turn in flight ends, or already that model. */
export type MainSwitch = "switched" | "pending" | "same";

/** The results `PUT /api/main-model` can answer. */
export const MAIN_SWITCHES: readonly string[] = ["switched", "pending", "same"];

/** What a bot's file holds besides its name; a model or a level left out is a file with no such line. */
export type BotFields = { model?: string; thinking?: string; text: string };

const isBot = (value: unknown): value is Bot =>
  isObject(value) &&
  isString(value.name) &&
  (value.model === undefined || isString(value.model)) &&
  (value.thinking === undefined || isString(value.thinking)) &&
  isString(value.text) &&
  isString(value.version) &&
  isStrings(value.spaces) &&
  (value.avatar === undefined || isBotAvatarSummary(value.avatar));
const isBotSpace = (value: unknown): value is BotSpace =>
  isObject(value) &&
  isString(value.conv) &&
  isString(value.name) &&
  isStrings(value.members) &&
  (value.model === undefined || isString(value.model)) &&
  isString(value.version);
export const isBotsList = (value: unknown): value is BotsList =>
  isObject(value) &&
  Array.isArray(value.bots) &&
  value.bots.every(isBot) &&
  Array.isArray(value.spaces) &&
  value.spaces.every(isBotSpace) &&
  (value.main === undefined || isString(value.main)) &&
  isStrings(value.models) &&
  isStrings(value.thinking);

/** The body of a bot write: a model or a level only when given. */
export const fieldsBody = (fields: BotFields): Fields => ({
  ...(fields.model === undefined ? {} : { model: fields.model }),
  ...(fields.thinking === undefined ? {} : { thinking: fields.thinking }),
  text: fields.text,
});
