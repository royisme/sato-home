# Code standard

Read by: every worker before its first edit in the gateway or the scripts, and every reviewer before a verdict (the checklist is section 7). Product and design rules come first: [../core/product.md](../core/product.md). Where things are: [architecture.md](architecture.md), [interfaces.md](interfaces.md). Commands: [tools.md](tools.md).

Rules a program enforces are not written here: `bun run check` (`scripts/check-standards.ts`, `check-changes.ts`, `check-public.ts`, `check-file-size.ts`, the `gen-*-doc --check` steps, `tsc`, the test preload) names each broken rule and its reason. Removed from this page for that reason: S1, S2, S9, T2, T4, T10, Z1, D2, E4. Marks below: **[tool]** partly enforced (named); **[lint-able]** a linter could; **[review]** only a reviewer can check it. Paths that start with a directory of `apps/gateway/src/` are relative to it. Line numbers drift: find a cited line with `rg`. Each rule gives its reason; where a case is not covered, follow the reason.

## 1. TypeScript style

The base is `docs/shared/conventions.md` "Code style": one function unless the parts are reusable, `const`, early return and no `else` after it, `map`/`filter`/`flatMap` over loops, inline a value used once, no single-use helper extracted in advance, no unnecessary destructuring, inferred types except on exports. `apps/webui` follows `docs/web-rules.md`. homeAgent adds:

- S3. Import a name under its own name; alias it only when two names collide (`voice/tts-provider.ts:9-11`), so `rg` finds every use. [review; type-position `import(...)` is checked]
- S4. A cast (`as T`) only at a boundary, next to the code that validated or received the value. [review; `as unknown as` needs a `// boundary:` comment, checked]
- S5. The file header comment says what the module owns, who calls it and which seams a test may replace, so a reader knows this without reading the body. A comment says why, not what; the item id goes in the comment that explains a decision. `ops/log.ts:1-11` [review]
- S6. Comments, commit messages and documents are in English, so every reader and model shares one language. Text the product shows or speaks in Chinese stays verbatim, and so does an owner quote given as a rule's reason, because a translation loses what the owner meant. [review]
- S7. A constant with a meaning has a name and a one-line doc comment; a regex states what it must not match, because the non-match is where a regex breaks. `agent/memory.ts:40-41`, `agent/memory.ts:74-79` [review]
- S8. One definition per concept: import a helper or a type from its one module, because two copies drift. Open breach, do not copy: `Stage` is declared in `ops/log.ts:33`, `agent/memory.ts:270` and `agent/persona.ts:34`. [review]
- S10. `prefer-const` and no `else` after `return` hold for new code. [lint-able: `prefer-const`, `no-else-return`]
- S11. Fixed text the host shows or speaks is a key in the i18n catalog, read through the channel's table ([architecture.md](architecture.md) section 4, `docs/conventions.md`), never inline, so a model can fill a new locale from the catalog. [tool: the catalog parity test, `i18n/catalog.test.ts`] [review]

## 2. Data at boundaries

Config
- D1. Every persisted setting is in the one zod schema with `.describe()` and a `configMeta` row; keys live in `env.json`, never in the config (K12). [tool: `gen-config-doc.ts --check`]
- D3. Read a setting that can change at run time through `liveConfig.current`, not a value captured at import, because the owner changes settings while the gateway runs. `config/store.ts:118` [review]

Database
- D4. All SQLite access goes through the one adapter, so a host write and a pi-durable transaction never overtake each other. `db/open.ts:6-9` [review]
- D5. A change to an `ha_*` table appends one entry to `MIGRATIONS` with the next version and a comment naming the item, and leaves every applied entry as it is. This is the one exception to "nothing has shipped" (P8): the database holds real data. `db/migrations.ts:4` [review]

