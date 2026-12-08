# Documents: writing and editing

When the assistant writes something to keep (a memo, a report, a guide), it appears in
the chat as a **document** card. Open it and the pane shows it as a finished page,
with headings, lists, tables, links, code and formulas. You can change it yourself,
ask the assistant to change it, or both, one after the other.

There is no Markdown to look at: the page you edit is the page you see.

## Editing it yourself

In your own chat, press **Edit** at the top of the pane.

- A **toolbar** stays at the top of the document: headings, bold, italic,
  strikethrough, code, lists, checklists, links, pictures, tables, code blocks,
  formulas, quotes and dividers. Select some words for a small toolbar beside them, or
  type `/` on an empty line for a menu of everything you can insert.
- **Done** saves your changes and closes the editor. **Cancel** closes it without
  saving (it asks first if you typed something). If you leave the document in
  another way (you open another one, or close the pane), what you typed is saved.
- On a phone the toolbar takes two rows and the keyboard moves the page up; tap
  the formatting buttons as you would on a computer.
- The toolbar works with the keyboard too: Tab moves between its buttons, Enter or
  Space presses one, and Escape closes the headings list.

### Versions

Everything you change in one session of editing is **one version**, labelled
**Your edits**. The assistant reads your version, not the one it wrote before.
Opening the editor and closing it without changing anything makes no version.

### You and the assistant take turns

While the assistant is working on a document you have open, your editor saves what
you typed (as a version labelled **Before the assistant's changes**), stops and says
so. When the assistant has finished, the editor opens again on the result, with your
words in it. This works across windows: if you sent the message from your phone, the
editor on your computer follows by itself, without a reload.

### Pictures

Insert a picture from the `/` menu or the toolbar, or paste or drop one into the text.
It is stored as a file of the chat, the same as one you attach, with the same size
limit (30 MB), and it counts against the chat's files. Pictures can be PNG, JPEG, GIF or
WebP. Only you, and people you share the chat with, can open them.

## Word and PDF

The **Export** button in the pane's header offers **Download as Word**, **Download as
PDF** and **Make a Word file in the chat**, which puts the Word file in the chat as a
card, to open, download or ask the assistant about. Word needs the document service and
a PDF that looks like the page needs the office profile (Gotenberg); without them the
export says that this deployment cannot make the file.

## For administrators

Nothing to set up. The editor is part of the page and loads (about half a megabyte,
once) only when someone presses **Edit**. It makes no request outside the chat.
Developer notes: [Native documents](dev/native-documents.md).
