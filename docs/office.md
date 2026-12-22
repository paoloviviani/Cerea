# Word, Excel, PowerPoint and PDF files

!!! info "For everyone"

    Making and changing Office and PDF files with the assistant, and marking up a PDF yourself.
    The last section is for administrators.

Ask the assistant for a report, a workbook, a deck or a PDF and it makes the file, saves it in the
chat and shows it in the side pane. Give it a file of your own and ask for a change, and it changes
only what you named.

- **Mark up or fill in a PDF yourself:** [Editing a PDF yourself](#editing-a-pdf-yourself).
- **Write and edit text in the chat,** without an Office file: [Documents](documents.md).
- **Edit Word, Excel and PowerPoint files in the side pane:** the [Office editor](office-editor.md),
  where your administrator has connected one.

## When you get an Office file

By default the assistant keeps a document, a table or a deck **in the chat** as an
[artifact](artifacts.md): text you can keep working on, a table you can edit, slides you can
present. It makes a Word, Excel or PowerPoint file when you:

- name one ("a Word document", "an .xlsx", "a PowerPoint");
- upload a file to change, or give or ask for a template;
- need tracked changes for someone else;
- need formulas or a workbook (several sheets, formatting, charts);
- want a deck to edit in PowerPoint.

It never asks which you want. It makes the likelier one and says once that you can ask for the
other. From a deck or a table already in the chat, the **PowerPoint** and **Excel** buttons
download the same content as an editable file.

## What to ask for

- **A new file.** "Write a two-page report on the survey as a Word file." "Make a budget workbook
  with a total row and a chart." "Build a ten-slide deck for the board, with speaker notes."
- **A change.** Attach a file, or point to one the assistant made: "Change 2025 to 2026
  everywhere", "fix the total in B12", "move slide 5 to the front", "replace the logo".
- **A filled-in form.** Attach a PDF form and say what goes in it.
- **A file from your template.** Upload a Word, PowerPoint or Excel template with
  `{{placeholders}}` and the assistant fills them in.

The assistant says what it made or changed and what it checked. Open the file when the layout
matters.

## Editing a PDF yourself

In your own chat, open the newest version of a PDF, whether you attached it or the assistant made
it, and press **Edit**.

![A PDF in Edit mode: a filled form, a highlight, a comment and a signature.](assets/screenshots/pdf-edit.webp){ loading=lazy }

| Tool                   | What it does                                        |
| ---------------------- | --------------------------------------------------- |
| **Select and fill in** | Type straight into the form fields                  |
| **Highlight**          | Selected text, or a dragged area; five colours      |
| **Text**               | Write on the page, in four colours and sizes        |
| **Draw**               | Freehand, with colour and thickness                 |
| **Image**              | A picture from your device, with a description      |
| **Comment**            | On selected text or on an item you added            |
| **Signature**          | Type it, draw it or use a PNG or JPEG picture of it |

**Undo**, **Redo** and **Delete selected** work on what you added.

A **signature** is a picture placed on the page. It is not a digital signature, and Cerea does not
keep it for the next file.

### Saving

**Save** makes a new version of the file. Earlier versions stay in the list and nothing is
overwritten. Nothing is saved until you press it.

- Until you save, **Download** and **New tab** give the saved file, without your changes.
- **Stop editing**, closing the panel, switching file or chat, or closing the tab asks before
  unsaved changes are dropped.
- If a newer version arrives while you edit, saving adds yours as one more.
- If a save fails (offline, signed out, the chat's limit for saved files), your changes stay on
  screen. **Download with my changes** gives you a copy.
- A PDF of up to 50 MB can be saved, and it counts towards the chat's saved files. You can save one
  PDF at a time.

The assistant is told about the edit and, where the document service runs, can read your notes and
form values.

A PDF you **attached** opens from its message. Saving leaves what you sent unchanged and makes the
next version in the file panel, which counts your attachment as version 1. If a newer file with that
name exists, the one in the message opens read-only; for a saved version, **Open the newest
version** takes you to it. If you opened an attached PDF while the answer was still being written
and cannot edit it, close it and open it again once the answer has finished.

### What stays read-only

- **Digitally signed PDFs**: editing would break the signature. A form with an empty signature
  field that nobody has signed can be edited.
- **Encrypted PDFs**, including ones that open without a password but restrict what may be done.
- **Older versions**, shared and read-only chats, files not yet sent, and the PDF preview of a
  Word, Excel or PowerPoint file.

!!! warning "Covering is not redacting"

    Editing only adds to the page. It does not change or remove the text already there. A box or a
    drawing over something leaves it in the file, where anyone can still read it.

Editing has been tested in Chromium only, not in Firefox or Safari.

## What you get

A file card in the chat with a preview, a download and a version list. Word, Excel and PowerPoint
files open and edit in Office.

**Every edit is a new version** under the same name; your original is never changed. Making a file
again under the same name also saves the next version. Version 1 is your attachment (or the first
file the assistant made), and numbers stay the same after older versions expire. The card lists
only files the assistant made, so its "v1" can be the assistant's version 2.

The assistant can read, look at, convert or **edit from** any earlier version ("go back to version
2", "the previous one"). Restoring makes that version the latest again. Code the assistant runs sees
only the latest version of each file, at `/mnt/data/<name>`.

## Creating

| Format     | What it can hold                                                  |
| ---------- | ----------------------------------------------------------------- |
| Word       | headings, rich text, lists, tables, images, charts, quotes, code  |
| Excel      | sheets, formulas, number formats, filters, tables, charts, images |
| PowerPoint | six layouts, tables, pictures, charts, speaker notes, shapes      |
| PDF        | as Word, with charts as pictures                                  |

Word files can also have a table of contents, page breaks, page size and margins, and headers and
footers with page numbers. Excel can also have bold and fills, column widths and frozen rows.

Pictures must be files the chat already has (an attachment, a chart, an image from the
[browser sandbox](pyodide.md)), in PNG, JPEG or GIF. The assistant downloads nothing for a
document.

## Editing

An edit can replace text, fill placeholders, set cells and formulas, change table cells, add or swap
pictures, and reorder, copy or delete slides. All the changes in one request apply, or none do. Only
the parts you named change, and the result lists them.

## Suggested edits and comments

The assistant edits a Word file **directly** unless you ask to review: "suggest changes", "show me
what you changed", "give me a redline". The new version then holds **tracked changes by "Cerea
assistant"**: replaced, inserted and deleted text, paragraphs, table cells and rows, in the body,
headers and footers. Changes and comments already in the file stay.

Ask for **comments** ("comment on the payment terms") and they are added on a paragraph, a stretch
of text or a table cell, without changing the text.

Accept or reject the changes in your editor:

- **Word:** Review, then **Accept** or **Reject**.
- **LibreOffice Writer:** Edit, Track Changes, Manage.
- **The [Office editor](office-editor.md):** click a change and use the tick or the cross, or
  accept or reject all from the **Review changes** menus.

Or say "accept your changes" or "reject your changes": other people's are left alone.

Tracked changes are **Word only**. Excel, PowerPoint and PDF files are edited directly. Picture
swaps and formatting-only changes (bold, a style) are not tracked.

## Charts

A chart can be **native**, editable in Office with its data in the file, or a **picture**: bar,
column, stacked, line, area, pie, doughnut or scatter. A PDF always gets a picture. If a native
chart cannot be written, the file gets a picture and the assistant says so.

## Styling by asking

The default style is neutral. Ask for body and heading fonts (common Office fonts such as Arial,
Calibri, Cambria, Georgia, Garamond or Verdana), colours, an accent, heading sizes, spacing or table
style.

There is no company template set by the administrator. To use your own look, upload a Word,
PowerPoint or Excel file and ask: the assistant takes its styles, headers and page setup (for a
deck, its layouts and fonts). A PDF cannot use a template. Files with macros are refused, and a
generated file never contains macros.

## From a deck or a table in the chat

A Markdown deck's **PowerPoint** button and a table's **Excel** button (see
[Artifacts](artifacts.md#slides)) need the document service and are hidden without it. Neither
writes formulas.

## Designed slides

A deck uses six 16:9 layouts: title, title and content, section, two columns, title only and blank.
Text is 20 to 24 pt and never below 14 pt: a crowded slide is split.

You can also ask for:

- a **background**: a colour, a two-colour gradient or a picture;
- **shapes**, up to 40 a slide: rectangles, ellipses, lines, arrows, chevrons, text boxes;
- **slide numbers** on every slide but the first;
- a different **title size** (36 pt by default).

The assistant is warned about hard-to-read text, shapes covering content and text running out of
its shape or off the slide, and fixes it or tells you. It can also rebuild one slide, or move or
resize one shape, leaving the rest of your file alone.

## A fancy deck: one request

Ask for a "fancy" deck, or say "make it look great", and the assistant designs a look and builds the
deck without asking which way you want. The result is a normal PowerPoint file with its own master,
layouts, colour and font scheme, so slides you add in PowerPoint match it. Ask for "the template"
to get it as a separate `.pptx` for other decks.

**Your own deck or template** is the best start. The assistant changes the deck in place, or builds
a new one on its layouts; the slides of the old deck are not copied into the new one. Charts and
tables take the template's colours.

Example slides carry no real names unless you ask.

## Hand-drawn slides

A design that cannot be a template (a one-off layout, an infographic, a timeline of shapes) can be
drawn slide by slide in the browser sandbox. Such a deck is harder to edit and new slides will not
match, so the assistant asks first, unless you asked for free-form slides.

## Filling PDF forms

Attach a fillable PDF form (boxes you can click and type in) and say what to enter. The assistant
lists the fields, matches your details to them by label and position, asks about anything unclear,
fills the form as a new version and checks the page.

- Text, checkboxes, radio groups, list and drop-down boxes, on every page.
- A value a field does not accept is refused and nothing is changed.
- You are told which fields were filled, which are empty and which required ones are still empty.
- Text too wide for its box is shrunk, down to 6 points; past that the assistant tells you.
- Ask for a **flattened** copy to bake the values in. It is a separate file, `name-flattened.pdf`.

Not possible:

- **XFA forms** (Adobe LiveCycle): use Adobe Acrobat.
- **Digitally signed PDFs**: fill a copy made before signing.
- **Encrypted PDFs**: remove the protection first.
- **Other alphabets:** form text is limited to Western European characters. Polish "Ł", Greek or
  Cyrillic are refused.
- A damaged or lost official form is never remade: attach the original again.

### A scanned or printed form

A PDF without fields gets the text written onto the page, placed next to each label, and saved as a
new version. It is best effort: check the result.

## Previews

The side pane shows the file you open. With Office previews turned on by the administrator, Word,
Excel, PowerPoint and OpenDocument files show as a PDF, and the assistant can convert a chat file
(or Markdown or HTML) to PDF. Without it, a deck is drawn in the browser and may look approximate,
Word has a simpler preview, and Excel has none. The download is always there.

Every PDF opens in the same viewer:

- Type a page number to jump to it.
- Select and copy text (a scan may have none).
- Search with the magnifier, or Ctrl+F (Cmd+F) once you have clicked in the PDF.
- Zoom in or out, or fit to width. A **Contents** button lists the PDF's own table of contents.
- A web or email link shows the address and asks before opening. Scripts in the file do nothing.
- A protected PDF asks for its password.

## The assistant looking at a file

With a model that can see images, the assistant can look at pages of a file (at most 6 per call) to
check layout or read a scan. It can also zoom into or rotate an image. Office files are drawn by
LibreOffice, so fonts and line breaks can differ from Microsoft Office.

### Sending a file to the document reader

A file you attach is read by the document reader once, when it arrives. A file the assistant gets
another way (from the web, a connector or code) can be sent to the same reader for its text. Reading
may be billed per page. A reply reads at most 200 pages; past that the assistant stops and asks. A
privacy rule can refuse the read, and the file is then withheld like a refused upload.

## Limits

| What                   | Limit                                     |
| ---------------------- | ----------------------------------------- |
| Request to the service | 64 MiB, with a 1 MiB document description |
| Picture                | 20 MiB and 40 million pixels              |
| Deck, workbook, chart  | 200 slides; 100,000 cells; 5,000 values   |
| Edit                   | 200 operations                            |
| PDF to fill or read    | 2,000 pages and 5,000 form fields         |
| File converted to PDF  | 30 MB                                     |
| Time for one operation | about 30 seconds; split a very large file |

- **Decks:** you cannot add a native chart to an existing deck, edit a chart's data or redesign
  layouts. Ask for a new deck.
- **Workbooks:** you cannot insert or delete rows, or add charts to an existing workbook. New
  formulas have no value until the file is opened in Excel.
- **Word:** footnote text, content controls and fields cannot be edited.
- **PDFs:** the assistant only fills forms and writes onto pages. Merging, splitting and rotating
  are the `pdf-tools` skill, in the browser.
- **PDF text:** Latin, Greek and Cyrillic render. Chinese, Japanese, Korean and Arabic do not.
- **Not checked by eye:** a file that reopens correctly may still look wrong. Open it.

## When there is no document service

Without the document service the assistant has no document tools. Skills then write the file with
Python [in your browser](pyodide.md): checks are weaker, edits are less precise, and a deck is built
from a Markdown outline. Ask your administrator if the tools are missing.

## Editing in the browser

With an [Office editor](office-editor.md) connected, Word, Excel and PowerPoint files open in an
editor in the side pane, and you and the assistant work on the same file.

## For administrators

| Service                         | What it does                         | Settings                                      |
| ------------------------------- | ------------------------------------ | --------------------------------------------- |
| `documents` (`cerea-documents`) | Makes and edits Office and PDF files | `CHAT_DOCUMENTS_URL`, `CHAT_DOCUMENTS_SECRET` |
| `gotenberg` (`office` profile)  | Office previews and PDF conversion   | `CHAT_GOTENBERG_URL`                          |

- The document service starts with the chat in the kit. Its tools appear only while the URL and
  secret are set and it answers. Update it together with the chat.
- Gotenberg is on in the `team` and `enterprise` presets. Elsewhere, run
  `./configure --office-preview && docker compose up -d`; `--no-office-preview` removes it.
- Both parse untrusted files. The kit runs them on internal networks with no internet access, no
  published port and memory and CPU limits.
- The document service's own limits are `CEREA_DOCUMENTS_*` variables, listed in
  [documents/README.md](https://github.com/paoloviviani/Cerea/blob/main/documents/README.md).
- A reverse proxy of your own must allow uploads of 51 MB to `<base>/conversation/<id>/pdf-edit`
  for PDF saving (see [Deploying](deploy.md#your-own-reverse-proxy)).
- Looking at pages is offered to models that accept images. Turn it off for one model with its
  **Images in tool results** switch in the gateway console, or without a gateway with
  `"toolImages": false` in its `MODELS` entry.
