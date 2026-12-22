# Word, Excel, PowerPoint and PDF files

Ask the assistant for a report, a workbook, a deck or a PDF and it makes the
file, saves it in the chat and shows it in the side pane. Give it a file of your
own and ask for a change, and it changes only what you named.

This page says what you can ask for, what you get and what it cannot do. The
last parts are for administrators. A document you want to write and edit in the
chat itself is a [native document](documents.md), not an Office file; and where an
[Office editor](office-editor.md) is connected, these files open for editing in the
side pane.

## When you get an Office file

By default the assistant keeps a document, a table or a deck **in the chat** as an [artifact](artifacts.md): text you can read and keep working on, a table you can edit, slides you can present. It makes a Word, Excel or PowerPoint file when you **name one** ("a Word document", "an .xlsx", "a PowerPoint", "a .pptx"), upload a file to change, give or ask for a template, need tracked changes for someone else, need formulas or a workbook (several sheets, formatting, charts), or want a deck to edit in PowerPoint. It never asks which; it makes the likelier one and says once that you can ask for the other. You can also go the other way from the chat: a Markdown deck's **PowerPoint** button and a table's **Excel** button download the same content as an editable Office file.

## What to ask for

- **A new file.** "Write a two-page report on the survey results as a Word
  file." "Make a budget workbook with a total row and a chart." "Build a
  ten-slide deck for the board meeting, with speaker notes." "Make a PDF
  handout."
- **A change to a file.** Attach a Word, Excel or PowerPoint file, or point to
  one the assistant made earlier, and ask: "Change 2025 to 2026 everywhere",
  "fix the total in B12", "move slide 5 to the front", "replace the logo".
- **A filled-in PDF form.** Attach a PDF form and say what to put in it:
  "Fill in this application with my details." See "Filling PDF forms" below.
- **A file from your template.** Upload a Word, PowerPoint or Excel template that
  has `{{placeholders}}`, and the assistant fills them in.
- **A look.** See "Styling by asking" below.

The assistant says what it made or changed and what it checked. It cannot see
the finished page, so open the file when the layout matters.

## What you get

A file card in the chat, with a preview, a download and a version list. Word,
Excel and PowerPoint files are real Office files: you can open and edit them
in Office. PDFs are made directly, so the same request gives the same file.

### Creating

The assistant writes a description of the document and the service builds it.
These can go in:

| Format     | What it can hold                                                                                                                                                                                                    |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Word       | headings, paragraphs with bold, italic, links and colour, lists, tables, images with captions, charts, quotes, code, a table of contents, page breaks, page size and margins, headers and footers with page numbers |
| Excel      | sheets, values, formulas, number formats, bold and fills, column widths, frozen rows, filters, tables, charts, pictures at a cell                                                                                   |
| PowerPoint | slides in six layouts, tables, pictures, charts, speaker notes, backgrounds and shapes (see "Designed slides")                                                                                                      |
| PDF        | the same as Word, except that charts are pictures                                                                                                                                                                   |

Pictures must be files the chat already has: an attachment, a chart the
assistant drew, or an image from the browser sandbox. The assistant never
downloads anything for a document. Only PNG, JPEG and GIF work.

### Editing

