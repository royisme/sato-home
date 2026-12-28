# persona/ (template)

Development template only. The running agent reads `<workspace>/persona/`, never this directory.
First start copies any missing file; an existing file is never overwritten. Plain Markdown, no secrets.
Lines like "(fill in)" are dropped by the loader.

- SOUL, IDENTITY, USER, MEMORY are loaded every turn (12000 chars total).
- USER.md: stable owner facts, dated; a changed preference supersedes the old line. Written by the dream pass; the owner may edit.
- MEMORY.md: one line per topic file in memory/: `[[slug]] - one sentence`. Written only by the dream pass. Under 4096 chars.
- memory/YYYY-MM-DD.md: daily notes, added by "remember this". Searched on demand, not loaded.
- Must sit outside every project directory a task can write to.
