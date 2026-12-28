// The providers routes' answer checks (k-provform-1), split out of `api.ts` so the API module stays one
// concern under the size limit: each validator accepts one answer of `apps/gateway/src/channels/page/providers.ts`.
//
// Callers: `api.ts` (`listProviders`, the provider writes and `testProvider`).
import { isNumber, isObject, isString, isStrings } from "./api-validate";
import type { Provider, ProvidersList, ProviderTest, ProviderWrite } from "./providerForm";

/** The key states a provider block can report. */
const KEY_STATES: readonly string[] = ["none", "set", "variable", "command"];
const isOptionalString = (value: unknown): boolean => value === undefined || isString(value);
const isProvider = (value: unknown): value is Provider =>
  isObject(value) &&
  isString(value.name) &&
  isOptionalString(value.api) &&
  isOptionalString(value.baseUrl) &&
  Array.isArray(value.models) &&
  value.models.every((model) => isObject(model) && isString(model.id)) &&
  isString(value.key) &&
  KEY_STATES.includes(value.key) &&
  isStrings(value.users);
export const isProvidersList = (value: unknown): value is ProvidersList =>
  isObject(value) &&
  isString(value.version) &&
  typeof value.keysPage === "boolean" &&
  Array.isArray(value.providers) &&
  value.providers.every(isProvider) &&
  isOptionalString(value.error);
export const isProviderWrite = (value: unknown): value is ProviderWrite =>
  isObject(value) && isString(value.version) && typeof value.keyDropped === "boolean";
export const isProviderTest = (value: unknown): value is ProviderTest =>
  isObject(value) &&
  typeof value.ok === "boolean" &&
  isNumber(value.status) &&
  isStrings(value.models) &&
  isOptionalString(value.error);

/** The path of one provider block's routes. */
export const providerPath = (name: string): string => `/api/providers/${encodeURIComponent(name)}`;
