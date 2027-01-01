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

| You want to use                   | Set up                                       | Downloads and uploads |
| --------------------------------- | -------------------------------------------- | --------------------- |
| The Chrome or Edge you use now    | [The extension](#your-own-chrome-or-edge)    | No                    |
| The Cerea desktop app's own panel | [Nothing to set up](#the-desktop-apps-panel) | Yes                   |

The extension uses your existing sign-ins. The desktop app's panel keeps its own, so you sign in to
sites in it yourself.

**A computer without a screen, Firefox and Safari have no browser use.** You need Chrome or Edge with
the extension, or the desktop app.

Both need browser use turned on by your administrator, and permission to use
[local connectors](local-connectors.md). Coding agents are not needed.

!!! note "galopin no longer runs a browser of its own"

    Earlier versions could set up a separate browser with `galopin browser setup`. When you update
    galopin, that browser leaves your connectors; your other connectors stay. Its sign-ins remain in
    `<config-dir>/galopin/browser/playwright-profile` (or `browser/profile` for the oldest version)
    until you delete them with `galopin browser disable --remove-profile`. On a computer with the
    desktop app, `disable` also takes the app's browser away until the app starts again.

## Set up

### Your own Chrome or Edge

In Cerea, open **Resources → Local connectors**. The **Let the assistant use your browser** card has
**Download the extension** and the install steps ([Cerea browser extension](browser-extension.md)).
Load it, then sign in from its side panel. The assistant can use only the tabs in one tab group,
called **Cerea**.

### The desktop app's panel

In the [Cerea desktop app](agent-machines.md) the browser is the app's own panel. It is set up when
the app pairs your computer, and its **This computer** tab shows **Browser** checked. The panel opens
when a task starts. **Take over** gives you the page, and **Hand back to Cerea** returns it to the
assistant.

## Use it in a chat

1. In **Resources → Local connectors**, check that the browser's switch (**Use in my chats**) is on. The browser is called
   **Browser · on** followed by the computer or browser name. A newly connected one is on already.
2. Ask for the task, for example "Find the cheapest train to Milan on Friday on this site".

![Resources, Local connectors, with a connected browser listed.](assets/screenshots/connectors-browser.webp){ loading=lazy }

Each step the assistant takes shows in the chat. If several browsers are on, it uses the one marked
**Use for browsing by default** when that one is ready, otherwise another ready one.

**Open browser** lets you sign in or look at a page yourself, with no task. It is in the composer's
**+** menu (**Open browser…**, with an optional address) and on the computer's card in Local connectors. It
needs no approval. It is refused while a task holds the browser. A computer whose galopin is not yet
updated may still have a browser without a window: there it says **This computer's browser runs without
a window.**

## What the assistant can do

It can open pages, read them, click, type, choose options, drag, answer a page's questions, work with
tabs and take screenshots. It can also run a short script in a page, which asks first. It cannot use
your clipboard, read cookies or stored data, make raw network requests, or open addresses that are not
web pages (`file:`, `data:`, `blob:`, `mailto:`).

## What asks

| Kind       | Examples                                                                                                                                              | What happens |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| **Read**   | Scroll, wait, screenshot, open a page or a new tab, follow a link (to another site too), submit a search form that only fetches and stays on the site | Runs         |
| **Input**  | Type in a field, choose an option                                                                                                                     | Runs         |
| **Commit** | Submit a form, a pay or delete button, a download, an upload, a form sent to another site, accepting a confirmation                                   | **Asks you** |

Opening another site never asks, whatever the address holds. The risk: a page could trick the
assistant into carrying something from the chat to another site in an address, and no card would stop
that. An administrator can refuse sites (see [For administrators](#for-administrators)).

A download asks when the link is marked as one. A page or a link that answers with a file instead
downloads it without asking.

A button asks when its name means pay, buy, order, send, delete, remove, save, confirm, approve,
accept, post, share, reply, upload, publish or sign, or cancels something you have (a subscription,
order or booking). This works in English, Italian, Spanish, French and German.

- **Cancel** and **Apply** (and the Italian forms) ask only when they could submit a form, so **Apply
  filters** in a form asks too.
- Pressing Enter in a field asks when the button it would press would ask, except in a search box or a
  form that only fetches.
- Clicking a text field, opening a list, changing tab, or the minus of a passenger or guest counter
  ("Remove adult") does not ask, even when its name has one of those words.
- Enter on a suggestion highlighted in a list picks it. It asks when the suggestion has one of those
  words or holds a link, or when the field is in a form that submits.
- If the page changed and the element is gone, nothing is asked: the assistant looks at the page again.
- A button that is only a symbol (an arrow, a chevron, a `⋯` menu) does not ask unless it submits a
  form, downloads or is titled with one of those words.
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

- a button or link that submits a form (to another site too), has one of the words above or
  downloads: the same button on the same kind of page, even for another item (`/entries/12/edit` and
  `/entries/13/edit` are the same kind). It asks again if the form now does something else or has
  other fields;
- accepting a page's question: the same question on the same site.

It is **never** offered for anything that looks like money (a name, form or question such as "Pay",
"Order", "Book", "Subscribe" or an amount, or a checkout or payment page), for uploads, drags, key
presses, typing followed by Enter, a button with no name, a button inside a frame, your own tabs, or
something the browser could not read. Nothing is remembered after the task.

## Downloads and uploads

Only with the desktop app (not with the [extension](browser-extension.md)):

- **Downloads** become files of the chat, up to 100 MB unless your administrator changed it. A
  document or recording over 30 MB is not kept, and at most 5 files are taken from one action. A file
  a privacy rule withholds is listed as withheld and no tool can read it.
- **Uploads** send a chat file, or a file in a folder you share from your computer, to a website. You
  are **always asked**, and the card names the file and the site. Files outside your shared folders and
  withheld files are refused. A scheduled chat cannot upload.

## Stop, and one task at a time

**Stop** in the chat stops the browser calls. A long task also ends by itself at the reply's limits
(80 tool rounds, 20 minutes, the [token limit](chat.md#how-long-one-message-can-work) or a full
context window). The assistant then says where it got to, and you can write "continue".

Each browser does **one task at a time**. A second chat or background task is told it is busy.

## Sites that refuse automated browsers

Some sites show a bot check or refuse an automated browser, and Cerea does not try to get around it.
Solve it yourself (**Take over** in the desktop app, or in the browser window), then tell the assistant
to carry on.

## If something is off

| You see                             | What to do                                                                        |
| ----------------------------------- | --------------------------------------------------------------------------------- |
| **Browser: set up but not running** | Open the desktop app, or Chrome or Edge with the extension.                       |
| **Browser: not responding**         | Restart the desktop app. For the extension, see [its page](browser-extension.md). |
| No browser on a computer            | galopin runs none of its own: use the extension or the desktop app.               |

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
- Opening a site that is not denied never asks, in scheduled chats too, so the deny list is what
  limits where the browser goes (see the risk under [What asks](#what-asks)).
- The deny list checks the address asked for, not where the site then redirects. A page reached that
  way is refused at the next action on it.
- On an allowed site, commits run without asking in scheduled chats too, with nobody watching.
- An allowed site does not cover uploads or closing a user's own tab. A form sent to another site
  needs the site it goes to allowed. A download, or a button or link that commits and leads elsewhere,
  needs both sites allowed.

Browsing acts on users' accounts, and their sign-ins stay in the browser on their computer:
keep the lists tight. A browsing task also uses more tokens than a plain reply, because the chat's model
reads the pages.

The extension has server requirements of its own: see [the extension](browser-extension.md). The
computer's own limits on which browser tools exist cannot be loosened from Cerea.
