# ADR 0131 (draft): the browsing agent asks only for real effects

- Status: **proposed**, to be moved to `ai-stack/docs/adr/0131-browser-asks-only-for-effects.md` by
  the owner, like `adr-0128-handback-readopts-owned-tabs.md`. Owner decision of 2026-12-01
  ("Ask only for real effects"). Changes an approval rule of ADR 0116 section 4. Numbers 0129
  (session cleanup) and 0130 (cloud environments) are taken; 0131 was free on `main` and on every
  open branch when this was written.

## Context

The classifier (`src/lib/server/browser/classifier.ts`) judged a click on a button whose name, or
whose hint when it has no name, had no Latin letters (a chevron glyph, an icon font, a name in
another script) as a **commit** with the reason `unclassified`: "the browser could not tell what
this button does". On a real timesheet app the owner was asked to approve every click on a row's
expand chevron. The card taught nothing: the arrow only shows or hides what the page already has.

## Decision

A card is asked for these, and only these:

- a commit verb in the name or, with no name, the hint (pay, send, delete, save, publish ...);
- a form submit (a GET search form stays a read);
- a download;
- an upload;
- leaving the site;
- an element whose facts the runtime could not read (`metaUnknown`, which stays fail-closed).

A symbol-only button (`⌄`, `▸`, `⋯`, `+`, an icon with no text) is a read, like any unnamed
control. It still asks when it submits a form, is titled or hinted with a commit verb, leads to
another site, or downloads. Typing (a fill without submit, a select) never asks, as before.

The reason `unclassified` is removed from `CommitReason`: nothing produces it any more. Its card
text (`chat.approval.browse.reason.unclassified`) and its "allow on this site" key
(`click:unclassified:<hash>`, the only click scope) are removed with it; an allowance stored under
that key by an earlier version is never read again and expires with its chat. The press scope
(`press:unknown-element`) is unchanged.

## Before and after

| Click on...                                                | Before                                | After                  |
| ---------------------------------------------------------- | ------------------------------------- | ---------------------- |
| a chevron, arrow or dots button (`⌄`, `▸`, `⋯`)            | asks (`unclassified`)                 | runs                   |
| an icon button with no name and a symbol hint              | asks (`unclassified`)                 | runs                   |
| a button named in another script (`送信`, `Оплатить`)      | asks (`unclassified`)                 | runs                   |
| an icon titled "Delete"                                    | asks (verb)                           | asks (verb)            |
| a symbol-only button that submits a form                   | asks (submit)                         | asks (submit)          |
| a symbol-only link to another site                         | asks (new domain)                     | asks (new domain)      |
| a symbol-only download link                                | asks (download)                       | asks (download)        |
| a control whose facts could not be read                    | asks (unknown element)                | asks (unknown element) |
| the fixture's whole copy task (open project, picker, Save) | one card per Save, plus chevron cards | one card per Save      |

## Residual risk

- A symbol-only (or foreign-script) button wired to a script that sends a request of its own, with
  no form, no verb in its name or hint and no link, no longer asks. The verb rule and the form
  rules catch the common cases, and the runtime still refuses any commit-class action without a
  signed grant; it does not make a read into a commit.
- A name in a script the verb list does not cover (the list has English, Italian, Spanish, French
  and German verbs) is a read. Non-Latin verbs ("送信", "Оплатить") therefore do not ask. If that
  matters for a deployment, the answer is more verbs in the list, not the old catch-all.
- Site rules (the administrator's deny list) and the ceilings are unchanged.

## Tests

`classifier.spec.ts`: symbol-only buttons read; a verb title asks; a form submit asks; another
site asks; `metaUnknown` asks. `spaTask.e2e.spec.ts`: the fixture's copy task gets exactly one card,
for Save.
