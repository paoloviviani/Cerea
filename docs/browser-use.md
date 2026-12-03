# Browser use

!!! info "For operators"

    Browser use is off by default. Turning it on is an administrator decision
    (Administration, Assistant, Browser use). The browser itself runs on a user's
    own computer, set up with `galopin browser setup` and `galopin browser enable`
    ("The browser on your computer").

With browser use, the assistant can do a task in a real browser on one of your
own machines, signed in as you are: search and filter, fill in forms, page
through results, read what a page shows and download files. You ask for the
outcome in the chat; a browsing agent does the clicking and reports back.

This is different from the [headless browser](browser.md), which only reads one
page at a given address. Browser use _acts_.

## What users see

- **One card in the chat.** A collapsible **Browsing** card streams each step
  as it happens: the action ("Click 'Search' on shop.example.com"), the page it
  ran on and a short outcome. The card is open while it works and closes when
  it is done. Its report is what the assistant reads, and the chat does not fill
  with a message per click.
- **You are asked before anything that commits.** An approval card appears
  right after the browsing card with a plain sentence ("Click 'Pay €120' on
  shop.example.com"), the site, the page address, why you are asked and, when the
  browser could take one, a picture of the element. **Allow this action** lets that one
  action run. **Deny** tells the browsing agent it was refused; it must choose
  another path or stop, and it is told not to get the same result another way.
  There is no "allow for the whole conversation": every commit asks.
- **Approvals reach you wherever you are.** An ask also appears in the **Needs
  you** bar (the same one agent asks use, on every page, on a phone too) and sends
  the usual push notification ("Permission" events in your notification settings),
  so you can answer from your phone with the chat closed.
- **Downloads go into the conversation** as files, like an attachment, stored
  once. Only files that these produced are kept: an action you approved, the
  start address the chat asked the browser to open, and a site the administrator
  trusts (the allowed list); a file a page started by itself is dropped and said so. Files a privacy rule withholds stay
  withheld: they are listed, reported as withheld, and no tool can read them.
  Audio downloads are not transcribed. A file can be as large as the deployment's limit (100 MB
  unless the administrator changed it, see Settings); a larger one is listed as not saved, with
  its size and the limit ("not saved: 101 MB is over this deployment's 100 MB limit"). A document or
  recording over 30 MB is not kept even under that limit: 30 MB is the attachment limit, the same
  as for chat uploads. This holds in the desktop app's browser too: you
  approve the click on the download link, and the file appears in the chat's files. Uploads work
  there too, with the same approval (see the next point).
- **Uploads send one file of this chat to a website, and always ask you.** Name the file in
  your request ("attach /mnt/data/invoice.pdf to the form"). The card says which file goes to
  which site and field ("Upload "invoice.pdf" to example.com, in "Invoice""), and **Allow this
  action** sends exactly that file, nothing else. There is no "allow for this site" for an upload,
  and a site on the administrator's allowed list is asked about too. Only this chat's own files can
  be sent (not another chat's, and nothing from the computer), and a file a privacy rule withheld
  cannot be sent at all: the browser says so without asking. A file can be as large as the
  deployment's limit (100 MB by default); a larger one is refused before anything is asked or sent.
  A big file takes a moment: it travels in pieces.
  The page's own "Choose file" button works too: the browser answers it and no file window opens.
  If you take over the browser yourself, its normal file window opens as usual. A scheduled run
  cannot upload: nobody is there to ask. The copy the browser made to give the page is removed when
  the task ends.
- **Stop works.** Stopping the turn stops the browsing agent, and the card shows
  that you stopped it.

### What asks

Each action is sorted into one of three classes before it runs:

| Class      | Examples                                                                                                                                                                                                                                                                   | What happens |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| **Read**   | Scrolling, waiting, opening a page on the same site, following a link on the site, submitting a search form that only fetches                                                                                                                                              | Runs         |
| **Input**  | Typing into a field, choosing an option                                                                                                                                                                                                                                    | Runs         |
| **Commit** | Submitting a form, a button that means pay, buy, order, send, delete, remove, confirm, publish or sign (in English, Italian, Spanish, French and German: "Paga", "Invia", "Elimina", "Conferma", "Acquista"), starting a download, uploading a file, going to another site | **Asks you** |

Every click target's name is checked, whatever its kind (a plain `div` named
"Delete" is still Delete), and the verbs include save, apply, accept, approve,
share, reply, upload, cancel, unsubscribe and deactivate (salva, applica,
accetta, approva, condividi, rispondi, carica, annulla, disiscriviti, disattiva).
Pressing Enter or Space with no known target, or Control or Meta with Enter, asks.
A form that posts to another site asks, even a search box. Cards are for real
effects only: a verb in the name or hint, a form submit, a download, an upload,
leaving the site, or an element the browser could not read. A button that is only a
symbol (an expand chevron `⌄`, an arrow, a menu `⋯`, an icon with no text) does not ask:
it only shows or hides what the page already has, unless it submits a form, is titled
with a commit verb ("Delete"), leads to another site or downloads (ADR 0131). Addresses that are
not web pages (`file:`, `data:`, `blob:`, `mailto:`, and a `javascript:` address given to navigate to)
are always refused, never asked about. A link whose address is only `javascript:void(0)` (or `javascript:;`: the usual
toggle of an "Actions" menu in a single-page app, with no code in it) is not an address: it is clicked like any button
and judged by its name. The names are
matched broadly on purpose: a "Remove filter" button asks too. Commits ask even
when your other tools are set to always allow.

