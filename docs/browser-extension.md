# The Cerea browser extension

!!! info "For users; administrators, see the last section"

    Letting the assistant work in the Chrome or Edge you already use.

With the extension, the assistant can do a task in the Chrome or Edge browser you already use, signed
in as you are, without installing anything else on your computer. It works in one tab group of that
browser and nowhere else. What you can ask for, and when Cerea asks you first, is in [Letting Cerea
use a browser](browser-use.md); the differences are listed below.

## Install

The extension is not in a browser store. You load it from a folder.

1. In Cerea, open **Resources → Local connectors**, and choose **Download the extension**. Unzip the
   file into a folder of its own and keep it: the browser reads the extension from there. **How to
   install**, beside the button, shows these steps and the address to sign in with.
2. In Chrome open `chrome://extensions`, in Edge `edge://extensions`, and turn on **Developer mode**.
3. Choose **Load unpacked** and pick the unzipped folder.
4. When you install it, the browser warns that the extension can use its debugger. That is how the
   assistant clicks and types in a page.

You need Chrome or Edge version 125 or newer on a computer: a phone or tablet cannot load it. To
update, download it again, replace the files in the folder and choose **Reload** on the extensions
page.

## Sign in

![The extension asking for the address of your Cerea.](assets/screenshots/browser-extension-setup.webp){ loading=lazy width=360 }

Click the Cerea button in the toolbar. A side panel opens. Type the address of your Cerea (if it ends in
`/chat`, you can leave that out), allow the extension to reach it when the browser asks, and sign in in
the tab that opens. The sign-in page may ask
you to approve this browser. The panel shows a code: if the page asks for one, enter it, and if the
page shows one, check that they match. For a Cerea on the same computer, type `localhost` or
`127.0.0.1`: `[::1]` is not accepted. The browser then
appears in Cerea under **Resources → Local connectors**, by its name, for example **Chrome on Windows**.
There is nothing to approve in Cerea.

It is on from the start: the assistant can use its Cerea tab group in any of your chats. To stop that,
turn off its switch. The assistant knows it as
**Browser · on** followed by its name. If you sign out and sign in again to the same Cerea with the
same account, it is the same entry, on or off as you left it. After you **Remove** it, signing in again adds
a new one, switched on. Some identity providers give no way to recognise you at the next sign-in:
with those the browser appears as a new entry each time, and you can **Remove** the old one.

To chat in the side panel, you also need to be signed in to Cerea in this browser. The tab you signed in
with goes on to Cerea for that by itself. If you are signed out of Cerea later, the panel offers to sign
in.

If the browser takes back the extension's access to Cerea or its sign-in page (for example, site access
set to **On click**), the panel shows **Allow access**. You stay signed in.

## The Cerea tab group

![The extension's panel: a chat with an approval card for a browser action.](assets/screenshots/browser-extension-panel.webp){ loading=lazy width=360 }

Opening the extension creates a tab group called **Cerea**, starting from a new empty tab.

- The assistant can see and use **only the tabs in that group**. Your other tabs are out of its reach.
- To share a page, drag its tab into the group. To take it back, drag it out.
- A page opened from a tab in the group joins the group. A pop-up window opens as a tab in the group,
  not as a window of its own. A new tab that you open yourself does not join, even while you are on a
  tab of the group, with Ctrl+T or by pressing Alt+Enter in the address bar.
- While the assistant is using the browser, the browser shows a bar saying that it is being debugged.
  The bar goes away after ten minutes without use.
- **Cancel** on that bar stops browser control. The assistant is told that you stopped it, and the
  extension stays out of your tabs until you choose **Resume** in the side panel. Signing out and in
  again, or closing the browser, also ends the stop. A request for your approval that is waiting in
  the chat closes by itself, and nothing is run.

## What it can and cannot do

It can open pages, read them, click, type, fill in forms and take screenshots. Cerea asks you before
anything that commits, as in [browser use](browser-use.md).

It cannot:

- use tabs outside the Cerea group, or open the browser's own pages, files on your computer or other
  extensions;
- use a tab on Cerea itself or on your sign-in provider;
- drag things on a page that holds a frame from another site;
- **upload** a file to a website, from the chat or from your computer;
- paste what is on your clipboard;
- **bring a downloaded file into the chat.** A file that a page downloads stays with your browser,
  usually in your Downloads folder;
- work while the browser is closed. Cerea then shows the browser as offline;
- do two tasks at once in one browser. A second chat is told the browser is busy;
- cancel a page that is already loading. **Stop** in the chat ends the answer, and the page finishes
  loading in the tab.

For uploads and downloads into a chat, use [the desktop app](browser-use.md) instead.

## Managed browsers

A browser managed by your organisation may not let you load an unpacked extension, or may turn off
developer tools. The extension cannot work there. Ask whoever manages the browser.

## Remove it

- In Cerea, open **Resources → Local connectors**, and choose **Remove** on the browser. It leaves your
  chats at once.
- In the browser, open the extensions page and remove **Cerea**. Then you can delete the folder.

**Sign out**, in the side panel's menu, disconnects the browser without removing the extension.

## For administrators

The extension needs browser use turned on (Administration, Assistant, Browser use) and local
connectors (`LOCAL_CONNECTORS_ENABLED`). Users need the same permission as for local connectors.
With the deploy kit's own proxy and sign-in there is nothing else to set up.

It signs in with the identity provider and client that galopin uses, by the device flow only: no
redirect URI is needed, but the client must allow the device flow and refresh tokens, and
`OIDC_MACHINE_FLOW` must not be `loopback`. Your own reverse proxy must let
`/api/v2/browser-extension/config`, the download `/api/v2/browser-extension/download` and the
WebSocket `/api/v2/code/browser` through (under `/chat`
with the deploy kit), and must not add `X-Frame-Options` or a framing policy of its own.

Cerea runs one browser engine for each browser in use: at most 20 per server and 3 per user,
each with up to 256 MB of heap. The server's temporary folder must allow executing files (not
mounted `noexec`). Connections still signing in are limited per client address, so behind your
own reverse proxy set `ADDRESS_HEADER` (the deploy kit does), or all users count as one.
