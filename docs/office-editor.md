# Office editor (Euro-Office)

When your administrator has connected an Office editor, a Word, Excel or PowerPoint file in your chat opens in
an editor in the side pane, instead of a preview. You change the file the way you would in Office, and the
assistant works on the same file: it sees what you changed, and you see what it changed.

If you do not see the editor, your administrator has not set it up (the file shows as a preview, and the
assistant still edits files as before). Administrators: [Setting up the Office editor](office-editor-setup.md).

## What you get

- **The file opens for reading.** Click a Word, Excel or PowerPoint file card, or open the file from the
  files list. On a computer it opens as a clean page (a header row, no toolbar) in about two seconds, with an
  **Edit** button above it. Press Edit to change the file; **Reading view** goes back. Untick "Open files for
  reading first" to open straight into editing.
- **Compact or full.** While editing you choose **Compact** (the tabs in one row, the toolbar behind them, no
  rulers, no side panel: the most room for the page in a narrow pane) or **Full** (the whole editor). Both
  choices are remembered, per user, in this browser. **Text view**, next to them, opens the file in the editor
  server's reflowed reading view (the one a phone gets) inside the pane: easy to read, with its own pencil to
  start editing. It is remembered too, and **Compact** or **Full** goes back.
- **Only your own chats.** The editor opens for files in chats you own. A link someone shared with you, or a
  chat you can only read, shows the preview.
- **Your changes are saved as you type, and kept as a version** (see below). Nothing is lost if you close the
  panel or the tab.

## Working with the assistant on the same file

- **The assistant sees your changes.** Type something, then ask: "read the title and fix the typos". Before it
  reads the file, the editor is asked to save what you have typed, so the assistant works on what you see, even
  if you have not pressed Save. It is told plainly that you edited the file ("The user edited this document in
  the Office editor"), so it does not guess who changed what.
- **You see the assistant's changes.** When the assistant edits the file, the editor reopens on its version by
  itself, as long as you have nothing unsaved.
- **If you type while the assistant is editing.** You may type after the assistant has read the file and before
  it saves its change. Nothing is overwritten: when you close the file, your changes are saved as a new version,
  the newest one, that says which version it started from, and the assistant's version stays in the list. The
  editor shows your version and says so. To go back to the assistant's version, open it in the version list and
  ask the assistant to restore it, or ask it to bring your change into its version.

## Suggested changes and comments

Ask the assistant for suggestions ("suggest changes to the second paragraph", "show me what you changed") and the
new version of a Word file holds **tracked changes by "Cerea assistant"**, plus comments if you asked for
them. In the editor, click a change to see who made it, and press the tick to accept it or the cross to reject
it; the **Review changes** menus accept or reject all of them, and the comments are in the Comments panel on the
left. Or tell the assistant "accept your changes" or "reject your changes". Without a request for suggestions the
assistant edits the file directly. See [Word, Excel, PowerPoint and PDF files](office.md#suggested-edits-and-comments).

## Versions

Every change to a file is a new version under the same name, and the file card lists them. The editor does not
make a version for every keystroke or every automatic save:

- **One editing session is one version.** You open the file, work, and close it: that is one new version.
- **Save** (the editor's Save button) keeps a version at once, in the middle of a session. Pressing it again
  with nothing changed adds nothing, and neither does closing right after.
- **When the assistant needs to read the file** while you have it open, what you have typed is saved as a
  version too (it says "Saved from the Office editor so the assistant could read it"), so the assistant's work
  has something fixed to start from.
- The assistant's own edits are versions as before.

Older versions open in the editor **read-only**: go to the latest version to edit.

## Two windows

The same file open in two windows of yours (two tabs, or your phone and your computer) is **one editing
session**: you edit together, and see each other's cursor, like two people in one document. It is saved as one
version when the last window closes. Another user cannot open your file in the editor.

## Phones

On a phone the editor is the phone editor, full screen in the side pane (it has its own reading view and its
own edit button, so Edit, Reading view and Compact/Full are not shown):

- **Word** opens in a reflowed reading view that fits the screen, with a round pencil at the bottom right to
  start editing. Tap the text after that and the keyboard comes up. (Before this release the pencil was hidden
  below the screen and the keyboard never came up.)
- **Excel** shows the grid with the formula bar, and **PowerPoint** a slide with thumbnails.
- The pane has the back arrow and the close button of every pane (see [Chat](chat.md)).

## When something goes wrong

- **The assistant read the file just as you typed.** The editor sends what you typed to its server about a second
  after you type it; if you ask the assistant in that second, it reads the file without your last words, and they
  are kept as the newer version when you close the file (the case above).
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
- The editor shows its own "what's new" tips the first time you open a file.
