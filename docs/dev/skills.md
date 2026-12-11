# Skills: built-ins, bundled files, and the seeding rule

Built-in deployment skills live in two places, unified by
`src/lib/server/skills/builtinSkills.ts`: the three original inline seeds in
`adminSkills.ts` (csv-shaping, report-writing, json-shaping), and the
directory skills under `src/lib/server/skills/builtin/<name>/` — `SKILL.md`
plus bundled `scripts/`, `references/`, `assets/` files, with the upstream
`LICENSE.txt` and a `SOURCE.md` (provenance: repo URL, commit SHA, what was
changed and why) sitting beside `SKILL.md`, never seeded. The directories are
read through Vite `?raw` globs and inlined into the server bundle — the
container copies only `build/`, so a runtime filesystem read would not
survive the image. `?raw` decodes as UTF-8: **bundled files must be text**; a
binary asset embeds base64 inside the script that uses it (the powerpoint
skill's template does exactly that).

Everything goes through the same validation the zip import uses
(`parseSkill`, `validateSkillFiles`); a definition that fails is dropped with
a logged reason and never seeded — a broken built-in must never fail a turn.

**The seeding rule** (`ensureDeploymentSeeds`): each seeded row stores the
definition's sha256 as `seedHash`. On boot, a built-in whose definition
changed replaces the row only when the row's current content and files still
hash to the stored `seedHash` — nobody edited it since seeding. An
administrator's edit is never overwritten, and `enabled` is never touched.
The update carries an equality filter on content and files, so a concurrent
edit between read and write wins instead of being clobbered. Rows seeded
before `seedHash` existed are stamped when their content still matches the
current definition, left alone otherwise. To change a built-in's shipped
definition: edit the directory (or the inline string), bump nothing else —
the next boot upgrades every unedited deployment automatically; edited rows
keep the admin's version until they delete the row (it re-seeds fresh).

Adding or updating a built-in: copy the upstream skill folder, keep its
`LICENSE.txt` verbatim, write the `SOURCE.md`, adapt the body for the
execution model (Pyodide only: no shell, no subprocess, no network in the
sandbox; verification is reading files back, never rendering), add every
upstream attribution to `NOTICE`, and cover the skill's scripts in the
Pyodide check (`scripts/pyodide_skills_check.mjs`). Licences: OSI-approved
only; never source from Anthropic's proprietary `docx`/`xlsx`/`pptx`/`pdf`
skills or from "awesome skills" aggregates; OpenAI's removed skills come from
OpenAI's own git history, never a third-party copy.

## Lean bodies, references on demand (#587)

A `SKILL.md` is what `load_skill` puts in the conversation, and the whole of it is
replayed on every later turn. Keep in it only what the model needs each time it does
that task; put the rest in the skill's own `references/` files (text, bundled
through `?raw`) and say in one line in `SKILL.md` when to read which one (the model
reads it with `load_skill_file`). The office skills keep their "no doc tools" path
in `references/fallback.md`; `pdf-tools` keeps `place_text` in
`references/place-text.md`; `slides` keeps HTML decks in `references/html-decks.md`.

Budget, pinned by `skillBudget.spec.ts`: a `SKILL.md` is at most 12,000 characters
(aim for 8,000); the slimmed skills (`powerpoint`, `word`, `excel`, `pdf`,
`pdf-tools`, `slides`) hold their size plus 10%. No `SKILL.md` says the sandbox is
"standard library only": it installs packages with `micropip`. Document routing
lives in `DOCUMENT_ROUTING_RULE` (`textGeneration/artifacts.ts`); a skill points at
it and never restates it.

`load_skill` is idempotent within one assistant message: a second call for a skill that
the same message already loaded answers "already loaded earlier in this reply" instead of
the body. It does not look at earlier turns: `prepareFiles` spends its replay budget newest
first, so an older turn's load result may be gone from what the model sees, and a load in a
later turn always returns the full body.

A changed default reaches deployments through the seeding rule above: the new
`SKILL.md` and its `references/` files are one definition with one hash, so an
unedited row is replaced as a whole on the next boot, and an administrator's edited
copy stays (the admin page shows it as changed, with the shipped version
restorable). `builtinSeeds.spec.ts` covers an upgrade from the long definition to
the lean one with a new `references/` file.