An edit can replace text, fill placeholders, set cells and formulas, change
table cells, add or swap pictures, and reorder, copy or delete slides. Word
edits can also be tracked changes, if you ask for them (see "Suggested edits
and comments"). The result lists what changed.

- All the changes in one request apply, or none do.
- Only the parts you named change. Everything else stays exactly as it was.
- **Every edit is a new version** under the same name. Your original is never
  changed, and the version list on the file card gives you the earlier ones.
  Making a file again under the same name also saves the next version.
- **Earlier versions stay reachable.** Version 1 is your original attachment (or
  the first file the assistant made), then 2, 3 and so on, and they keep their
  numbers. The assistant sees the list (when, which tool, one line on what
  changed) every time it outlines a file that has more than one version, and
  it can outline, read, look at, convert or **edit from** any earlier version
  by number, or as the "previous" one. An edit from version 1 is saved as the
  next version, with the earlier ones unchanged. To go back, ask it to restore
  a version: that version becomes the latest again, and the result says which
  one it started from.
  The numbers are the assistant's: it counts your attachment as version 1, and a
  version keeps its number even after older ones expire. The version list on
  the file card counts the files the assistant made, so its "v1" can be the
  assistant's version 2 when the file started as an attachment.
- **Code sees the latest version.** Every file of the chat (what you
  attached and what was made since, by the document tools or by code) is in the
  sandbox at `/mnt/data/<name>` as its latest version; earlier versions are not
  mounted there.

### Suggested edits and comments

By default the assistant edits a Word file **directly**: the new version has
the change in it. To review changes instead, ask for them: "suggest
changes", "show them as tracked changes", "give me a redline", "show me what
you changed". The new version then holds **tracked changes credited to
"Cerea assistant"**, so you can tell them from yours and from a colleague's:
replaced, inserted and deleted text, new or removed paragraphs, table cells
and rows, in the body, headers and footers. The text around a change keeps its
formatting, and tracked changes and comments already in the file stay as they
were.

- **Comments.** Ask for comments ("comment on the payment terms", "leave
  notes in the margin") and the assistant adds comments by "Cerea assistant"
  on a paragraph, on a stretch of text in it, or on a table cell. A comment
  does not change the text.
- **Accepting and rejecting.** Open the new version and review the changes in
  the editor you use:
  - **Word:** Review, then Accept or Reject on each change, or the arrow under
    Accept or Reject for all changes in the document. Filter by reviewer to
    find the assistant's.
  - **LibreOffice Writer:** Edit, Track Changes, Manage (Accept or Reject
    one change, Accept All, Reject All).
  - **The [Office editor](office-editor.md)** (Euro-Office), when your
    administrator has connected one: click a change to see who made it, then
    the tick (accept) or the cross (reject) on its balloon, or **Accept all
    changes** and **Reject all changes** in the Review changes menus.

  Or tell the assistant: "accept your changes" or "reject your changes"
  makes a new version with all of the assistant's changes accepted or rejected,
  and leaves other people's untouched.

- **Only Word.** Excel, PowerPoint and PDF files have no tracked changes that
  other programs show, so the assistant edits them directly and tells you what
  it changed. Swapping a picture cannot be tracked either; ask for it
  directly. Changes to formatting alone (bold, a style) are not tracked.

### Charts

A chart can be **native**, which stays editable in Office with its data in the
file, or a **picture**. Bar, column, stacked, line, area, pie, doughnut and
scatter charts are available. Word, Excel and PowerPoint can have either kind;
a PDF always gets a picture. If a native chart cannot be written, the file gets
a picture instead and the assistant says so.

### Styling by asking

The default style is neutral. To change it, say what you want in the request:

- fonts for body and headings, from a list of common Office fonts (Arial,
  Calibri, Cambria, Georgia, Garamond, Verdana and others);
- colours, an accent colour, heading sizes, spacing and table style.

There is no company template set up by the administrator. To use your own look,
upload a Word, PowerPoint or Excel file in the chat and ask for it: the
assistant takes the styles, headers and page setup from it (for a deck, its
layouts and fonts too). A PDF cannot use a template. Files with macros are
refused, and a file the assistant makes never contains macros or other active
content.

### From a deck or a table in the chat

A Markdown deck's **PowerPoint** button builds the file the same way: each slide in a real layout (a title slide, title and content, a section header), headings, bullets, a table, pictures, code and the speaker notes. A table's **Excel** button writes a workbook with a styled header, a filter, a frozen first row and fitted widths. Both need the document service and are hidden without it. Neither writes formulas: formulas in a workbook are computed only where the [Office editor](office-editor.md) runs.

### Designed slides

By default a deck uses six 16:9 layouts: title, title and content, section,
two columns, title only and blank. Text is 20 to 24 pt and never shrinks below
14 pt: when a slide has too much on it, the assistant splits it. Tables,
pictures and charts sit below the title.

For a more designed page you can ask for:

- **a background**: a colour, a two-colour gradient, or a picture, cropped to
  fill the slide;
- **shapes**: up to 40 on a slide (rectangle, rounded rectangle, ellipse, line,
  arrow, chevron or text box), placed on the slide in centimetres, for cards, a
  cover or a section slide; their text may be as small as 8 pt;
- **slide numbers**: on every slide but the first, bottom right, as a field, so
  moving a slide keeps the number right;
- **title size**: the deck's slide titles follow the theme's first heading size
  (36 pt by default).

Shapes with text stay fully on the slide. A decoration without text, such as a
big circle in a corner, may run off an edge as long as at least 0.5 cm of it
shows. The assistant gets a warning when text is hard to read on its background,
when a shape covers the title or body, or when text runs out of its shape onto
other text, out of a filled card or off the slide, and fixes it or tells you. A
short label in a box that is slightly too small, with nothing around it, is
not a warning.

To fix one slide the assistant rebuilds just that slide (or adds one after a
given slide) in your file, in the deck's own look, and nothing else in the file
changes. It reads the look back from the file: size, fonts, accent, title
style, the text colour and background most slides share, and whether the
slides are numbered. It says which values it could not recover and used the
defaults for. It can also move or resize a single shape.

If the request is refused, the message says which value was wrong and what is
allowed, so the assistant can correct it.

### A fancy deck: one request

Ask for a "fancy" deck, or say "make it look great", "something eye-catching" or
"show off", and the assistant designs a look for it and builds the deck in one
step. It does not ask which way you want. The look is a short design (dark or
light, accent colours that suit the subject, a heading and a body font, a
gradient, solid or panel background, a few decorative shapes) that the document
service turns into a real PowerPoint master and layouts (title, section, title
and content, two content, title only, a big-number page and blank) with real
placeholders, and a colour and font scheme. The deck is a normal, editable
PowerPoint file: new slides you add in PowerPoint match it, and the charts and
tables take its accent colours. The design is not left behind as a separate
file; if you want it for other decks, ask for "the template" and the assistant
saves it as a `.pptx` beside the deck (`<deck>-template.pptx`), which you can then
give back as the template of a new deck. Nothing runs in the sandbox for this.

Charts and tables in **any template** (yours or a designed one) now take the
template's own colours (accent 1 to 6, its text and background colours) instead
of fixed blue and orange, unless you or the assistant set colours explicitly.
Titles shrink to fit the template's title box (never below 20 pt; a title that
still cannot fit is reported), a section's subtitle goes in the template's small
text box, and the result warns when a content slide has no title of its own (the
deck-level `title` only names the file).

**Building on your deck.** A deck you upload is the best starting point: the
assistant either changes it in place (slides, text, pictures; everything else
stays as it was) or, for a new deck in the same look, uses it as the template, by
its own layout names. It never rebuilds an uploaded deck from scratch. Slides in
the uploaded deck are not copied into a new deck made from it; the result says so.

**Sample content** never carries real names: the assistant does not put your
organisation or any real person into example slides or documents unless you ask.

### Hand-drawn slides

A design that cannot be a template (free-placed one-off layouts, an infographic,
a timeline built from shapes) can still be drawn slide by slide in the browser
sandbox. Because that deck is harder to edit and new slides will not match it,
the assistant **asks first** ("This design can't be a reusable template. I can
draw it slide by slide, but it will be harder to edit and new slides won't
match. Go ahead?") unless you already asked for free-form or hand-drawn slides.
It says so in one line when it builds by hand, and a deck is made one way or the
other, never both. You can still ask for edits to a hand-built deck afterwards.

## Filling PDF forms

Attach a fillable PDF form (an AcroForm, the kind with boxes you can click and
type in) and tell the assistant what to enter. It first lists the form's
fields: each one's name, type, page, current value and, for a checkbox, a radio
group or a list, what it accepts, plus where the field sits on the page and what
it is for (the text beside it, or the column header above it in a table). It
matches your details to the fields by that label and position, never by the
order of their names, and asks you about anything unclear instead of guessing.
Then it fills the form and saves the result as a new version of the file; your
original stays as it was. It then looks at the page to check that every value is
in its box and fully visible.

- **Every kind of field, on every page:** text, checkboxes (including those
  whose "on" value is not "Yes"), radio groups, list and drop-down boxes
  (several choices where the form allows it).
- **Checked before anything is written.** A value a field does not accept (a
  radio option that does not exist, a text longer than the field's limit, a
  read-only field) is refused with what the field takes, and the file is not
  changed. All values go in or none do.
- **Checked afterwards.** The assistant reads every value back from the saved
  file and tells you the fields it filled, the ones left empty, the required
  ones still empty and any value that did not take.
- **Shown in any viewer.** The values are written so browsers, Acrobat, Preview
  and LibreOffice all show them.
- **Text fits its box.** Text wider than a narrow box (an amount, say) is shrunk
  to fit, down to 6 points; if it still does not fit, the assistant tells you
  rather than leaving it cut off.
- **Flatten is a copy.** The assistant never flattens unless you ask. Ask for a
  final copy and the values are baked into the pages in a separate file,
  `name-flattened.pdf`; the fillable form stays as it was (unless you ask for it
  to be replaced).

What it cannot do:

- **XFA forms** (Adobe LiveCycle) keep their values in a different place that
  this tool cannot fill. The assistant says so; Adobe Acrobat can fill them.
- **Signed PDFs** (a digital signature in the file) are refused, because
  filling would invalidate the signature. Fill a copy made before signing.
- **Other alphabets.** Text in forms is limited to Western European characters:
  accents and the euro work, Polish "Ł", Greek or Cyrillic are refused.
- **Official forms are never rebuilt.** If a form is damaged or lost, the
  assistant asks you to attach the original again; it does not make a lookalike.
- **Encrypted PDFs** (password-protected or restricted) are refused: remove the protection first.
- A PDF can be changed in no other way with these tools; merging, splitting,
  rotating and the like are the `pdf-tools` skill, in the browser.

### A scanned or printed form

A PDF with no fields (a scan, or a form with only lines drawn on the page) gets
its text written onto the page. The assistant reads where each label is (the
outline lists the page's text lines with their positions), looks at the page,
and places each value next to its label with `place_text`; it then checks the
picture and adjusts. The text is added to the page content and the file is saved
as a new version. This is best effort: positions come from the page's text, so
it works for forms that have text labels, and a form that is only an image is
placed by what the assistant sees. A PDF that has form fields is filled, not
written on.

Without the document service the `pdf-tools` skill fills the form in the browser
sandbox with the same checks and the same report, and writes onto a form without
fields with `reportlab` and `pypdf`.

## Previews

The side pane shows the file you open.

- **With the converter** (the administrator turned on Office previews), Word,
  Excel, PowerPoint and OpenDocument files open as a PDF, drawn the same on a
  desktop and a phone. Files the assistant makes are converted as soon as they
  are saved; others the first time you open them. The assistant can also
  convert a file in the chat to PDF, or write Markdown or HTML out as a PDF
  (the `convert_document` tool).
- **Without it**, a deck is drawn in the browser, one picture per slide. When it
  uses something the browser cannot draw (some charts, SmartArt, some effects)
  the pane says the view is approximate. Word files keep a simpler preview.
  Excel and other formats have no preview. The download is always there.

Every PDF, one you attached or received and one converted for a preview, opens
in the same viewer, on a desktop and a phone. Reading a file never changes it.

- **Pages.** Every page is there, drawn as you scroll to it. The box in the
  toolbar shows the page you are on: type a number to go to it.
- **Text.** You can select and copy it, and a screen reader can read it. A scan
  has no text unless it was saved with some.
- **Search.** The magnifier, or Ctrl+F (Cmd+F on a Mac) once you have clicked
  in the PDF. It counts the matches; Enter goes to the next one, Shift+Enter to
  the previous one, and Escape closes it. Elsewhere in Cerea, Ctrl+F is your
  browser's own search.
- **Zoom.** The page fits the width of the panel and keeps fitting when you
  resize it, until you zoom in or out. Links and the contents do not change it.
- **Contents.** A PDF with a table of contents of its own has a button that
  lists it.
- **Links.** A link inside the PDF jumps to its place. A web or email link
  shows you the full address and asks before it opens. Other kinds of link, and
  any script in the file, do nothing.
- **Forms and notes.** Filled fields and notes are shown. To type in the fields
  or add notes, press **Edit** (below), or ask the assistant (see above).
- **Passwords.** A protected PDF asks for its password.

"New tab" and "Download" stay in the header.

## Editing a PDF yourself

Open a PDF the assistant made in your chat, or one you attached, and press
**Edit**. The tools:

- **Highlight** selected text, or drag over an area, in one of five colours.
- **Text** written on the page, in a few colours and sizes.
- **Draw** freehand, choosing colour and thickness.
- **Image** from your device, with a description for screen readers.
- **Comment** on selected text or on an item you added.
- **Signature**: type it, draw it or use a picture. This puts a picture on the
  page. It is not a digital signature, and Cerea does not keep it: it is gone
  when you close the panel.
- **Form fields** can be typed in directly on the page.
- **Undo, redo and delete** for what you added.

**Save** makes a new version of the file and shows it; the earlier versions stay
in the list, and nothing is overwritten. While it saves, the file cannot be
changed. If the assistant made a newer version while you were editing, yours is
kept on screen and saving adds it as one more version. Until you save, "Download"
and "New tab" give the saved file, without your changes. If a save fails (no
connection, signed out, the chat's limit for saved files), your changes stay on
screen and **Download with my changes** gives you a copy that has them. You can
save one PDF at a time. Closing the panel, switching file or version, leaving the chat or
closing the tab asks before unsaved changes are dropped. **Stop editing** does the
same and returns to reading.

A file a run wrote into a folder (`out/report.pdf`) is saved under its name alone
(`report.pdf`), and the panel moves to it.

**A PDF you attached** (a contract to mark up, a form to fill) opens from its
message. Saving leaves the file you sent as it was and makes the next version,
shown in the file panel. The numbers count your attachment as version 1, so the
panel, which lists only what was made since, shows one fewer. If the file has a
newer version (you or the assistant saved one, or you attached another file with
the same name), the one in the message opens read-only, says so and, for a saved
version, offers **Open the newest version**. A file still in the message box, not
yet sent, is not editable.

**Edit** is offered only for the newest version of a PDF in your own chat. It is
not offered for:

- **Digitally signed PDFs**, because editing would break the signature. A form
  with an empty signature field nobody has signed can be edited.
- **Encrypted PDFs**, including ones that open without a password but restrict
  what may be done with them.
- **Older versions**, shared or read-only chats, and the PDF shown as a preview
  of a Word, Excel or PowerPoint file.

Editing adds to the page. It does not change or remove the text already there,
and it is not a way to redact: covering something leaves it in the file.

## The assistant looking at a file

When the chosen model can read images and the document service is running, the
assistant can look at pages of a Word, Excel, PowerPoint or PDF file in the chat
(the `look_doc` tool): after it makes or redesigns a deck or document it checks
the layout and fixes what is broken (text running out of a box, a cut-off table,
an empty slide). It can also read a scanned or image-only PDF, or a form, as it
really looks. This is for the assistant; you keep the preview above. For an image file (a photo, a scan, a chart the
assistant saved) the same models have `view_image`, which shows the picture, or one region of it cut
from the full-resolution original (`crop`, in pixels or fractions) or turned (`rotate`), so dense
print can be read in pieces.

### Sending a file to the document reader

A file you attach is read by the document reader (OCR) once, when it arrives. A file the
assistant gets another way (downloaded from the web, returned by a connector, or made in the
sandbox) has no text yet, so the assistant has `doc_extract`: it sends the file to the same reader,
chosen the same way as for an upload (your own reader setting, else the deployment's), and gets the
text back, for a scanned PDF, a photographed document (png, jpg, webp; not with `CHAT_OCR_BASE_URL`,
which reads PDFs only) or a long document where looking at page images would take many pictures.
It tries `doc_read` first when a file has a text layer, and uses `look_doc` for layout. Files are
limited as for uploads, and a privacy rule can refuse the read: the file is then withheld like a
refused upload (nothing reads it any more) and the assistant says so and does not retry.

Reading may be billed per page, like an upload, so it is bounded. A reader that takes a page
selection (a remote OCR model) is sent only the pages asked for, up to 40 per call; a remote
reader that does not (its model card says `page_selection: false`, as Eden OCR's, which bills the
whole document) is sent the whole document once, and every page it returns is kept, so later ranges
of the same file cost nothing; the local
reader reads the whole file and returns it as one text without page boundaries, which the assistant
pages through by character. A turn reads at most 200 pages in all; past that the assistant stops and
asks you. The text is kept for the conversation by the file's content and the reader that read it,
so asking again, or for pages already read, makes no new call, and calls made at the same moment on
the same file share one read. A file you uploaded returns the text from its upload (read by the
reader chosen then). A file the sandbox made itself stays on that sandbox's disk after a refusal: the refusal withholds the stored copy, not the sandbox's own files. Kept text is deleted with the conversation and, like an upload's text, is not
re-checked when a privacy rule changes later (the gateway's rules still apply to every chat request
that carries it). The tool is offered only where an upload would be read: a reader the gateway
provides, or `CHAT_OCR_BASE_URL`.

- **It looks sparingly.** At most 6 pages or slides per call, about 1,000 tokens
  or more for each, and not after small text edits.
- **Office files need the converter.** They are drawn by LibreOffice, like the
  preview, so fonts and line breaks can differ slightly from Microsoft Office:
  it spots a broken layout, not a pixel difference. Without the converter the
  assistant can still look at PDFs.
- **A text-only model is not offered the tool.** It has no way to see an image.
- **Some models take images but mishandle them inside a tool turn**, and some
  chat templates reject them. So the tool is offered only to a model whose
  "Images in tool results" capability is on:
  - **With Pystino**, the capability is on by default for every model that
    accepts images, and an administrator turns it off for one model in the
    console's model page. A Pystino version that does not list the capability
    at all changes nothing: the tool is offered to every model that accepts
    images.
  - **With a standalone or other OpenAI-compatible endpoint**, the tool is
    offered to every model that accepts images. To switch it off for one
    model, add `"toolImages": false` to its entry in `MODELS`, for example
    `MODELS='[{"id": "my-model", "toolImages": false}]'`. A `MODELS` entry
    with `"multimodal": true` for a model the listing shows as text-only is
    offered the tool too, and so is a text-only model when you force images on
    for a message: only an explicit "off" (the console switch or
    `"toolImages": false`) withholds it. An entry that gives its own
    `endpoints` is treated like a standalone endpoint.
- **A model that rejects the pictures does not break the turn.** If the
  endpoint refuses a request that carries pictures (a 400 or 422 answer, which
  can also mean the request was too long, so the cause is not assumed), the
  chat sends the same request once more without them, with a note that the
  images could not be sent. For the rest of that turn the assistant gets no
  more pictures: `look_doc` answers that images are not available on this
  model, and the assistant describes what it can from the text or tells you.
  Other errors (server errors, timeouts, rate limits) are not retried this way.
- Encrypted PDFs are refused.

## Limits

- **Size.** A request to the service may be up to 64 MiB, the description of the
  document up to 1 MiB, a picture up to 20 MiB and 40 million pixels, and a deck up
  to 200 slides, a workbook up to 100,000 cells and a chart up to 5,000 values.
  An edit may have up to 200 operations. A file to convert to PDF may be up
  to 30 MB.
- **Time.** One call is stopped after about 30 seconds of work (60 seconds in
  all). A very large file may need to be split.
- **Editing a deck:** you cannot add a native chart to an existing deck, edit
  a chart's data, or redesign layouts. Ask for a new deck instead.
- **Editing a workbook:** you cannot insert or delete rows, or add charts to an
  existing workbook. New formulas have no value until the file is opened in
  Excel; numbers the assistant quotes come from your data, not from a formula.
- **Editing a Word file:** footnote text, content controls and fields are
  not available, and formatting changes are not tracked.
- **Editing a PDF:** the assistant can only fill its form or write text onto its pages, and you can also
  add notes yourself ([Editing a PDF yourself](#editing-a-pdf-yourself)). Merging,
  splitting, rotating and similar work on an existing PDF is the `pdf-tools`
  skill, in the browser. A PDF may have up to 2,000 pages and 5,000 form fields.
- **PDF text.** Latin, Greek and Cyrillic render. Chinese, Japanese, Korean
  and Arabic do not, and the assistant says so.
- **Not checked by eye.** Nobody renders the page for the assistant, so it
  checks that the file is valid and reopens, and leaves the visual verdict to
  you.

## When there is no document service

If your administrator has not set up the document service, the assistant has no
document tools. The Word, Excel, PowerPoint and PDF skills then write the file
as Python in your browser (see [Python in the browser](pyodide.md)). That works,
but without the precise, all-or-nothing edits: a deck is built from a markdown
outline, and checks are less thorough. Ask your administrator if the tools are
missing.

## Editing in the browser

With an [Office editor](office-editor.md) connected, Word, Excel and PowerPoint files open in an editor in the
side pane, and the assistant and you work on the same file. [Setting up the Office editor](office-editor-setup.md)
is for administrators.

## For administrators

Two services are involved, both in the kit and both optional for the chat to
work.

| Service                         | What it does                                            | Setting                                                                                                                     |
| ------------------------------- | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `documents` (`cerea-documents`) | creates and edits Word, Excel, PowerPoint and PDF files | `CHAT_DOCUMENTS_URL`, `CHAT_DOCUMENTS_SECRET`; on with the chat                                                             |
| `gotenberg`                     | Office previews as PDF and the `convert_document` tool  | `CHAT_GOTENBERG_URL`; on in the `team` and `enterprise` presets; elsewhere off until you run `./configure --office-preview` |

The settings are in [Configuration](configuration.md) and the kit's runbook
([the deploy kit](deploy-kit.md)) covers resources, the secret and upgrading
from 0.29.x (run `./configure` once).

### The document service (`cerea-documents`, ADR 0103)

The tools `doc_outline`, `doc_read`, `doc_edit`, `doc_create` and
`doc_create_from_template` are offered only while `CHAT_DOCUMENTS_URL` and
`CHAT_DOCUMENTS_SECRET` are set and the service answers. The chat asks the
service what it can do, and builds the tools from the answer, so a new
operation in the service reaches the assistant without a chat release.
`doc_create` and `doc_create_from_template` are offered when the service reports
that it can create; `doc_edit` offers exactly the operations it lists. Without the
service, or with `CHAT_DOCUMENTS_URL` empty, the skills use their in-browser
methods.

The service parses untrusted files and descriptions, so the kit runs it on an
internal-only network with no internet access, a read-only filesystem, no
capabilities and CPU, memory and process limits, and every request runs in a
fresh process with its own limits. Its image is versioned with the chat. The
limits above are its defaults; the service's own settings (all prefixed
`CEREA_DOCUMENTS_`) are listed in `documents/README.md`.

### Office previews (Gotenberg, the `office` profile)

The `team` and `enterprise` presets include it (a 2.43 GB image); an existing
deployment keeps its profiles until you run `./configure --office-preview && docker compose up -d` in the kit.
(`--no-office-preview` removes it.) Previews are made the first time a file is
opened, except for files the assistant made, which are converted when they are
saved. A preview is kept in the chat's file store under the hash of the file and
a converter version, so identical files share one preview, an edited file gets
its own, and a new converter version in a release makes fresh ones. It is deleted with the last file that
uses it. If the converter cannot make a PDF, the browser preview is used.

`convert_document` is offered to models only while Gotenberg is configured. It
needs the converter, so without it nothing converts to PDF except the
document service's own PDF creation. Gotenberg parses untrusted files, so the kit
runs it on an internal-only network with no internet access, no published port,
no shared volumes, CPU and memory limits and timeouts.