A blank page is no way around this: opening `about:blank` is refused, and from a page
with no site every move is judged against the last real site of the task (only the
task's own first move to its start address is exempt). Enter or Space on anything
that is not a place to type counts as a click on it. Typed text may not contain line
breaks that are not text. Typed text may hold line breaks and tabs (a text area takes many
lines; setting a value presses no key), but not other control characters; Enter, as a key,
is a separate press, which is classified. In a field typed into key by key (an autocomplete
list) a line break or a tab is refused.

**The clipboard is not available.** Copy, cut and paste (Control or Meta with C, X or V,
Control+Insert, Shift+Insert, Shift+Delete) are refused, with no card and in every mode: on a Mac
the page shares the clipboard of every app, so a paste would put whatever you copied last into
the page and a copy would replace it. The agent is told so, and told to read a field with `extract`
(or `query`) and write it with `fill`. What the agent can do instead: read a field's whole
text (up to 20000 characters, line breaks and tabs kept) and write it into another field (up to 10000
characters in one `fill`, so a longer text is not copied whole); what it cannot do: put anything into or
take anything out of your clipboard, or paste from another app. Select all and undo (`Control+a`, `Control+z`) are sent as
Control or Command, whichever the computer uses, so they work on a Mac too.
**Enter in a field** asks when it could send what was typed (a chat box, a form with a submit); it is
asked once per field in a task, not again for the same key in the same field.

Each action is classified on the page it will run on: a batch is run one action
at a time, with a fresh look at the page in between.

The browser itself also refuses a commit that has no approval from Cerea for
that exact action (defence in depth). An approval is a signed grant: it names the
action, the page address (without the `#` part) and the element's name, is signed
with a key that belongs to that machine, and expires 10 minutes after you allow
it. Allow-listed sites get signed grants too.

## What it needs

- The deployment switch on, [local connectors](local-connectors.md) on, and
  `CHAT_SECRET_KEY` set (it seals the per-machine key that signs approvals; without
  it nothing is offered).
- A machine of yours that is online and runs the browser runtime. The runtime
  appears on a machine as a server named `cerea-browser`. It is **not** listed
  among your connectors and cannot be picked in the composer: only `browse` uses it.
- `browse` is offered to the assistant only when such a machine is online. Which one is used
  is decided by rules ("Which computer"), not by the assistant.
  One task runs at a time on a machine; this is enforced in the database, so it
  holds across servers and restarts, and a task that dies frees the machine within
  a minute.

To enable the runtime on a machine, install galopin there and run
`galopin browser setup` (Node.js 22.18 or newer; it installs the runtime and a
Chromium of its own into galopin's directory) and `galopin browser enable`, then
keep `galopin run` going. See "The browser on your computer"
and, for users who have no agents, "For users without agents" below. Until a
machine offers a browser, `browse` is never offered.

### Your own tabs

The browser may hold pages you opened yourself. When the goal refers to the page
you are on ("this site", "the current tab"), the browsing agent lists the open
pages and **sees their titles and addresses, without the query string**, never
their content. To work in one it must ask you first: "Let Cerea use your tab
..." is an approval like any commit, bound to that tab, its address and its title
(a tab that changed while you decided is refused), and no allowed-sites list
covers it. A tab on a site of the deny list is not listed at all. Once a task works in one of your
tabs it stays on that page and its site: going to another site is refused unless the goal names it
(and it then asks as for any new site), and the same tab is never asked about twice. If the goal
cannot be done on that page, the task stops and says why.

**A tab you allow stays lent to that chat.** Later requests in the **same conversation** continue
in it without asking again, as long as the tab is still open and still on the **same address host**
(scheme, host and port as when you approved it; the page, path and query may change, for example to
the next step of a form, but a different host, even of the same site, asks again). The lend lapses
after an hour without a task using it, 8 hours after you approved it at the latest (chained tasks
cannot extend it), when the tab is closed, or when the tab leaves that host (it is then released with
nothing remembered). A tab with no web address (a blank page) is never lent. Scheduled runs never
continue in a lent tab, and a tab on a site your rules now deny is not resumed. While a tab of yours
is in use, the model sees its address without query or fragment. Cerea never closes it, whether a
task ends or goes idle. In another conversation it is just one of your tabs, and using it asks you
first.

When the goal says "my tab" or "the page I'm on", the agent lists the tabs first and never opens a
new tab for it. A start address (or a navigation) that is already open in one of your tabs, at the
same origin and path, is not opened a second time: the agent asks to use that tab instead.

The browser itself does not emulate a window size: in a window you can see, pages use its real
size, so a tab of yours is never resized. Only a browser with no window uses a default size
(1280 by 800).

### Verifications

A verification (a captcha or a bot check) is never solved by the model. The task
pauses, a card (also in the Needs you bar and as a push) says "A verification
appeared in the browser on <machine>. Solve it in the window, then tap Continue.",
and the task goes on from a fresh look at the page. The wait does not count toward
the time budget. Stopping, or a scheduled run with nobody to ask, ends the task.

### Sites that block anonymous browsers

Some sites (Google services, airlines, shops) block or degrade a browser that is not signed in and
is driven by a program: they show an "unusual traffic" page, a human check, a security interstitial,
or answer with an error (HTTP 403 or 429). Cerea does nothing to hide that the browser is
automated (no faked browser identity, no stealth scripts); it tells the truth, and you decide.

- When a page the task is on looks like this, the browser says so (`blocked` in its reading of the
  page, with a one-sentence hint) and the task reports it instead of trying to get round it.
  Cerea then suggests that you **accept the site's cookies or sign in to it in the desktop app's browser
  panel**, or take over. The agent never clicks a cookie consent on your behalf for this: the
  hint is for you. A login there stays in the panel's profile, so the next task is let in.
- A human check or a security interstitial still pauses the task for you, as above.
- The desktop app's browser panel shows a one-time note about this the first time it opens on a
  profile; **Got it** dismisses it for that profile.
- Nothing is clicked, solved or bypassed for you. The check only reads the page.
- **Clear data for this site** (the bin button in the panel's toolbar) is for a site that stays stuck
  on stale or blocked state, such as old cookies or a consent that went wrong. After you confirm in
  the panel ("Clear cookies and stored data for example.com in this profile? You'll be signed out
  of it."), the app removes that site's cookies (including the ones it shares with its parent
  domain, such as `.example.com`), local and session storage, IndexedDB, cache storage, service
  workers and cached files from this profile's panel, then reloads the page. Other sites, other
  profiles and the Cerea chat window are not touched. It is your action only: the agent has no
  tool for it.
- The panel's pages see the usual browser user agent with the app named (`cerea-desktop/<version>`)
  and without the `Electron/<version>` token that some sites turn away. Nothing else about the
  browser is changed or hidden.

### The page stays open

When a task ends, its last page stays open in the browser, and the card says
"Left open: <title>". The next `browse` in the **same conversation** continues
on that page; in another conversation it is just one of your tabs (adopting it
needs your approval). If the page changed in the meantime, or has been closed, the
next task starts on a new tab instead and says so. A tab of yours that a task
used is kept the same way, as a tab lent to the chat (see "Your own tabs"): it
continues while it stays on the same address host, for an hour after the last use (8 hours at most). A task
that stopped on a site of the deny list closes its page.

A task opens no page of its own until it needs one: looking at the tab list, or
using one of your tabs, never leaves a blank tab behind, and a blank page a task
made but never used is closed when it ends. **Open browser** reuses a blank tab
if one is open instead of adding another.

### Opening the browser yourself

You can open a page in the browser on one of your computers without asking for a task:

- **In a chat:** **+ menu, Open browser…**. It takes an optional address (a bare `example.com` is
  opened over https; only http and https are opened) and, when several computers are ready, asks
  which one. The page opens there and is **tied to this chat**, exactly like the page a task leaves
  open: the next browsing task in the chat continues on it, with no approval to use the tab. You
  see "Opened on <computer>". The item is shown only when browser use is on and at least one of
  your computers has its browser ready. On the home page, where no chat exists yet, the page opens
  as one of your own tabs. Opening a page from a chat on another computer moves the chat there.
- **In Workspace, Connectors:** each computer's card has **Open browser** beside "Browser:
  ready". That page is tied to no chat: for the assistant it is one of your tabs, and using it
  asks you first, as it does for any tab you opened.

Opening is refused while a browsing task is using that computer's browser ("busy": try again when
it finishes), for a site on the deny list, and for any address that is not http or https. The
assistant can also open the browser for you when you only ask to open it.

### In the desktop app

**Installing the app (preview).** Each Cerea release carries the desktop app's builds: zips for
Macs with Apple chips and Intel Macs, an AppImage and a `.deb` for Linux. On a Mac, this command
installs or updates it in one step: it downloads the build for the Mac's chip from the release,
checks its checksum, replaces `/Applications/Cerea.app` (profiles and pairings are kept), clears
the quarantine flag so macOS does not ask before the first start (the preview is not signed by
Apple yet), and opens the app:

```sh
curl -fsSL https://github.com/paoloviviani/Cerea/releases/latest/download/Cerea-Desktop-PREVIEW-install-macos.sh | sh
```

Add a release tag to install that one instead of the latest, for example `| sh -s -- v0.67.1`. To
install by hand instead: unzip, move `Cerea.app` to Applications, open it once, then allow it in
**System Settings → Privacy & Security → Open Anyway**.

In the Cerea desktop app the chat can use **the app's own browser panel directly**, with no galopin
and no paired computer: galopin can be stopped or not set up at all. The app runs the browser
runtime itself and the chat in that window talks to it. The Browsing card then says **Runs in this
app's browser** (on a computer it says **Runs on <computer>**), the browser panel opens when a task
starts, and everything else works as for a computer: you are asked before anything that commits,
**Take over** makes the card say "You are driving", and one task runs at a time.

- **Handing back.** After you **Take over** and press **Hand back to Cerea**, the task carries on in
  the page it was already working in, without asking again, even if you moved that page to another
  site (the task is told the page moved). Tabs you opened while you drove stay yours and still ask
  before the task uses them, as does a tab you lent earlier. Only the button does this: if the
  browser comes back to the task any other way, the task asks again for its page.
- **If a page stops working** (the tab's process crashed or hung), the tab says "This page stopped
  working." with a **Reload** button, and keeps its address. A task that was using it is told the
  page crashed, once, instead of waiting.
- **It is the default in the app.** A chat sent from the app's window uses the app's browser
  rather than one of your computers, even when one is ready. To use a computer instead, name it in
  your message ("do it on my Work laptop").
- **Only the window you are typing in.** Another browser tab, the phone, a scheduled run and an
  agent do not use it; they use your computers as before.
- **If the window closes or you switch to another server in the app**, a running task stops and
  says so. Start it again from the window.
- **One thing at a time on the panel.** If galopin is also driving the same panel (a task on this
  computer from another chat or an agent), the one that started first keeps it and the other stops
  with "Another task is using this browser."
- **Several server instances.** The link to the app is held by one Cerea process. When the
  deployment runs more than one chat server (`CHAT_REPLICAS` above 1) and a message from the app
  lands on another, the chat says so and does not use a computer instead; try again.
- It needs the app's browser to be ready: the panel is there and the app has its browser runtime
  (every packaged app does). Without them the chat uses your computers.

### Which computer

Several of your computers can have a browser. Cerea decides which one by these rules, in order; the
assistant never chooses:

1. **The chat's computer.** Once a chat has used a computer (a task ran there, or you opened a page
   from the chat), it always uses that one. It never jumps to another.
2. **Your default.** On a computer's card in Connectors, **Use for browsing by default**. There is
   one default per user; it is cleared when that computer is removed.
3. **The only one.** With one computer ready, it is used and nothing is asked.
4. **Otherwise you are asked.** A **Which computer?** card lists the ready computers, with
   **Remember as default** ticked. It appears in the chat and in the **Needs you** bar, so a chat
   running on its own waits for your answer there. A scheduled run with nobody to ask stops and
   says so.

If the computer the rules point at (the chat's or your default) is offline or its browser is not
ready, the task stops with "<computer> is offline." and does not move to another one. The
`machine` the assistant may name is only a hint: it counts only when it is the exact name of one of your
ready computers, your latest message names that computer, and nothing above decides (never in a
scheduled run). If the assistant wants to open a different site than the page the chat already has
open, you are asked first.

## For users without agents

Browser use needs only [local connectors](local-connectors.md), not coding agents.
A user whose groups may use local connectors but not agents can set up a
browser on their own computer.

**On a Mac**, the [Cerea desktop app](agent-machines.md#on-a-mac)
does it without a terminal: it bundles Node.js, runs galopin, and sets up the
browser from its window.

**With the command line** (on a Mac, or on Linux, including a computer with no
screen: `galopin browser enable --headless`):

1. Open Workspace, Connectors. The **Use the browser on your computer** card
   shows the commands for this deployment (it appears when browser use is on and
   local connectors are allowed for the user). Copy them in order:
   install galopin, enroll it with `--connectors-only`, set up and enable the browser, run galopin.
2. Approve the computer under **On your computers** (sign in to Cerea once in the
   browser first). The card then shows the computer's browser as ready, offline
   or not ready.

```sh
curl -fsSL 'https://cerea.example.org/galopin/install.sh' | sh
~/.local/bin/galopin enroll --connectors-only --cerea 'https://cerea.example.org'
~/.local/bin/galopin browser setup
~/.local/bin/galopin browser enable
~/.local/bin/galopin run
```

`galopin enroll --cerea <address>` asks the chat for its sign-in settings (the
issuer and the client id, public facts), so only the address is needed; the card
keeps the long form with explicit flags under "Using an older galopin?". The computer needs Node.js 22.18 or newer. A user
who **already has galopin for agents** skips the install and the enrol: `browser
setup` and `browser enable` are enough, and the same `galopin run` serves the
browser. The per-computer approval key is handed over on the same link
(`browser.key`), which a connectors-only computer can use like any other.

### Node.js for the browser

The browser needs **Node.js 22.18 or newer** on that computer (not needed for connectors
alone). Get it from [nodejs.org/en/download](https://nodejs.org/en/download) (pick the LTS),
or on macOS with `brew install node`. Check it with `node --version`. The macOS
[Cerea desktop app](agent-machines.md#on-a-mac) bundles Node, so app users do not need this.

## Settings (operators)

Administration, Assistant, **Browser use**. With `ENABLE_CONFIG_MANAGER` off,
set the variables instead (a saved value overrides the variable).

| Setting                       | Variable                   | Default                  | Meaning                                                                                                                                                                                             |
| ----------------------------- | -------------------------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Allow browser use             | `CHAT_BROWSER_ENABLED`     | off                      | The `browse` tool exists. Only exactly `true` turns it on.                                                                                                                                          |
| Browser model                 | `CHAT_BROWSER_MODEL`       | the chat's own model     | The model the browsing agent runs on, called with the user's own token. Pick one that takes images: it then sees screenshots of the page, otherwise it reads text only.                             |
| Steps                         | `CHAT_BROWSER_MAX_STEPS`   | 40 (1 to 100)            | Model rounds one task may take.                                                                                                                                                                     |
| Tokens                        | `CHAT_BROWSER_MAX_TOKENS`  | 200000 (5000 to 2000000) | Tokens one task may spend, all requests summed.                                                                                                                                                     |
| Seconds                       | `CHAT_BROWSER_MAX_SECONDS` | 300 (10 to 3600)         | Wall time. The time spent waiting for an approval does not count. When the browsing agent reads screenshots the limit is 30% longer (300 becomes 390 seconds; the result says so when it runs out). |
| Largest file (MB)             | `CHAT_BROWSER_MAX_FILE_MB` | 100 (1 to 1024)          | The largest file the browser may download into a chat or upload from it.                                                                                                                            |
| Sites that need no approval   | `CHAT_BROWSER_SITES_ALLOW` | none                     | Hosts where commit actions run without asking. One per line or comma-separated.                                                                                                                     |
| Sites the browser may not use | `CHAT_BROWSER_SITES_DENY`  | none                     | Hosts the browser refuses to open or act on.                                                                                                                                                        |

If the user's answer comes after the page changed, the browser looks again first and
runs nothing that is no longer what was approved. A task that loses its hold on the
machine's browser (another task took over) stops with `lease_lost`.

A task that reaches a budget stops and returns what it has, with a
`stopped_reason` (`max_steps`, `max_tokens`, `max_time`) and a note on the card.

Site entries are a host (`shop.example.com`), a wildcard (`*.example.com`) or a
bare domain (`example.com`, which covers its subdomains). A public suffix such as
`com` or `co.uk` is refused, because it would cover unrelated sites. Sites are
told apart by the public suffix list, so two users' pages on a shared host such as
`github.io` are different sites; an IP address matches only itself. The deny list
wins over the allow list, and a task that ends up on a denied site, however it got
there, stops at once. An allow-listed site covers commits on it, not a commit that
leaves for another site.

### Choosing the browsing model

Browsing needs a model that follows tool calls reliably and accepts images, so it can read
screenshots. On the copy task (reading a long multi-line text from one page and filling it
into a form field on another) measured in December 2026, DeepSeek v4.1 and DeepSeek v4.1 flash
passed, and Gemma 4 31B passed on copies of 1,000 characters. Set `CHAT_BROWSER_MODEL` to such a
model, or leave it empty to run on the chat's own model when that model qualifies. A model that
does not take images reads the page as text only.

### Cost and safety

- The browsing agent makes its own model calls, billed to the user like any
  message, through the gateway with their token, so quotas, redaction and the
  privacy pipelines apply as usual.
- It has only the browser's tools: no connectors, files or email.
- Text from a page is marked as untrusted in its prompt. A page that tries to
  give it instructions is reported, not obeyed.
- A scheduled run has nobody to ask, so a commit there is refused unless the
  site is on the allowed list.
- Browser use acts with the user's logged-in sessions on their machine: leave the
  deny list for sites where that is never wanted (a bank, an admin console).

### Limits of this release

- One browser result (a page read, a table, a screenshot) can be up to about 7.5 MB
  on the way from the computer to Cerea; the link carries up to 8 MiB per message
  (1 MiB on a galopin from before the larger cap, so update galopin on each
  computer). What the model reads of a page is shorter still (a token budget, not
  a link limit). A result that does not fit reaches the model as an error asking it
  to scroll or read a smaller part; the task goes on.

- An approval waits inside the running turn. If the chat restarts while one is
  open, the task ends and the card shows it as expired.
- Live view in the chat and replaying known tasks are not part of this release. Taking over
  the browser is a feature of the Cerea desktop app: **Take over** in its browser panel makes the
  Browsing card say "You are driving", the task waits (the time does not count) and goes on when
  you hand the browser back. The panel's pages then count as your own tabs, so using one asks first.

### How the browsing agent reads a page

- **Click targets that are not links.** Many apps make a name clickable with a script and
  no address (an `<a>` with a click handler, a `span` with `ng-click`). The page's
  accessibility tree leaves those out, so the browser reads them itself and lists each as
  `[c1] clickable "Alpha Platform"`, separate from the arrow beside it. The agent is told
  that text next to an arrow can be a control of its own.
- **Long fields are read whole.** A snapshot shows a field's first 500 characters and says how
  many there are in all; `extract` with the field's ref, or `query`, returns the whole value.
- **Looking elements up.** `query` takes a CSS selector and returns each match's text, value
  (never a password's or a hidden field's), a few attributes and its ref. It only reads: no
  script of the agent's runs in the page, and acting on a match still goes through the
  classified, approved actions.
- **Slow pages.** After a navigation or a click the browser waits for the page to settle (loaded,
  no request in flight, no change to the page for a moment, at most 8 seconds) before the agent
  looks again, so a save is not fired at a page that is still loading. After Save the agent
  confirms it persisted: the page's confirmation, or a re-read of the saved value.
- **Pictures.** With a model that sees images, the agent gets one screenshot at the first view and after each round that
  changed the page (an action ran, or a snapshot or diff showed a change; not after a plain read such as
  `extract` or `query`); it asks for another with `screenshot`. The viewport, at most 1280 pixels wide, with each control's ref drawn on
  it. Only the latest one stays in the conversation. Without image support it stays text.
  Whether it sees pictures follows the model that runs the agent: the browser model when one is
  set (its own image support, as the model list says), the chat's model otherwise. The task's card
  says which ("Looks at screenshots of the page" or "Reads the page as text only"), and the result
  the chat model reads says the same, so a text-only agent's checks are not taken for more.
- **Copying a field.** There is no clipboard. The agent reads the source with `extract {ref}` (the
  value as it is: tabs, blank lines and line ends kept, up to 20000 characters), changes the page by
  choosing the new value, fills the target with that text and reads the target back. A picker
  (a month, a date) is changed by clicking its option; typing into it changes nothing, and a
  read-only field says so at once. A copy counts as done only when the browser saw the target
  field read back whole, after the switch to it and after the save, holding exactly the text
  (line breaks and trailing spaces included): the page's "Saved" message does not say which
  month the text went to. Without that read-back the result says "Not verified". Once the save
  and the read-back are in, the agent is told it is done, and a task that goes on reading or
  reloading the same page is ended with its report, not left to run out of steps. One `fill`
  takes up to 10000 characters. The agent need not retype a long value: `extract {ref}` of a field
  gives it a read number ("read 3"), and `fill {ref, from: "read 3"}` types the exact value of that
  read. The browser keeps the last 8 field reads of a task in memory only; a fill by reference is
  approved and shown like a typed fill (its length, never the text).
- **An empty answer.** If the model returns neither text nor an action, it is asked again once; a
  second empty answer in a row stops the task ("The model returned an empty answer twice").
- **Going in circles.** A task that repeats the same round of 2 to 12 actions three times with the
  page unchanged each time is stopped with its reason ("It kept repeating the same steps"), and so is
  a task that runs out of steps: the result tells the chat model to say what was done, which way of
  doing a step worked and which did not, and to ask you, not to start the same task again by the
  same route.
- **Typing into a picker.** If the agent types a value into a field and presses Enter and the page
  changes nothing but that field (a month picker that only takes a click on its option), the result
  says so, so the agent does not take the field's new text for a switched page. It is told to click
  the field, click the option, and check that the form below it changed.
- **Temperature.** The browsing agent asks its model for temperature 0.2, so a step stays on one
  route instead of trying another each round. A model that has its own temperature in its
  configuration keeps that one. It is a fixed value, not a setting.
- **A trace for the assistant.** The result the chat model reads carries `trace`: the last 12
  actions the browser really ran (action, target, whether it worked, the page it ended on), with
  counts, from the browser's own records. The assistant is told to check the agent's summary
  against it.
- **A cut leaves a reason.** When a browse call is cut off (you stop the turn or send a new message,
  the turn reaches its time limit, the server restarts, an error) the call's result says which, and
  that it may have partly run. The server logs each such cut with the conversation and the reason.

## For developers

The runtime contract (MCP tools: `snapshot`, `diff`, `act`, `extract`, `query`,
`screenshot`, `download`, `tabs`, `open`, `resume`, `control`, `end_task`) is in `src/lib/server/browser/contract.ts`, with a fake
runtime for tests in `fakeRuntime.ts`. The design is ADR 0116.