Secrets
- D6. K12 holds in code: no key reaches a log, a prompt record, a test or a commit. A tracked file names no real home path, email or key, because the repository is to become public. [tool: `scripts/check-public.ts` for tracked files] [review]
- D7. Scrub before write: text written to any file under the home passes `scrubSecrets(text, envSecretValues(...))` first, because those files are read back into prompts and logs. `ops/prompt-record.ts:21-22`, `ops/log.ts:177-181` [review]
- D8. Never scrub a value the host made and later reads as a name: compute a hash, an id or a file name after scrubbing and write it outside the scrubbed text, because a long random run, or a long run after a word such as key, is removed (`agent/memory.ts:106-115`) while a hash, an id and a file name stay. `ops/prompt-record.ts:39` (hash), `ops/log.ts:168-171` (task id) [review]
- D9. A scrubber or scanner change has two tests, a secret that must go and an ordinary value that must stay, because a scrubber fails both ways: a leak, or a broken name (D8). [review]
- D10. A file that can hold owner text is created with mode `0o600` in a `0o700` directory; replace a whole file with `writeAtomic`, so a crash never leaves half a file. `ops/prompt-record.ts:25-30`, `config/store.ts:25` [review]

External payloads
- D11. A parser of a provider or wire payload runs inside the `try` of its boundary; a shape it does not know becomes a named fallback, never a throw into the caller, because providers change payloads without notice. `agent/prompt-record.ts:61-67` [review]
- D12. Validate an unknown value once, at the boundary that owns it (owner input, model output, network, file or database read); pass typed values inward and trust them, because a second check hides which boundary owns the value. `channels/page/client-messages.ts:31-37`, `config/store.ts:52` [review]
- D13. Transform text in a fixed order: clean the whole text first, then split or chunk it. A step that needs context runs before a step that removes context. `voice/cascade-provider.ts:143` [review]
- D14. A regex that rewrites text has a test with ordinary text that must come back unchanged (Chinese, numbers, code, a URL, a file name), because that is the text such a regex breaks unnoticed. `voice/speakable.test.ts` [review]

## 3. Errors and observation

- E1. Log through `createStageLog("<dir>/<file>.ts")`: one line per event, a snake_case stage name and a flat fields object, so one search finds every line of a stage. `ops/log.ts:43`, `ops/prompt-record.ts:16` [review]
- E2. Fields are names, ids and numbers; log a length, not the text. A key, owner text, a prompt or a page's content never goes into a field, because logs are kept and read (K12). `agent/recent-notes.ts:108` [review]
- E3. Recording never fails the main path: the whole body of a logger, recorder or metric is inside one `try`, and its `catch` writes one stage line or a comment saying why it is empty. `ops/prompt-record.ts:20`, `ops/prompt-record.ts:55-57`, `ops/log.ts:184-186` [lint-able: `no-empty` for the comment] [review]
- E5. `try`/`catch` only at a boundary that must not fail its caller (a provider call, a file or network read, a guard reading its input, observation). Elsewhere let the error reach the turn, so the owner hears the real reason (K11). [review]
- E6. A failure the owner sees gives the real reason in a line from the channel's table (K10-K11). [review]
- E7. Every promise is awaited or has a catch that logs the reason, because a lost rejection is a failure nobody sees. [lint-able: `@typescript-eslint/no-floating-promises`]
- E8. Async work that can be overtaken (a newer turn, barge-in, a restart) checks a token or generation before it writes. [review]

## 4. Tests

