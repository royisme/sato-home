// The pi gate under Node, the runtime pi runs it in (s-feat-1, r-home-1): loads the real approval extension
// with Node's own fs and path, sends it tool calls, and performs each allowed write the way pi's write
// tool does (path.resolve against the cwd, mkdir the parent, write the file), so the caller sees where
// the I/O really landed. Caller: claude/policy-home-gate.test.ts, as `node home-gate.node.mjs <json>`.
// Input: { cwd, env, calls: [{ toolName, path, force? }] }. Output: one JSON line, an outcome per call.

import { mkdirSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";

// The repo's sources import each other without the `.ts` suffix (Bun's resolution); pi's loader
// accepts that, Node's does not, so a relative specifier that does not resolve is tried with `.ts`.
registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (error) {
      if (!specifier.startsWith(".")) throw error;
      return next(`${specifier}.ts`, context);
    }
  },
});

const { cwd, env, calls } = JSON.parse(process.argv[2]);
Object.assign(process.env, env);
process.chdir(cwd);
const { default: extension } = await import("../executor/pi-approval-ext.ts");
let handler;
extension({ on: (_event, registered) => { handler = registered; } });

const outcomes = [];
for (const call of calls) {
  let asked = false;
  const refused = [];
  const blocked = await handler({ toolName: call.toolName, input: { path: call.path, content: "x" } }, {
    ui: {
      confirm: async () => { asked = true; return false; },
      notify: (message) => { if (JSON.parse(message).homeagent === "refused") refused.push(message); },
    },
  });
  const outcome = asked ? "ask" : blocked === undefined ? "allow" : "deny";
  // `force` writes whatever the gate said: the test's proof of where a write through that path lands.
  if ((outcome === "allow" || call.force === true) && call.toolName === "write") {
    const absolute = resolve(cwd, call.path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, "x");
  }
  outcomes.push({ outcome, refused: refused.length > 0 });
}
console.log(JSON.stringify(outcomes));
