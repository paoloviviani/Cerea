# Browser use

!!! info "For operators"

    The browser runs on a user's own computer, set up with `galopin browser setup` (the desktop app
    does it when it pairs the computer). Turning on browser use is an administrator decision
    (Administration, Assistant, Browser use): it shows the setup card to users and the health check.
    The site lists and the file limit below are the operator's settings.

With browser use, the assistant can do a task in a real browser on one of your own machines, signed in
as you are: search and filter, fill in forms, page through results, read what a page shows and
download files. You ask for the outcome in the chat; the assistant drives the browser itself, with the
whole conversation in view, and **Cerea asks you before anything that commits**.

This is different from the [headless browser](browser.md), which only reads one page at a given
address. Browser use _acts_.

## What users see

- **The browser is a connector of the computer.** A computer that has its browser set up offers it in
  the chat as **Browser · on <computer>** (Resources, Connectors lists the computers and whether each
  browser is ready, in use by a task, or not running). The assistant calls its tools (open a page,
  read it, click, type, take a screenshot) like any other tool, and each call is a step in the chat.
  The assistant uses the computer whose browser connector you picked for the chat.
- **Open browser.** The composer's **+** menu has **Open browser…** (an optional address; a bare `example.com` becomes `https://example.com`), and each computer's card in Connectors has an **Open browser** button beside its browser state. It opens a page for you to sign in or look at, with no task: in the desktop app it shows in the app's browser panel, on a computer with a window it opens that window, and where the browser runs without a window it says **This computer's browser runs without a window.** It is your own action, so there is no approval card; it is refused while a task holds that computer's browser ("busy"). **Use for browsing by default** on a computer's card picks the one the list shows first when you have several.
- **You are asked before anything that commits.** An approval card appears with a plain sentence
  ("Click 'Pay €120' on shop.example.com"), the site, why you are asked and a picture of the page.
  **Allow this action** lets that one action run. **Deny** tells the assistant it was refused; it
  must choose another path or stop. Some cards also offer **Allow again in this task** (below). A script the assistant writes for the page asks too, and offers
  **Allow scripts in this chat** (on any site, so one card per chat at most; it lapses after an hour without use). A site on the deny list still refuses scripts.
- **Allow again in this task** lets the same kind of action run again without a card until the task
  ends. A task is one reply of the assistant (the helpers it starts included) or one background task,
  on one computer. If a reply pauses for another approval or a question and then continues, you are
  asked again. It is offered for:
  - a button or link that submits a form, has a commit word in its name, downloads or leads to
    another site: the same button (name, form and destination) on the same kind of page of the same
    site, even for another item. `/entries/12/edit` and `/entries/13/edit` are the same kind of page;
    `/admin/users/new` is not, and neither is a page whose address says something else after the `?`
    (`?action=delete` rather than `?action=edit`). It asks again when the form itself has changed
    what it would do (another choice in an **Action** list, another button value) or has other fields;
  - opening another site: that site's address (scheme, name and port), from the site you were on;
  - accepting a page's question: the same question on the same site.

  It isn't offered when the button, question or page looks like it is about money (a name, title, form
  or question such as "Pay", "Buy", "Order", "Book", "Subscribe", "Upgrade", "Payment" or an amount
  like "€20", a checkout, payment, billing or booking page, or a payment service's address). It also
  isn't offered for uploads, drags, key presses, typing followed by Enter,
  a button with no name, a button inside a frame within the page, your own tabs, or an element the
  browser could not read. A site on the deny list still refuses, and nothing is remembered after the
  task.

- **Approvals reach you wherever you are.** An ask also appears in the **Needs you** bar (the same one
  agent asks use, on every page, on a phone too) and sends the usual push notification ("Permission"
  events), so you can answer from your phone with the chat closed.
- **Downloads go into the conversation** as files, like an attachment, stored once, up to the
  deployment's limit (100 MB unless the administrator changed it; a document or recording over 30 MB
  is not kept, the attachment limit of chat uploads). Files a privacy rule withholds stay withheld:
  they are listed, reported as withheld, and no tool can read them.
