// Purpose: proves pi's rules for models.json (k-provstore-2) refuse a file without repeating anything of it: a token in
// any record position (a block name, a block's or a model's header name, an override's model id) never reaches the
// refusal. Nothing calls pi, a model or the network.
import { expect, test } from "bun:test";
import { piModelsProblem } from "./pi-models-schema";

/** A letter-only token, as a key pasted where a name goes; built so no tracked file holds a key-shaped token. */
const TOKEN = ["abcdefgh", "ijklmnop", "qrstuvwx"].join("");

test("a refusal is fixed text: a token used as a record key with a value pi refuses is not in it", () => {
  const block = (over: Record<string, unknown>) => ({ api: "openai-completions", baseUrl: "https://llm.example.com/v1", models: [{ id: "m1" }], ...over });
  const files = [
    { providers: { [TOKEN]: null } },
    { providers: { custom: block({ headers: { [TOKEN]: null } }) } },
    { providers: { custom: block({ models: [{ id: "m1", headers: { [TOKEN]: null } }] }) } },
    { providers: { custom: block({ modelOverrides: { [TOKEN]: null } }) } },
  ];
  for (const file of files) {
    const problem = piModelsProblem(file);
    expect(problem).toBe("pi would refuse models.json: a value breaks pi's rules (a number, a text or a list in it)");
    expect(problem).not.toContain(TOKEN);
  }
  expect(piModelsProblem({ providers: { custom: block({ headers: { [TOKEN]: "a value" } }) } })).toBeUndefined();
});
