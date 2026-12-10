# Documents: writing and editing

When the assistant writes something to keep (a memo, a report, a guide), it appears in
the chat as a **document** card. Open it and the pane shows it as a finished page,
with headings, lists, tables, links, code and formulas. You can change it yourself,
ask the assistant to change it, or both, one after the other.

There is no Markdown to look at: the page you edit is the page you see.

![A chat with a one-page update open for editing in the side pane: a toolbar, a table, a formula and a checklist](assets/screenshots/office-document-light.webp#only-light){ loading=lazy }
![A chat with a one-page update open for editing in the side pane: a toolbar, a table, a formula and a checklist](assets/screenshots/office-document-dark.webp#only-dark){ loading=lazy }

## Editing it yourself

In your own chat, press **Edit** at the top of the pane.

- A **toolbar** stays at the top of the document: headings, bold, italic,
  strikethrough, code, lists, checklists, links, pictures, tables, code blocks,
  formulas, quotes and dividers. Select some words for a small toolbar below them, or
  type `/` on an empty line for a menu of everything you can insert.
- **Σ** (in both toolbars) starts a **formula inside a sentence**: it opens an
  empty formula at the cursor, or right after the words you selected, and you type
  the LaTeX in the box that opens (Enter closes it). Your words are never turned into
  a formula; only a selection that already is LaTeX (it contains `\`, `^` or `_`)
  becomes one. Press Σ with a formula selected to turn it back into text.
- A formula **on its own line** is a **code block** whose language is **LaTeX**:
  add a code block (or type `/` and choose **Equation block**), choose **LaTeX** in
  the block's language list, and the formula shows drawn under its code.
- **Done** saves your changes and closes the editor. **Cancel** closes it without
  saving (it asks first if you typed something). If you leave the document in
  another way (you open another one, or close the pane), what you typed is saved.
- On a phone the toolbar takes two rows and the keyboard moves the page up; tap
  the formatting buttons as you would on a computer.
- The toolbar works with the keyboard too: Tab moves between its buttons, Enter or
  Space presses one, and Escape closes the headings list.

![The / menu on an empty line, listing the blocks you can insert](assets/screenshots/office-document-slash.webp){ loading=lazy }

### Versions

Everything you change in one session of editing is **one version**, labelled
**Your edits**. The assistant reads your version, not the one it wrote before.
Opening the editor and closing it without changing anything makes no version.

Your edit also appears in the chat, on your side, where you made it: a card, **You edited
\<name\> · v2**, one for each time you edited. The assistant's card for the same document gets a
**Newer version** label. **Every card opens the latest version of the document, ready to edit**,
so you never land on a copy that is out of date. To see an earlier version, step back with the
arrows at the foot of the pane: it is read-only, and a line at the top says **A newer version
exists** with **Open it**. The same goes for a table you edit. If you delete earlier versions,
the card of a version that is gone says so and opens the current one. Your edits show in an
exported conversation as a short line (_Edited "Notes" by hand (v2)._); the card is not sent to
the assistant, which reads the latest text, yours included, as before.

### You and the assistant take turns

While the assistant is working on a document you have open, your editor saves what
you typed (as a version labelled **Before the assistant's changes**), stops and says
so. When the assistant has finished, the editor opens again on the result, with your
words in it. This works across windows: if you sent the message from your phone, the
editor on your computer follows by itself, without a reload.

![The assistant working on the document: the editor has gone to reading and says so](assets/screenshots/office-document-turns.webp){ loading=lazy }

### Pictures

Insert a picture from the `/` menu or the toolbar, or paste or drop one into the text.
It is stored as a file of the chat, the same as one you attach, with the same size
limit (30 MB), and it counts against the chat's files. Pictures can be PNG, JPEG, GIF or
WebP. Only you, and people you share the chat with, can open them.

## Word and PDF

![The Export menu: Download as Word, Download as PDF, Make a Word file in the chat](assets/screenshots/office-document-export.webp){ loading=lazy }

The **Export** button in the pane's header offers **Download as Word**, **Download as
PDF** and **Make a Word file in the chat**, which puts the Word file in the chat as a
card, to open, download or ask the assistant about. Word needs the document service and
a PDF that looks like the page needs the office profile (Gotenberg); without them the
export says that this deployment cannot make the file.

## Decks and tables

A slide deck and a table the assistant makes are edited the same way, in the pane. A table is a
grid you change cell by cell; a Markdown deck you present in the browser. Their export buttons
are **PowerPoint** (an editable file, with the speaker notes) and **Excel** (a styled workbook),
next to the PDF. See [Artifacts](artifacts.md#slides) and
[Word, Excel, PowerPoint and PDF files](office.md#from-a-deck-or-a-table-in-the-chat).

## Word files, and the Office editor

A document stays in the chat until you want a Word file: **Make a Word file in the chat** (above)
or ask the assistant for one. When you name Word, upload a file, need a template, tracked changes
or formulas, the assistant makes a real Word, Excel or PowerPoint file instead, and with an
[Office editor](office-editor.md) connected it opens for editing in the same pane. See
[Word, Excel, PowerPoint and PDF files](office.md).

## For administrators

Native documents need nothing to set up: the editor is part of the page and loads (about half a
megabyte, once) only when someone presses **Edit**. It makes no request outside the chat. What
the exports need:

| Export                                        | Needs                                                                                                |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Editing, versions, sharing                    | nothing                                                                                              |
| Word, PowerPoint and Excel                    | the document service (`cerea-documents`, on with the chat in the kit)                                |
| A PDF that looks like the page, a slides PDF  | Gotenberg (the `office` profile: on in `team` and `enterprise`, else `./configure --office-preview`) |
| Word, Excel and PowerPoint files, edited here | an [Office editor](office-editor-setup.md) (opt-in)                                                  |

Developer notes: [Native documents](https://github.com/paoloviviani/Cerea/blob/main/docs/dev/native-documents.md).
