# Letting Cerea use a browser

!!! info "For users; administrators, see the last section"

    How to let the assistant do a task in a real browser, what it asks you first, and what it
    cannot do.

With browser use, you ask for an outcome in the chat and the assistant works in a browser: it opens
pages, searches, filters, fills in forms, pages through results and reads what a page shows, signed
in as you are. **Cerea asks you before anything that commits**, such as paying, sending or deleting.

This is not how the chat [reads a web page](browser.md), which only fetches one address. Browser use
_acts_.

## Which browser

| You want to use                   | Set up                                                | Downloads and uploads |
| --------------------------------- | ----------------------------------------------------- | --------------------- |
| The Chrome or Edge you use now    | [The extension](#your-own-chrome-or-edge)             | No                    |
| The Cerea desktop app's own panel | [Nothing to set up](#the-desktop-apps-panel)          | Yes                   |
| A separate browser on a computer  | [galopin](#a-separate-browser-with-galopin)           | Yes                   |
| A server with no screen           | [galopin, headless](#a-separate-browser-with-galopin) | Yes                   |

The extension uses your existing sign-ins. The others keep their own profile, so you sign in to sites
in them yourself.

All of them need browser use turned on by your administrator, and permission to use
[local connectors](local-connectors.md). Coding agents are not needed.

## Set up

### Your own Chrome or Edge

In Cerea, open **Resources**, **Connectors**. The **Let the assistant use your browser** card has
**Download the extension** and the install steps ([Cerea browser extension](browser-extension.md)).
Load it, then sign in from its side panel. The assistant can use only the tabs in one tab group,
called **Cerea**.

### The desktop app's panel

In the [Cerea desktop app](agent-machines.md) the browser is the app's own panel. It is set up when
the app pairs your computer, and its **This computer** tab shows **Browser** checked. The panel opens
when a task starts. **Take over** gives you the page, and **Hand back to Cerea** returns it to the
assistant.

### A separate browser, with galopin

Use this for a computer without a screen, for downloads and uploads, or if you do not use Chrome or
Edge. It works on a Mac or on Linux, with or without a screen. You need Node.js 22.18 or newer
([nodejs.org](https://nodejs.org), or your package manager).

Run these commands on the computer, with your Cerea's address in place of
`https://cerea.example.org`. **Resources**, **Connectors** shows the first two with your address
filled in, under **Connect a computer** (**Set up a computer**, or **Add a computer** once you have
one).

```sh
curl -fsSL 'https://cerea.example.org/galopin/install.sh' | sh
~/.local/bin/galopin enroll --connectors-only --cerea 'https://cerea.example.org'
~/.local/bin/galopin browser setup
~/.local/bin/galopin browser enable
~/.local/bin/galopin run
```

Sign in to Cerea in your web browser once before this. The computer then appears under **On your
computers** by itself. If you already run galopin for coding agents, you only need `setup` and
`enable`.

| Command                   | What it does                                                             |
| ------------------------- | ------------------------------------------------------------------------ |
| `galopin browser setup`   | Installs and tests the browser. Run it again after a galopin update.     |
| `galopin browser enable`  | Offers it to Cerea. `--headless` never shows a window.                   |
| `galopin browser status`  | Says whether it is installed, offered and answering.                     |
| `galopin browser disable` | Takes it away. `--remove-profile` also deletes the profile and sign-ins. |

- An installed Google Chrome is used if there is one, with galopin's own profile, never yours.
  Otherwise a Chromium is downloaded into galopin's folder. Nothing is installed system-wide.
- With a screen, the browser has a window. With none, or with `--headless`, it has none: you cannot
  sign in by hand or solve a bot check in it.
- Some systems block the browser's sandbox (Ubuntu 24.04 and containers do by default). `setup` says
  so and `enable` then runs the browser **without its sandbox**: pages are not isolated from your user
  account. Use it only for sites you trust, or lift the restriction and run `setup` again.

To sign in to a site, do it once by hand in the window. The profile is
`<config-dir>/galopin/browser/playwright-profile`, and the assistant works in that session.

## Use it in a chat

1. In **Resources**, **Connectors**, switch on **Use in my chats** for the browser. It is called
   **Browser · on** followed by the computer or browser name. The desktop app's is on already.
2. Ask for the task, for example "Find the cheapest train to Milan on Friday on this site".

![Resources, Connectors, with a connected browser listed.](assets/screenshots/connectors-browser.webp){ loading=lazy }

Each step the assistant takes shows in the chat. If several browsers are on, it uses the one marked
**Use for browsing by default** when that one is ready, otherwise another ready one.

**Open browser** lets you sign in or look at a page yourself, with no task. It is in the composer's
**+** menu (**Open browser…**, with an optional address) and on the computer's card in Connectors. It
needs no approval. It is refused while a task holds the browser, and on a browser without a window it
says **This computer's browser runs without a window.**

## What the assistant can do

It can open pages, read them, click, type, choose options, drag, answer a page's questions, work with
tabs and take screenshots. It can also run a short script in a page, which asks first. It cannot use
your clipboard, read cookies or stored data, make raw network requests, or open addresses that are not
web pages (`file:`, `data:`, `blob:`, `mailto:`).

## What asks

| Kind       | Examples                                                                                                      | What happens |
| ---------- | ------------------------------------------------------------------------------------------------------------- | ------------ |
| **Read**   | Scroll, wait, screenshot, open or follow a link on the same site, submit a search form that only fetches      | Runs         |
| **Input**  | Type in a field, choose an option                                                                             | Runs         |
| **Commit** | Submit a form, a pay or delete button, a download, an upload, going to another site, accepting a confirmation | **Asks you** |

A button asks when its name means pay, buy, order, send, delete, remove, save, confirm, approve,
accept, post, share, reply, upload, publish or sign, or cancels something you have (a subscription,
order or booking). This works in English, Italian, Spanish, French and German.

- **Cancel** and **Apply** (and the Italian forms) ask only when they could submit a form, so **Apply
  filters** in a form asks too.
- Pressing Enter in a field asks when the button it would press would ask, except in a search box or a
  form that only fetches.
- A button that is only a symbol (an arrow, a chevron, a `⋯` menu) does not ask unless it submits a
  form, downloads, leads to another site or is titled with one of those words.
- Dragging, closing one of your own tabs, a script, and anything the browser cannot identify also ask.

![An approval card for a click, with a picture of the button and Allow again in this task.](assets/screenshots/browser-approval.webp){ loading=lazy }

The card says what will happen (for example "Click 'Pay €120' on shop.example.com"), why you are
asked, and shows a picture of the page. **Allow this action** runs that one action. **Deny** tells the
assistant it was refused. A card also appears in **Needs you** on every page, including on a phone, and
sends your **An agent needs you** [notification](notifications.md).

These cards appear even if you let other tools run without asking. A [scheduled
chat](schedules.md) has nobody to ask, so anything that commits is refused, except on a site your
administrator listed as needing no approval.

A script card also offers **Allow scripts in this chat**: scripts on any site then run without a card
until an hour passes without one, or 8 hours at most.

## Allow again in this task

Some cards offer **Allow again in this task**. The same kind of action then runs without a card until
the task ends. A task is one reply of the assistant (its helpers included), or one background task, on
one computer. If a reply pauses for another approval or a question, you are asked again.

It is offered for:

- a button or link that submits a form, has one of the words above, downloads or leads to another
  site: the same button on the same kind of page, even for another item (`/entries/12/edit` and
  `/entries/13/edit` are the same kind). It asks again if the form now does something else or has
  other fields;
- opening another site: that site, from the site you were on;
- accepting a page's question: the same question on the same site.

It is **never** offered for anything that looks like money (a name, form or question such as "Pay",
"Order", "Book", "Subscribe" or an amount, or a checkout or payment page), for uploads, drags, key
presses, typing followed by Enter, a button with no name, a button inside a frame, your own tabs, or
something the browser could not read. Nothing is remembered after the task.

## Downloads and uploads

With the desktop app or galopin (not with the [extension](browser-extension.md)):

- **Downloads** become files of the chat, up to 100 MB unless your administrator changed it. A
  document or recording over 30 MB is not kept, and at most 5 files are taken from one action. A file
  a privacy rule withholds is listed as withheld and no tool can read it.
- **Uploads** send a chat file, or a file in a folder you share from your computer, to a website. You
  are **always asked**, and the card names the file and the site. Files outside your shared folders and
  withheld files are refused. A scheduled chat cannot upload.

## Stop, and one task at a time

**Stop** in the chat stops the browser calls. A long task also ends by itself at the reply's limits
(80 tool rounds, 20 minutes, 2.5 million tokens or a full context window). The assistant then says
where it got to, and you can write "continue".

Each browser does **one task at a time**. A second chat or background task is told it is busy.

## Sites that refuse automated browsers

Some sites show a bot check or refuse an automated browser, and Cerea does not try to get around it.
Solve it yourself (**Take over** in the desktop app, or in the browser window), then tell the assistant
to carry on. A browser with no window cannot be helped this way.

## If something is off

| You see                                                   | What to do                                                                |
| --------------------------------------------------------- | ------------------------------------------------------------------------- |
| `playwright: not installed` in `status`                   | Run `galopin browser setup`.                                              |
| `(this galopin pins ...)` in `status`                     | galopin was updated: run `galopin browser setup` again.                   |
| `registered: no`                                          | Run `galopin browser enable`.                                             |
| `old runtime` in `status`, or **Browser: an old version** | Update galopin, then run `galopin browser setup`. Your sign-ins are kept. |
| `responding: no: ...`                                     | Read the reason; `galopin connectors test cerea-playwright`.              |
| **Browser: set up but not running**                       | Start `galopin run` on that computer.                                     |

## For administrators

Browser use is off by default. Turn it on in **Administration**, **Assistant**, **Browser use**, or
set the variables below (with `ENABLE_CONFIG_MANAGER` off; a value saved on the page wins). It also
needs local connectors (`LOCAL_CONNECTORS_ENABLED`), the users' `local_connectors` permission and
`CHAT_SECRET_KEY`. **Services** in Administration shows its status.

| Setting                       | Variable                   | Default | Effect                                              |
| ----------------------------- | -------------------------- | ------- | --------------------------------------------------- |
| Allow browser use             | `CHAT_BROWSER_ENABLED`     | off     | Offers setup to users. Only the exact value `true`. |
| Largest file (MB)             | `CHAT_BROWSER_MAX_FILE_MB` | 100     | Largest download into a chat, 1 to 1024.            |
| Sites that need no approval   | `CHAT_BROWSER_SITES_ALLOW` | none    | Commits on these sites run without asking.          |
| Sites the browser may not use | `CHAT_BROWSER_SITES_DENY`  | none    | The browser refuses to open or act on them.         |

Write one site per line or separate them with commas: a host (`shop.example.com`), a wildcard
(`*.example.com`) or a domain (`example.com`, which covers its subdomains). A public suffix such as
`com` or `co.uk` is refused. Hosts on a shared domain such as `github.io` count as different sites, and
an IP address matches only itself.

- The deny list wins.
- On an allowed site, commits run without asking in scheduled chats too, with nobody watching.
- An allowed site does not cover uploads, closing a user's own tab, or a commit that leaves for another
  site. A download, or a button or link that commits and leads elsewhere, needs both sites allowed.

Browsing acts on users' accounts, and their sign-ins stay in the browser profile on their computer:
keep the lists tight. A browsing task also uses more tokens than a plain reply, because the chat's model
reads the pages.

The extension has server requirements of its own: see [the extension](browser-extension.md). The
computer's own limits on which browser tools exist cannot be loosened from Cerea.
