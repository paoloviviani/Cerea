# ADR 0127 (draft): an explicit hand-back gives the task back the tabs it owned, without a new approval

- Status: **proposed**, to be moved to `ai-stack/docs/adr/0127-handback-readopts-owned-tabs.md` by
  the owner, like `adr-0122-desktop-direct-browser.md`. Owner decision of 2026-11-30. Changes an
  approval rule in the desktop app's browser panel (ADR 0116 phase 2, ADR 0122).

## Context

The user can **take over** the browser panel while a task runs and **hand back** afterwards
(`docs/dev/desktop-app.md`, "Watch, take over, hand back"). Taking over cuts the runtime off: the
bridge detaches every session, so Playwright sees every page close, and on hand-back every tab is
attached again as a fresh page. The runtime then finds all of them as the user's own tabs. A tab of
the user's is never used without an approval bound to the page's address and element
(`use_tab`, a commit), so the page the task itself had opened needed an approval to be used again.
That cost the user a card for a page the task had always owned, and it was listed under "Still
open" as a question: should a hand-back re-adopt it?

## Decision

On an **explicit Hand back**, the same task takes back the tabs it owned when the user took over,
with no new approval. Nothing else is granted.

1. **Only the tabs the task owned at take-over time.** The runtime records every page that is the
   task's own (it opened it, a popup of one of its pages, or a kept page it resumed) by the panel's
   id for the tab (`OwnedTabs`). A tab the user opened, before or during the take-over, and a tab
   the user lent with an approval (`use_tab`) are never recorded.
2. **Only that task.** `end_task`, the idle close and a new client clear the record
   (`OwnedTabs.clear()`), so a later task can take back nothing of an earlier one's.
3. **Only on the explicit Hand back action.** The desktop app announces a change to the agent on the
   control stream with `handBack: true` only when it comes from the user's own button
   (`Control.handBack()`, the `browser:control` channel with `agent`). A profile switch, a lost
   stream, a runtime that gives up waiting or anything else that returns the browser to the agent is
   not one, and forgets the record.
4. **Only briefly, and once.** The record is claimed within 15 s of the hand-back (the tabs come back
   within moments), and a tab is claimed once per hand-back.
5. **If the user moved the tab, it is still taken back, and the model is told.** The runtime's next
   snapshot, diff or act result says `moved: the page was moved while the user had the browser: it
was <old address>, it is now <new address>` (once), and its url is the new one. The page is the
   task's again like any page it owns: the loop's site rules and the commit classification apply to
   what happens next, as they do whenever the task finds itself on another site.

### How a new page is known to be the old tab

Playwright's `Page` objects are new after a hand-back, and its API does not expose the panel's target
id. A page that the runtime drives is asked "who are you": it evaluates a harmless string,
`"cerea-whoami:<nonce>"`. The bridge sees the nonce on that page's own session
(`whoamiNonce`, `Gate.identify`) and the app answers on the control stream, `{tag: {nonce, id}}`,
so the id never enters the page and a page can neither ask for it, read it nor choose it. A page the
runtime does not drive is never asked. This adds no CDP command and no new target access
(`Target.attachToTarget` stays refused); it adds one event on the private control stream and two
optional fields on its existing mode event.

## Why this is safe

- It restores what the task had a moment before; it does not widen it. The tab was the task's own
  (opened by it, no approval needed) until the take-over cut it off, and the task has no more
  power over it than before.
- The user stays in control: only the button grants it, the user decides when to press it, and
  every other path gives nothing back. A timeout can never hand a page to a task.
- The user's own tabs, and tabs the user opens while driving, keep asking: their ids are not in the
  record, and the page cannot make its id be in it.
- A page moved to another site while the user drove is reported to the model, so it does not act
  on a page it believes is the old one; the existing per-action approvals still guard every commit.

## Alternatives rejected

- **Match by address.** The user may have moved the page: exactly the case the owner asked to keep.
- **Keep the sessions during a take-over.** The debugger must be released (a request interception
  would wait for a runtime that is not there), and Playwright's page state would not survive it.
- **A grant on timeout.** Rejected by the owner: only the explicit action.

## Consequences

- One fewer approval card after a take-over for the page the task was already working in.
- The runtime and the app must be released together for this to work (a runtime without it simply
  asks as before; an app without it never sends `handBack`, and the runtime gives nothing back).
- Tests: `browser-runtime/test/ownedTabs.test.ts` (the record's rules),
  `browser-runtime/test/handback.test.ts` (re-adopted; the user's tab, another task and a
  non-explicit hand-back not re-adopted; a moved page reported), `desktop/test/control.test.ts`,
  `bridgeServer.test.ts` and `bridge.test.ts` (the explicit mark, the answer), and the Linux
  smoke's take-over step against the real app.