- T1. A test checks a seam: the tool is listed, the description matches the return, the input reaches the turn, the guard refuses. It proves the precondition for a behaviour, not the behaviour. [review]
- T3. A test never calls a model or the network, because those runs are slow, cost quota and do not repeat; fakes are injected through the module's own seams (clock, git, home, env values). `ops/log.ts:9-11`, `ops/log.ts:141-147` [review]
- T5. The preload does not cover the workspace: `workspaceRoot()` falls back to a directory under the real home (`config.ts:33`). Pass the workspace root explicitly; build a test's write path from a temp directory, never from `homedir()` or `process.env.HOME`. `apps/gateway/test/env-store.test.ts:70` [lint-able: `no-restricted-imports` of `homedir`, `no-restricted-properties` for `process.env.HOME` in `*.test.ts`]
- T6. Code that writes takes its directory as a parameter with the real default, so a test passes a temp directory. `ops/prompt-record.ts:19`, `agent/prompt-record.ts:55` [review]
- T7. Cover the dangerous direction first: for a guard the wider-than-allowed input (G6); for a scrubber the value that must stay (D9); for a text cleaner the ordinary text (D14); for a parser the malformed payload (D11). [review]
- T8. Test the real implementation; do not copy its logic into the test. A test that passes when the code under test is deleted is not a test. [review]
- T9. No end-to-end test of model behaviour unless the owner asks; a scenario run is not a test ([../core/product.md](../core/product.md) section 5). [review]
- T11. Tests sit next to the source as `<name>.test.ts`; tests that cross modules, fixtures and the preload are in `apps/gateway/test/`. [review]
- T12. A fake of a library call answers the way the library does, for the case under test too (abort, error, empty), because a fake that answers otherwise passes code that the real library breaks. Read the library's source in `node_modules` and name it in a comment beside the fake. Incident: k-think-1's abort test faked `completeSimple` rejecting on abort; the real pi-ai resolves with `stopReason: "aborted"`, so the test passed code that never saw an abort. Right: `owner-turn.test.ts:235-237`. [review]
- T13. A factory's tests include one that builds it with its own defaults, for each default that is safe to run in a test (no model, no network, no write outside a temp directory, T3-T5), because the defaults are what production runs and a test that always injects never runs them. Incident: k-img-1, an unbound `crypto.randomUUID` default (`agent/image-refs.ts:17`) broke every Telegram photo, and every test injected an id. [review]

## 5. Size and structure

- Z2. Split by responsibility before the limit, not by cutting a file in two at a line. A file within 20 lines of the limit is split in the commit that would grow it (`wc -l` shows it). [review]
- Z3. A module owns one concern, names it in its header, and its file name is that concern (`telegram-cards.ts`, `write-grant.ts`). It lives in the directory of [architecture.md](architecture.md) section 1. [review]
- Z4. Wiring stays in `run.ts` (an index) and its stages under `wiring/`, and in `voice-loop.ts`; a module exports a `create…` function that takes its dependencies and returns its tools or actions, so a test builds it alone. `agent/reminder-tools.ts:9`, `agent/memory.ts:287` [review]

## 6. Work hygiene

- W1. Work only on a signed item (seam, defect or removal, P1); a worker implements the spec as written. [tool: `scripts/tasks`]
- W2. Read every file you will touch in full before the first edit, because an edit to a half-read file breaks what you did not see. [review]
- W3. A change a user could notice adds `changes/<item>.md` saying what the owner gets (prefix checked by `scripts/check-changes.ts`). `CHANGELOG.md` is generated at release: never edit it by hand or commit it with an item. [review]
- W4. Commits: `type(scope): summary (item-id)`; types `feat`, `fix`, `docs`, `chore`, `refactor`, `test`, `revert`, `perf` (`.githooks/commit-msg` enforces this form; it also accepts `status:`, `changes:`, `merge:`, `merge <id>`, `Merge ...`, `Revert ...`); the scope is the directory. Example: `fix(ops): a prompt payload of an unexpected shape never fails the request (k-prompt-1)`. [review]
- W5. Stage files by name, never `git add -A` or `git add .`. Run `ls -l` on a path before a command writes, moves or adds it, because several files under `docs/` and at the root are symlinks and a write through one was lost twice. [review]
- W6. Never push: a push publishes, and only the owner publishes. [review; a local `pre-push` hook refuses it where installed]
- W7. Install nothing, and add or upgrade no dependency, unless the item names it. Gateway dependencies are pinned to an exact version, because pi-durable is experimental and changes its API between releases. `package.json:17-25` [review]
- W8. Start no gateway and no long-lived server, because a second gateway takes the owner's Telegram messages ([tools.md](tools.md) section 4). [review]
- W9. `bun run check` passes before hand-over. The report gives the raw last lines of the check, what was not run and why, and the open questions; "passed" without output is a claim, not evidence. [tool: `bun run check`] [review]
- W10. A review blocks only a defect that breaks the function and that real input or real state can trigger: the blocker names a trigger that ordinary use, timing or a network event reaches in the expected deployment. A finding that needs crafted input, a hand-edited file or a boot state the real run disproves, and every other edge finding, becomes a GitHub issue (W10a). A secret leak through an ordinary failure still blocks. Owner: "不要过度的设计，要先接收不完美" (2026-11-12). [review]
- W10a. A finding that does not block is a GitHub issue of this repository. The lead creates it after the review is recorded; a worker and a reviewer write none (the review report keeps its "issues" part). One issue per finding: `gh issue create --label fix|watch --title "<item id>: <one line>"` (`fix`: a real input or state reaches it; `watch`: fix only if seen, the body says what to look for); the body gives `path:line`, the trigger and the review report path. The lead closes an issue when a later item fixes it (`Closes #n`). [review]

