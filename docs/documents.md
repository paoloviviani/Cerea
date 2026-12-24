# Documents: writing and editing

!!! info "For everyone"

    Writing and editing a document in the side pane, by yourself or with the assistant.

When the assistant writes something to keep (a memo, a report, a guide), it appears in
the chat as a **document** card. Open it and the pane shows it as a finished page,
with headings, lists, tables, links, code and formulas. You can change it yourself,
ask the assistant to change it, or both, one after the other. The page you edit is the page you see:
there is no Markdown to read.

Tables, slide decks, version history and share links are covered in [Artifacts](artifacts.md). To get
a Word, Excel or PowerPoint file instead, see
[Word, Excel, PowerPoint and PDF files](office.md).

![A chat with a one-page update open for editing in the side pane: a toolbar, a table, a formula and a checklist](assets/screenshots/office-document-light.webp#only-light){ loading=lazy }
![A chat with a one-page update open for editing in the side pane: a toolbar, a table, a formula and a checklist](assets/screenshots/office-document-dark.webp#only-dark){ loading=lazy }

## Editing it yourself

In your own chat, press **Edit** at the top of the pane.

- **Toolbar and menu.** A toolbar has headings, text styles, lists and checklists, links, pictures,
  tables, code blocks, formulas, quotes and dividers. Selected words get a small toolbar of their own,
  and `/` on an empty line opens a menu of everything you can insert.
- **Formula in a sentence.** Press **Σ** (**Inline equation**) and type LaTeX, then Enter. Your words
  are not turned into a formula unless the selection already is LaTeX. Press **Σ** on a formula to
  turn it back into text.
- **Formula on its own line.** Insert an **Equation block** (a code block in language **LaTeX**). The
  formula is drawn under its code.
- **Diagram.** A code block in language **mermaid** ([Mermaid](https://mermaid.js.org)) is drawn under
  its source. When you read the document, only the diagram shows.
- **Done** saves and closes the editor. **Cancel** closes without saving, and asks first. If you leave
  another way (open another document, close the pane), what you typed is saved.

On a phone the toolbar takes two rows. With a keyboard, Tab moves along the toolbar, Enter or Space
presses a button and Escape closes a list.

![The / menu on an empty line, listing the blocks you can insert](assets/screenshots/office-document-slash.webp){ loading=lazy }

### Versions

All you change in one editing session is **one version**, labelled **Your edits**. The assistant reads
your version. Opening the editor and changing nothing makes no version.

Your edit also shows in the chat as a card (**You edited · v2**), and the assistant's card for the same
document is marked **Newer version**. A card opens the latest version, ready to edit. Use the arrows
at the foot of the pane to see earlier ones: they are read-only and offer the newer one. A deleted
version's card offers the current one. Exported chats show your edits as a short line.

### You and the assistant take turns

While the assistant works on a document you have open, your editor saves what you typed (as a version
labelled **Before the assistant's changes**), stops and says so. When it has finished, the editor
opens again on the result, with your words in it. This works across your windows and devices.

![The assistant working on the document: the editor has gone to reading and says so](assets/screenshots/office-document-turns.webp){ loading=lazy }

### Pictures

Insert a picture from the menu or toolbar, or paste or drop one into the text. It is stored as a file
of the chat: PNG, JPEG, GIF or WebP, up to 30 MB. Only you and those you share the chat with can open
it.

You can also ask the assistant to put a picture in the document, for example the chart it just made or
a photo you attached. It has to be a file in the chat: one you attached, one the assistant made or one it
fetched from the web. If you later ask for a new version of the chart, ask for the document to be updated
too: a picture stays as it was placed.

Word and PDF files take at most 20 pictures, 20 MB together, and the assistant keeps to the same limit.

## Word and PDF

![The Export menu: Download as Word, Download as PDF, Make a Word file in the chat](assets/screenshots/office-document-export.webp){ loading=lazy }

The **Export** button in the pane's header offers **Download as Word**, **Download as PDF** and
**Make a Word file in the chat**, which puts the Word file in the chat as a card you can open,
download or ask the assistant about.

| In the document       | In Word                       | In the PDF          |
| --------------------- | ----------------------------- | ------------------- |
| Headings, text, links | real Word styles              | the same            |
| Formulas              | editable Word equations       | typeset             |
| Task lists            | check boxes you can tick      | boxes               |
| Pictures              | embedded                      | embedded            |
| Diagrams              | a picture, source as alt text | a picture           |
| Tables and code       | Word tables and styles        | the same, in colour |

- A formula Word cannot take appears as its LaTeX source, and the download says which one.
- A diagram needs the page renderer (the `fetch` profile). Without it, or if the source has an error,
  the export keeps the code block and says so. A document takes at most 20 pictures and diagrams.
- Pictures must be in the document. A link to a picture on the web is refused: an export fetches
  nothing from the internet.

## For administrators

The editor needs no setup. The exports do:

| Export                           | Needs                                                |
| -------------------------------- | ---------------------------------------------------- |
| Editing, versions, sharing       | nothing                                              |
| Word (also PowerPoint and Excel) | the document service (on with the chat in the kit)   |
| A PDF that looks like the page   | Gotenberg (the `office` profile)                     |
| Diagrams in exports              | the [headless browser](browser.md) (`fetch` profile) |

Gotenberg is on in the `team` and `enterprise` presets; elsewhere run `./configure --office-preview`.
Without it the document service makes the PDF, with formulas as pictures and matrices and aligned
equations as LaTeX source. Without the document service the export says it cannot make the file.
