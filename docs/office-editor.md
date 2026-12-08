# Office editor (Euro-Office)

When your administrator has connected an Office editor, a Word, Excel or PowerPoint file in your chat opens in
an editor in the side pane, instead of a preview. You change the file the way you would in Office, and the
assistant works on the same file: it sees what you changed, and you see what it changed.

If you do not see the editor, your administrator has not set it up (the file shows as a preview, and the
assistant still edits files as before). Administrators: [Setting up the Office editor](office-editor-setup.md).

## What you get

![A Word file open in the Office editor in the side pane, with tracked changes by the assistant shown in the text](assets/screenshots/office-editor-light.webp#only-light){ loading=lazy }
![A Word file open in the Office editor in the side pane, with tracked changes by the assistant shown in the text](assets/screenshots/office-editor-dark.webp#only-dark){ loading=lazy }

- **The file opens for reading.** Click a Word, Excel or PowerPoint file card, or open the file from the
  files list. On a computer it opens as a clean page (a header row, no toolbar) in about two seconds, with an
  **Edit** button above it. Press Edit to change the file; **Reading view** goes back.
- **Full or Text view.** **Full** is the page as a word processor shows it. While editing it keeps the tabs in one
  row with the toolbar behind them, no rulers and no side panel, for the most room in a narrow pane: tap a tab to
  open its tools. **Text view** opens the file in the editor server's reflowed reading view (the one a phone gets)
  inside the pane: easy to read, with its own pencil to start editing. The choice is remembered, per user, in this
  browser, and **Full** goes back. Text view has a small "desktop mode" button of the editor server's own (it
  cannot be hidden); pressing it is the same as choosing **Full**, and **Text view** brings the reflowed view back.
  Clicking the view that is already chosen reopens it, which restores it if the editor ever shows something else.
- **Only your own chats.** The editor opens for files in chats you own. A link someone shared with you, or a
  chat you can only read, shows the preview.
- **Your changes are saved as you type, and kept as a version** (see below). Nothing is lost if you close the
  panel or the tab.

## Working with the assistant on the same file

You and the assistant take turns on a file; you never type over each other.

- **When the assistant starts on the file, the editor goes to reading.** If you ask the assistant to read or
  change a file you have open for editing, the editor saves what you typed (even if you have not pressed Save),
  switches to reading and says "Cerea assistant is working on this file". On a phone it is the phone editor's
  reading view. The Edit button waits. A reply that does not touch the file leaves your editor as it is.
- **When the reply is done, the editor opens again for editing**, on the assistant's version, where you left
  off. That also happens when the reply fails or you stop it. If something goes wrong on the server in the
  middle of a reply, the editor is yours again within a minute and a half.
- **The assistant sees what you typed.** It is told plainly that you edited the file ("The user edited this
  document in the Office editor"), so it does not guess who changed what.
- **Several windows or devices.** Every window of yours on the file goes to reading and comes back together.
- **Your words are kept first.** If you typed since the last version, they are saved as a version called
  "Before the assistant's changes" before the assistant changes anything, so you can go back to them.

## Suggested changes and comments

Ask the assistant for suggestions ("suggest changes to the second paragraph", "show me what you changed") and the
new version of a Word file holds **tracked changes by "Cerea assistant"**, plus comments if you asked for
them. In the editor, click a change to see who made it, and press the tick to accept it or the cross to reject
it; the **Review changes** menus accept or reject all of them, and the comments are in the Comments panel on the
left. Or tell the assistant "accept your changes" or "reject your changes". Without a request for suggestions the
assistant edits the file directly. See [Word, Excel, PowerPoint and PDF files](office.md#suggested-edits-and-comments).

## Versions

A file's versions are saved copies you can go back to. The editor does not make one for every keystroke or
automatic save. A version is saved when:

- **You ask for one.** Press **Save a version** (you can give it a name) or the editor's Save button, in the
  middle of a session. Asking again with nothing changed adds nothing.
- **You close the file with changes** (the last window closing is one version).
- **The assistant is about to change the file** and you typed since the last version: "Before the assistant's
  changes".
- **The assistant changes the file.** However many edits it makes in one reply, they are one version.

Older versions open in the editor **read-only**: go to the latest version to edit.

## Two windows

The same file open in two windows of yours (two tabs, or your phone and your computer) is **one editing
session**: you edit together, and see each other's cursor, like two people in one document. It is saved as one
version when the last window closes. Another user cannot open your file in the editor.

## Phones

![The phone editor showing a Word file with the assistant's tracked changes](assets/screenshots/office-editor-phone.webp){ loading=lazy }

On a phone the editor is the phone editor, full screen in the side pane (it has its own reading view and its
own edit button, so Edit, Reading view and Full/Text view are not shown):

- **Word** opens in a reflowed reading view that fits the screen, with a round pencil at the bottom right to
  start editing. Tap the text after that and the keyboard comes up.
- **Excel** shows the grid with the formula bar, and **PowerPoint** a slide with thumbnails.
- The pane has the back arrow and the close button of every pane (see [Chat](chat.md)).

## When something goes wrong

- **A window is slow to go to reading** (a tab in the background, a phone that went to sleep). The assistant
  waits a few seconds for it. Anything typed after that is kept as a version of its own, and the assistant's
  version stays in the list.
- **The editor is not available.** If it does not answer, the file opens as a preview with a line saying so.
  Your administrator can see why on the Services page. Nothing you saved is affected.
- **You were signed out while editing.** Editing and saving go on: the editor keeps its own session. The pane
  says you are signed out; sign in again to keep working with the assistant. Your changes are saved when you
  close the file.
- **A session left open for more than a day** can no longer save. Close it and open the file again (what the
  editor had before that is in the version list).
- **A file the editor cannot open** falls back to the preview, and the download always works.

## What is not there yet

- The assistant's edits do not appear live while you watch: the editor reopens on the new version when it is
  done.
