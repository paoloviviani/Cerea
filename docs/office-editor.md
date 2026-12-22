# Office editor (Euro-Office)

!!! info "For everyone"

    Editing Word, Excel and PowerPoint files in the side pane, together with the assistant.

When your administrator has connected an Office editor, a Word, Excel or PowerPoint file in your chat opens in
an editor in the side pane, instead of a preview. You change the file the way you would in Office, and the
assistant works on the same file: it sees what you changed, and you see what it changed.

If you do not see the editor, your administrator has not set it up (the file shows as a preview, and the
assistant still edits files as before). Administrators: [Setting up the Office editor](office-editor-setup.md).

## What you get

![A Word file open in the Office editor in the side pane, with tracked changes by the assistant shown in the text](assets/screenshots/office-editor-light.webp#only-light){ loading=lazy }
![A Word file open in the Office editor in the side pane, with tracked changes by the assistant shown in the text](assets/screenshots/office-editor-dark.webp#only-dark){ loading=lazy }

- **The file opens for reading.** Click a Word, Excel or PowerPoint file card, or open it from the files
  list. Press **Edit** to change it; **Reading view** goes back.
- **Full or Text view.** **Full** is the page as a word processor shows it, with a compact toolbar while
  editing. **Text view** reflows it for easy reading, with its own pencil to start editing. Your choice is
  remembered in this browser. Pressing the current view again reopens it if the editor shows something else.
- **Only your own chats.** Shared and read-only chats show the preview.
- **Changes are saved as you type** and kept as a version (see below).

## Working with the assistant on the same file

You and the assistant take turns; you never type over each other.

- **While the assistant reads or changes the file**, the editor saves what you typed (even if you did not
  press Save), switches to reading and says "Cerea assistant is working on this file". A reply that does not
  touch the file leaves your editor alone.
- **When the reply is done**, the editor opens again for editing on the new version, even if the reply failed
  or you stopped it. If the server has a problem mid-reply, you get the editor back within a minute and a half.
- **The assistant is told you edited the file**, so it does not guess who changed what.
- **Your words are kept first**, as a version called "Before the assistant's changes".
- Every window and device of yours on the file goes to reading and comes back together.

## Suggested changes and comments

Ask the assistant for suggestions ("suggest changes to the second paragraph", "show me what you changed") and the
new version of a Word file holds **tracked changes by "Cerea assistant"**, plus comments if you asked for
them. In the editor, click a change to see who made it, and press the tick to accept it or the cross to reject
it; the **Review changes** menus accept or reject all of them, and the comments are in the Comments panel on the
left. Or tell the assistant "accept your changes" or "reject your changes". Without a request for suggestions the
assistant edits the file directly. See [Word, Excel, PowerPoint and PDF files](office.md#suggested-edits-and-comments).

## Versions

A version is saved when you press **Save a version** (you can name it) or the editor's Save button, when the
last window closes with changes, before the assistant changes a file you have typed in, and when the assistant
changes it (one version per reply). Older versions open **read-only**.

The same file open in two windows of yours is **one editing session**: you see each other's cursor, and it is
saved as one version when the last closes. Another user cannot open your file in the editor.

## Phones

![The phone editor showing a Word file with the assistant's tracked changes](assets/screenshots/office-editor-phone.webp){ loading=lazy }

On a phone the editor is the phone editor, full screen in the pane. It has its own reading view and edit
button, so Edit, Reading view and Full/Text view are not shown. **Word** opens in a reflowed view with a
round pencil to start editing (then tap the text for the keyboard), **Excel** shows the grid with the formula
bar, and **PowerPoint** a slide with thumbnails.

## When something goes wrong

- **A window slow to go to reading** (a background tab, a sleeping phone): what you type after the assistant
  starts is kept as a version of its own.
- **The editor is not available:** the file opens as a preview with a line saying so. Your administrator can
  see why on the Services page. Nothing you saved is affected.
- **Signed out while editing:** editing and saving go on. Sign in again to keep working with the assistant.
- **A session left open for more than a day** can no longer save. Close it and open the file again.
- **A file the editor cannot open** shows as a preview; the download works.

## What is not there yet

The assistant's edits do not appear live: the editor reopens on the new version when it is done.
