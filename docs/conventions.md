# Conventions (homeAgent)

Project-specific working agreements. Generic rules live in `docs/shared/process.md` and `docs/shared/conventions.md`; this file keeps only what is specific to homeAgent.

## Owner-facing text goes into the i18n catalog

New owner-facing fixed text — anything the gateway speaks or shows as a line of its own — goes into the catalog at `apps/gateway/src/i18n/` as one flat key per language (`en.json` is the source), never inline in a module. Read it through `t(lang, key, params)` from `i18n/catalog.ts`; a parity test holds every locale to exactly en's keys and `{name}` placeholders. Adding a language means adding one locale file filled from the English one (`bun scripts/i18n-missing.ts <lang>` prints the keys it still lacks, with their English text, as JSON for a filler model) — no other code changes; the catalog discovers its languages at runtime from the `*.json` files beside it.