- **Uploads send a file to a website, and always ask you.** Name the file (a file of this chat, or one
  in a folder you share from your computer). The card says which file goes to which site; a file
  outside the folders you share, or a chat file a privacy rule withheld, is refused without asking.
  There is no "allow for this site" for an upload, and a scheduled run cannot upload.
- **One task at a time per computer.** A second chat, or a background task, that needs the same
  browser is told it is busy and tries again later.
- **Stop works.** Stopping the turn stops the calls; a long task runs up to the turn's limits (80
  rounds, 20 minutes, 2.5 million tokens, or a full context window where its size is known) and then
  says where it got to, or shows an error if a full context window leaves no room even for that.

### What asks

Each call is sorted into one of three classes before it runs:

| Class      | Examples                                                                                                                                                                                                                                                                                                                                                                                              | What happens |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| **Read**   | Scrolling, waiting, taking a screenshot, opening a page on the same site, following a link on the site, submitting a search form that only fetches                                                                                                                                                                                                                                                    | Runs         |
| **Input**  | Typing into a field, choosing an option                                                                                                                                                                                                                                                                                                                                                               | Runs         |
| **Commit** | Submitting a form, a button that means pay, buy, order, send, delete, remove, save, confirm, approve, accept, post, share, reply, upload, publish or sign, cancelling something you have such as a subscription, order or booking (in English, Italian, Spanish, French and German: "Paga", "Invia", "Elimina", "Conferma", "Acquista"), starting a download, uploading a file, going to another site | **Asks you** |

**Post**, **Share**, **Reply** and **Accept** (and their Italian forms) ask by name wherever they are,
in a form or not. **Cancel** and **Apply** (and their Italian forms) ask only when they could submit a
form, whatever the form does with it: **Apply filters** asks too, because the same kind of button can
act (WordPress's bulk **Apply** moves posts to the trash). Outside a form they run. Pressing Enter in a
field also asks when the button it would press has one of these words or a commit word, except in a
search box (`type="search"` or a search region) and in a form that says it only fetches
(`method="get"`).

Every click target's name is checked, whatever its kind (a plain `div` named "Delete" is still
Delete). A button that is only a symbol (an expand chevron, an arrow, a menu `⋯`) does not ask: it
only shows or hides what the page already has, unless it submits a form, is titled with a commit
verb, leads to another site or downloads. Cards are for real effects only: a verb in the name, a form
submit, a download, an upload, leaving the site, accepting a confirmation, a drag, closing one of
your own tabs, a script, or an element the browser could not read (an unknown element is a commit).
Addresses that are not web pages (`file:`, `data:`, `blob:`, `mailto:`) are refused, never asked
about. Commits ask even when your other tools are set to always allow, and a scheduled run, where
nobody can answer, refuses them.

The rules are Cerea's, applied to each call before it is sent to the computer: nothing on the computer
decides an approval, and the computer's own ceiling (the tools galopin offers: no running arbitrary
code in galopin, no raw network requests with cookies, no coordinate clicks, no devtools) bounds what a
compromised browser process could do.

## What it needs

- [Local connectors](local-connectors.md) on for the user, and a computer of theirs that is online and
  has its browser set up (`galopin browser setup`, below). The browser is a managed connector named
  `cerea-playwright`: it is **not** listed among your own connectors in the composer and cannot be
  given to a coding agent.
- Node.js 22.18 or newer on that computer (the macOS desktop app bundles it). Nothing else is installed
  system-wide: galopin installs a pinned `@playwright/mcp` into its own directory.

### Sites that block anonymous browsers, verifications

Some sites refuse an automated browser or show a bot check. The browser shows the page it got; for a
verification, take over the browser (below) and solve it, then tell the assistant to carry on. The
browser does not try to evade a check.

### In the desktop app

In the Cerea desktop app the browser is **the app's own browser panel**: the app sets it up when it
pairs the computer (and replaces the retired older browser at its next start), the panel opens when a
task starts, and your logins in the panel are the ones the task uses. **Take over** gives you the page
(the assistant is told "The user has taken over the browser") and **Hand back to Cerea** returns it.
The **This computer** tab shows **Browser** checked when it is set up. The app does not set up a browser
without pairing the computer: the chat's browser always runs on a computer.