## 7. Review checklist

The review report answers every question with yes, no or n/a, and gives `path:line` for every no. A no blocks only by the W10 test (a trigger that real use reaches; otherwise a GitHub issue, W10a), and a secret leak through an ordinary failure always blocks. Within that test, a no in 1-12 blocks; a no in 13-24 blocks only if it breaks the function, otherwise it becomes a GitHub issue (W10a). A statement in the report about the running system cites the live config, the database or a log line (P14).

Kernel line
1. Does the change leave every content decision (words, steps, order, sources, reply structure) to the model? (K1-K2)
2. Is every new or changed prompt sentence a fact or an enforced contract, with no step taught? (K3, K6)
3. Does every tool description state only what the tool does, takes and returns, and match the real return? (K4-K5)
4. Is every rule the host must guarantee enforced in code, with no prompt sentence standing in for it? (P11, P13)

Guards
5. Does every guard path end in ask or deny when its input or its own configuration cannot be read? (G1-G2)
6. Does every boundary value have one meaning, separate from the base of relative paths? (G9-G10)
7. Is there a test for the wider-than-allowed case of every guard the change touches? (G6)
8. Is no guard widened, and no hard stop or approval changed, outside a signed item that names it? (G8)

Data
9. Can no key or owner secret reach a log, a prompt record, a test or a tracked file? (D6-D7)
10. Is every value used as a key, id or file name computed after scrubbing and left unscrubbed? (D8)
11. Does a table change append a migration, and does every other shape change move all readers in the same commit? (D5, P8)
12. Can no test write outside a temp directory, including the workspace root? (T4-T6)

Boundaries and observation
13. Is every unknown value validated once at its boundary, with the parser inside the boundary's `try`? (D11-D12)
14. Is text cleaned before it is split, and does every rewriting regex have an ordinary-text test? (D13-D14)
15. Can no logging, recording or metric code fail the path it observes? (E3)
16. Do stage lines carry only names, ids and numbers? (E1-E2, E4)
17. Is every promise awaited or caught, and every overtakable write tokened? (E7-E8)

Tests, style, size
18. Does each test file state its purpose in its first line, call no model and no network, and test the real implementation, with fakes that answer as the library does and the factory's safe defaults run once? (T2-T3, T8, T12-T13)
19. Does the dangerous direction have a test? (T7)
20. Is the config schema change described, given metadata, and `docs/config.md` regenerated? (D1-D2)
21. Is every new part named with a real caller, with no speculative option, flag or abstraction? (P7)
22. Does each touched file stay under 500 lines by a split along responsibility, in the right directory, with imports pointing down? (Z1-Z3, M1-M2)
23. Does the change follow section 1 and, for `apps/webui`, `docs/web-rules.md`? (S1-S11)
24. Are `changes/<item>.md`, the commit name, staging by name and the raw `bun run check` output all present? (W3-W5, W9)