## For users without agents

Browser use needs only [local connectors](local-connectors.md), not coding agents. **On a Mac** the
[desktop app](agent-machines.md#on-a-mac) does it without a terminal. **With the command line** (on a Mac,
or on Linux, including a computer with no screen: `galopin browser enable --headless`):

1. Open Resources, Connectors. The **Use the browser on your computer** card shows the commands for this
   deployment (it appears when browser use is on and local connectors are allowed). Copy them in order:
   install galopin, enroll it with `--connectors-only`, set up and enable the browser, run galopin.
2. Sign in to Cerea once in the browser first. The computer appears under **On your computers** by itself; there is nothing to approve.

```sh
curl -fsSL 'https://cerea.example.org/galopin/install.sh' | sh
~/.local/bin/galopin enroll --connectors-only --cerea 'https://cerea.example.org'
~/.local/bin/galopin browser setup
~/.local/bin/galopin browser enable
~/.local/bin/galopin run
```

A user who **already has galopin for agents** skips the install and the enrol. See
[The browser on your computer](browser-runtime.md) for what `setup` and `enable` do.

## Moving from the old browser

Cerea's own browser (the `browse` tool and the `cerea-browser` runtime) is retired: Playwright is the
browser. Nothing to do on the desktop app: it replaces the old entry at its next start. On a computer
set up from the command line, run `galopin browser setup` once (with galopin updated): it replaces the
entry, keeps your logins (the old profile is moved to the new browser) and deletes the old runtime. A
computer still on an old galopin keeps an entry Cerea no longer uses; the Connectors page says so.
Conversations that used the old tool still show their browsing steps.

## Settings (operators)

Administration, Assistant, **Browser use**. With `ENABLE_CONFIG_MANAGER` off, set the variables instead
(a saved value overrides the variable).

| Setting                       | Variable                   | Default         | Meaning                                                                                |
| ----------------------------- | -------------------------- | --------------- | -------------------------------------------------------------------------------------- |
| Allow browser use             | `CHAT_BROWSER_ENABLED`     | off             | Shows users the browser setup card and turns the health check on. Only exactly `true`. |
| Largest file (MB)             | `CHAT_BROWSER_MAX_FILE_MB` | 100 (1 to 1024) | The largest file the browser may download into a chat.                                 |
| Sites that need no approval   | `CHAT_BROWSER_SITES_ALLOW` | none            | Hosts where commit actions run without asking. One per line or comma-separated.        |
| Sites the browser may not use | `CHAT_BROWSER_SITES_DENY`  | none            | Hosts the browser refuses to open or act on.                                           |

Site entries are a host (`shop.example.com`), a wildcard (`*.example.com`) or a bare domain
(`example.com`, which covers its subdomains). A public suffix such as `com` or `co.uk` is refused, because
it would cover unrelated sites. Sites are told apart by the public suffix list, so two users' pages on a
shared host such as `github.io` are different sites; an IP address matches only itself. The deny list wins
over the allow list. An allow-listed site covers commits on it, not a commit that leaves for another site.
A download link, or a link with a commit word, that leads to another site, and a button that may
submit a form on its way to another site, need both sites on the allow list to run without asking.

`CHAT_BROWSER_MODEL`, `CHAT_BROWSER_MAX_STEPS`, `CHAT_BROWSER_MAX_TOKENS` and `CHAT_BROWSER_MAX_SECONDS`
belonged to the retired browsing agent and are ignored: the chat's own model drives the browser, inside
the chat's turn budget.

### Cost and safety

The chat model reads the page itself, so a browsing task costs more tokens than the old browsing agent
did (page snapshots are trimmed: the latest three are kept in full). Browsing acts on users' accounts:
keep the site lists tight, and remember that a user's logins are in the browser profile on their computer.

## For developers

See `docs/dev/browser-use.md` (the gate, the migration, what was retired) and ADR 0144.
