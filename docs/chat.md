# Chat

!!! info "For everyone"

    Talking to the models your gateway exposes: chats, models, attachments, search, approvals, memory and skills.

Cerea is a chat over the models the gateway exposes. Each call carries **your
own** sign-in token, so the quotas and the spend belong to you and your
billing group, not to the chat. What you can use is whatever the gateway
grants your groups: the model list, the search tier and the document reader
below are all per user.

## Language

The interface is available in English and Italian (Italiano). Cerea uses the
language you chose in **Settings → Application → Language**; if you have not
chosen one, it follows your browser's language, and falls back to English.
**Use my browser's language** in that list goes back to following the browser.
The assistant answers in whatever language you write to it, whichever language
the interface is in.

## Your billing group

![The user menu shows your allowance for the period.](assets/screenshots/user-menu-quota.webp)

![Settings, Usage tab: your allowance, quotas and spending.](assets/screenshots/settings-usage.webp)

Every request is billed to one of your groups, and that group decides what
you are offered: **the model list shows exactly what your current billing
group can use** — not every model your groups collectively hold. You choose
the group in **Settings → Usage**, and the model list follows the
choice at once; a model you had selected that the new group cannot use falls
back to the first one available, the way any model that disappeared from the
deployment does.

The same page is where your spend is shown — your own figures only: your
totals, your limits, and your share of a group limit that is charged to each
member separately. Limits that apply to the group or the deployment as a
whole are listed so you know they exist, without figures, because their
totals are not yours to see. If you manage a computer through the
[Agents panel](agent-machines.md), its billing follows the same rule, and
there it can also be set to follow this choice.

## Chats

![A new chat: the logo and name above the composer, with the starter suggestions.](assets/screenshots/chat-new-chat.webp)

The sidebar has the logo at the top (it goes home), then the **Chats | Recent |
Agents** switch (**Agents** only where [coding agents](agent-machines.md) are on)
and a **New chat**
button that follows it: in Agents it reads **New session**. In Chats, below are two
trees, **Projects** and **Chats**. At the foot are **Tools** and
**Resources**, then your name. Click your name for your menu: a small quota
summary (what you have spent against your limit, or the spend alone when there
is none; it links to Settings → Usage), **Settings**, **Admin** for
administrators ([Administering the chat](chat-admin.md)), **Console** where the
deployment has one and you may open it, the theme switch, **Reload** and
**Sign out**. Counts beside a tree's name appear when you point at the row.
Press Ctrl-K (⌘K on a Mac) anywhere to jump to a chat, project, agent session,
schedule or settings page by typing part of its name. A chat keeps
the model it was started with. Projects group chats that share
standing context and knowledge; each project has a page of its own, opened from
its row's `⋯` menu (**Project settings**). See [Knowledge and projects](knowledge.md).

A new chat opens on the logo and the product name (or a greeting), with the
composer under it. On a desktop, four starter suggestions sit above the
composer when an administrator has turned **Show starter suggestions on the new
chat screen** on ([Administering the chat](chat-admin.md#the-sections));
a phone never shows them. **Settings**, **Resources**, **Tools** and **Admin**
open as pages with the same header and a row of tabs under it; on a phone the
tabs become a switcher.

In each of the two trees the **name** is a link and the small **chevron** beside
it opens and closes the list: click **Projects** to see all your projects on a
page, **Chats** to open the chat list below, and the chevron to fold the
branch without leaving where you are.

**Recent.** The middle option of the switch is one list, newest first, of
everything you were last working in: chats (including chats inside projects,
marked with their project) and, where agents are on, agent sessions (marked with
their computer and a dot that is green while it is connected). It holds what was
active in the last **48 hours**; when that is fewer than ten, the list is filled
up to ten with older items, so it is never nearly empty. A chat counts from the
last time you wrote in it or an answer finished (not from a rename or a move),
and a session from the last time it moved, as its computer reports it. A click
opens the chat, or the session, in the main panel; the sidebar stays on Recent. **New chat**, **Schedules** and
the rest around the list stay as in Chats. Without agent access Recent lists
chats only. It reads what the sidebar already has and asks the computers the
same way the Agents list does; nothing about your sessions is stored on the
server for it.

**Finding a chat.** The sidebar lists your recent chats. **Chats** opens a page
with all of them, newest first: the title, when it was last used, the model,
and the project it belongs to if it is in one. The search box is ready as soon
as the page opens; type part of a title and the list narrows. Capitals and
accents do not matter (`cafe` finds _Café Müller_), and what you type is taken
literally, so `c++` finds exactly that. What was said in the chats is searched
too, once you have finished a word: type a space, press **Enter**, or pause for a
moment. Chats found that way show a short piece of the message under the title,
with your words marked and who said it (you or the assistant). Chats whose title
matches come first, then the best matches in the text. Several words must all be
in the chat (not necessarily the same message); put them in quotes to find the
exact phrase (`"codice fiscale"`), or put `-` before a word to leave out chats that
have it. Words are matched whole and as typed, so `cat` does not find
_concatenate_, and there is no matching of other forms of the word (`run` does
not find _running_). A very long chat shows no snippet when the match is far into it,
but is still listed. Searching message text needs a signed-in account; without one,
only titles are searched. Only what you and the assistant wrote is searched, not
reasoning, tool results or the contents of attachments. Your own chats in projects
are included; a colleague's chats
in a project shared with you are in that project's page, not here. Click a row
to open the chat. Each row's `⋯` menu offers **Move to project…**,
**Remove from project** when the chat is in one, and **Delete**, which asks for
confirmation first, exactly as the sidebar's menu does.

**Titles.** Cerea names a chat after its first turn. If you do not like the
name, open the chat's `⋯` menu in the sidebar and choose **Regenerate title**:
it asks again, this time with the start of the reply to read. The item is not
there for a title you typed yourself, which Cerea never replaces. If a title
cannot be written (the model gives nothing, or titles are off in this
deployment) the current one stays and you are told.

Everything a chat does that has a cost is metered against your token:
the reply, the title Cerea generates from the first turn, reading a document,
embedding a passage, searching.

**When you reach a limit.** The reply that crosses your quota still completes; the next one fails with a message that says whose quota is used up ("Your monthly allowance of €10.00 is used up." or "Your group's monthly allowance of €10.00 is used up."), and points to Settings → Usage (or to your administrator where there is no Usage page). A spent quota is told apart from a short rate limit, which only asks you to wait; the same wording applies to sub-agents, images, voice, document reading and search. Where the deployment shows it, **Settings → Usage** says where you stand. If your deployment redacts personal data, names or numbers in an answer can come back as placeholders such as `<PERSON_…>`, and a message containing something your administrator blocks (an API key, say) is refused without being sent.

**When an answer stops on an error.** If a reply fails part-way (a spent allowance, an upstream failure, the turn limit), the text and tool steps written so far stay on screen with the error beneath them, and the assistant is sent exactly what you see. **Retry** answers again from scratch; the failed attempt is not shown to the assistant. **Continue** keeps it and asks the assistant to go on from where it stopped.

**How long one message can work.** The tool phase of one message stops after **80** rounds of tool calls, **20 minutes** or **2.5 million** tokens (input and output over all rounds), whichever comes first. Where the gateway says how large the model's context window is, it also stops when the next request would reach 95% of that window, or when the provider refuses a request that may be too large after at least one round of tool calls. The assistant then says that it stopped at the limit and what is left, and you can write "continue" to carry on from there. These limits are fixed, not settings. After a stop for the context window, very large results of the latest tools may be shortened and the reply's length limit lowered so that the answer fits; if the provider still refuses it, the reply fails with an error.

**What the model knows about time.** Every reply is generated knowing today's
date **in your timezone** (the one your browser reports), as one line at the end
of its instructions, and the exact time of day, which is added for the model only
to your latest message (never saved, never shown). The instructions, the tool
list and the earlier messages are therefore identical from one turn to the next,
which is what lets a provider's prompt cache serve them instead of reading the
whole conversation again each minute. The same goes for what a project's files or knowledge return for your
question: it is added to your latest message for the model, while the project's
instructions and pinned files stay with the system instructions. When you write after more than an
hour's silence, that message reaches the model with a short prefix such as
`(sent Sat 4 Oct 14:32, 3 hours after the previous message)`, so a chat picked
up a week later does not read as one sitting. The prefix is added for the model
only: it is never saved and never shown in the transcript.

**Archiving.** To tidy your lists without deleting a chat, open its `⋯` menu (in the sidebar, or on a row of the **Chats** page) and choose **Archive**. It takes effect at once: the chat leaves the sidebar's Chats and Recent lists, the **Chats** page and any project list, and nothing is deleted. Archived chats are under **Chats → Archived** (`/chats?tab=archived`), newest archived first, with the same search and paging as the Chats tab; each row has **Unarchive** and **Delete**. Search on the Chats tab leaves archived chats out, and search on the Archived tab looks only in them. An archived chat still opens from its address, and sending a message in it unarchives it. Archiving is for your own chats only, in a shared project too. **Archiving a chat that is in a project takes it out of the project**, the way **Remove from project** does (its files, knowledge and memory stay as that does), and **Unarchive does not put it back**: it returns as a normal chat, and you can move it into a project again. Archived chats still count toward retention and appear in your export (as `archivedAt`). Their artifacts leave the **Artifacts** tab until you unarchive the chat, and a schedule that targets an archived chat keeps running (and posting to the chat does not unarchive it).

**Deleting.** Deleting a chat removes everything it stored: attachments
and the text read from them, code-run files, its indexed transcript, and
anything a long-retired version copied for sharing it. **Delete all
chats** includes chats inside projects. Deleting a **project** deletes the chats
you started in it, unless you tick **Keep the project's chats as regular chats**,
which returns them to your ordinary list. A daily sweep removes files
left behind by anything that failed or by older versions, after a 24-hour
grace period.

## Dictation

Where your administrator has chosen **Browser** dictation (see
[Voice](chat-admin.md#voice)) and your browser offers speech recognition
(Chrome, Edge and Safari, including Safari on iOS), a **microphone button** sits at the right of the message box,
here and in the agent composer. Click it (or Tab to it and press Enter) to
start dictating and click it again to stop; its label reads **Start dictation**
or **Stop dictation**, and while it listens it turns red and pulses.

- What you say appears in the box as you speak, at the caret (or at the end if
  you have not clicked in the box), after whatever you had already typed.
  Nothing is sent: you read it, fix it and press Send yourself.
- Dictation stops when you type, send, click elsewhere, leave the page, or when
  the browser ends the session after a silence.
- It listens in your browser's language. There is no setting for it: change the
  browser's language to change what it recognises.
- A short message appears if it cannot run: microphone access blocked, no
  microphone, no speech heard, or no connection to the browser's speech
  service.

With **Transcription model** dictation instead, the microphone records (a timer
shows how long, up to five minutes; it works in Firefox too), and when you
confirm, the recording is transcribed through the gateway as you and the text
is added to your message. That audio goes to the provider that serves the
transcription model, not to your browser's vendor.

When that model can transcribe live (the gateway lists it with the
`realtime_transcription` feature), the microphone streams instead: the words
appear in the message box while you speak, at the place you started from, and
you can keep typing or correcting. Stop finishes the last words and leaves the
text in the box; nothing is sent until you send it, and the message is marked as
dictated. The audio goes through Cerea's server to the gateway as you, and is
not stored. If live dictation cannot start, that recording is made and
transcribed as a file; if the connection breaks midway, the text so far stays.
The agent composer does the same. Live mode has a 30 minute limit.

!!! warning "Your browser may send the audio to its vendor"

    Cerea ships no speech model and never receives the audio: your browser does
    the recognition. Chrome, Edge and Safari send what you say to their vendor's
    cloud service for it (so dictation needs a connection, and the vendor's
    privacy terms apply to that audio). **Firefox** has no speech recognition,
    so the button is not shown there. If that matters to you, type.

## Appearance

Your messages sit on the right in a light bubble (in dark mode a deep shade of
your accent colour, navy for the default Blue), at most 85% of the width, so
your turns and the replies are easy to tell apart when you scroll. The
assistant's replies have no bubble or border: they run down a narrow reading
column on the left. A long message of yours folds behind **Show more**. Text
is set in Inter, 16px in the chat.

![Settings, Application settings: Appearance.](assets/screenshots/settings-appearance.webp)

**Settings → Application settings → Appearance** has these choices:

- **Theme:** System, Light or Dark. Kept in this browser, so each device can
  differ.
- **Accent colour:** Blue, Violet, Teal, Green, Rose or Orange. It colours
  buttons, links and the selected chat.
- **Sidebar:** **Flat** blends into the page; **Contrast** (the default) stands apart as
  its own surface.
- **Background pattern:** **None** (the default), **Glow**, **Bold** or **Starlight**: a touch of
  your accent behind the page. Starlight moves: soft lights drift and small dots follow your
  pointer. It holds still when your system asks for reduced motion. All patterns are off while
  your system asks for reduced transparency or more contrast.

The accent colour, the sidebar and the background pattern are saved on your account and
applied before the page draws, so they follow you to every device.

Every combination keeps text and buttons at a contrast of 4.5:1 or better, in
light and dark.

## Models and effort

The model pill in the composer opens a list of models with a one-line
description each. With **ten models or fewer** it shows all of them. With more,
it shows a short list, the current model and the ones you picked recently (at
most six), with a search field, and **More models** opens the full searchable
picker. Changing the model in the composer changes it **for that
chat**.

For a model that thinks, **Effort** in the same pill offers the levels that
model takes, plus **Default** (the model's own). The pill itself shows only
the model name; the current effort is shown on the **Effort** row. Effort is per chat. A
preset that pins its own effort shows it read-only.

Which levels a model takes is declared by the administrator on the model's page in
the gateway console (**Reasoning efforts the model accepts**), because servers such as
vLLM do not say. The menu then lists exactly those, with **Off** and **Extra high**
where the model has them. A model with nothing declared offers **Low**, **Medium** and
**High**. A level you chose earlier that the model does not take (you switched model,
or the list changed) is shown, and sent, as the nearest level it does take: Medium
becomes High (or Low when High is not there), Extra high becomes High, and Off is only
sent to a model that has it. If a model still turns a level down, the turn ends with a
card that says so and lists what the model takes; **Change thinking level** switches
the chat to one of them and tries again, and the menu stops offering the rest for the
browser session.

The models themselves are managed in the **Resources** page's **Models** tab.
There, **Set as default** decides what a _new_ chat starts on: an open
chat keeps its own model. The list is the gateway's, and the switches
for a model's tools, vision and reasoning start from what the gateway
advertises for it; they are a default you can override, not a gate. (There is
no per-model system prompt any more: see below. Prompts that were stored per
model were dropped, not migrated.)

A model appears in the picker under the name your administrator gave it, when
the gateway carries one; otherwise under the id it is sent as. The two are
different on purpose — the id is what a request carries and what a chat
stores, so it never changes, while the display name is set on the gateway's
model page ([Administering the gateway](chat-admin.md)).

### Your own keys

If your group allows it, you can add your own providers and models in the
gateway console (**Your providers and models** in the Resources page's
**Models** tab opens it). Those models are private to you and appear in the
picker and in the Models tab with a **Your key** badge; their ids start with
`my/`. They work like any other model: chats, projects, schedules. A custom model
cannot be based on one. They use your own API key, so they are not counted against your
group's limits, and the usage is shown to you only.

### Custom models

The **Your custom models** section of the Models tab (Resources → Models) holds
two things you write yourself. (Custom models used to be a tab of their own; the
old address `/workspace?tab=custom` still opens here.)

**A global system prompt.** One text box, saved on your settings and sent with
**every chat message**, whatever the model. It is for chat only: the
[Agents panel](code-panel.md) and the titles Cerea generates never get it.
If your administrator has written instructions for every chat, they come
**before** yours and are shown above your box, read-only, as "From your
administrator". An administrator can choose not to show them: they still
apply, you just do not see them.

**Custom models.** A custom model is a name, a **base model** (any model you
can see, but not another custom model), a system prompt and an optional short
description. Names are unique among your own. Custom models are **private to
you** and are removed with your account.

- They appear in the model pill and in the models list **beside** the base
  models, marked _custom_ and named with their base, for example
  _Menu helper · GLM 5.3 Flash_.
- They inherit **everything** from the base: vision, tools, reasoning, the
  effort options and the per-model switches. Your effort choice goes to the base
  model.
- **The provider never hears of them.** A chat on a custom model keeps the custom
  model, but each message is sent to the base model.
- A custom model can be your **default** for new chats, and you can switch a
  chat to or from one like any other model.
- **Delete** one and its chats carry on, on its base model. If a base
  model leaves the gateway's list, a chat on a custom model built on it keeps
  working on the deployment's default model, and the tab marks the model as
  unavailable until you pick another base.

**What the model is told, in order:** the administrator's instructions (if
any), your global prompt, then the custom
model's prompt, then the project's standing instructions and context (see
[projects](knowledge.md)). Empty parts are skipped. Custom models are
chat-only: the Agents panel ignores them.

## Attachments

Attach a file with the composer's **+** (on a phone, it opens the file and photo picker), by dragging it onto the window, or by pasting: a long paste becomes a chip rather than flooding the box. Attachments wait above the message box as one compact row of small thumbnails (scrolling sideways when there are many), so the box and the send button stay in view. Files are
limited to **30 MB** each, except audio (up to **25 MB**).

- **Text files of any kind** are attached as they are, whatever the extension:
  `.drawio` (XML), `.excalidraw` (JSON), `.toml`, a `Makefile`, a log, source code. Cerea
  decides by the content, not the name: a file whose bytes are text (UTF-8, or UTF-16
  with a byte-order mark) is read by the model with its file name, and a large one is
  handled like any large text (a drawing or other XML or JSON counts as data). A file
  that is neither text nor an image, document or audio file (a program, an archive, a
  video) is refused with "This file type isn't supported". The same rule applies to chat,
  coding-agent attachments, project documents and knowledge bases. Attachments are only
  ever served as downloads, never rendered, so an uploaded `.html` or `.svg` file cannot
  run in Cerea.
- **Images** go to a model that can see them. Phone photos are turned upright first (their EXIF
  orientation is applied) and fitted to at most 2048 px on the longest side and about 5 MB, never
  enlarged, so small print in a photographed page stays legible; the sizes are per model (see
  [Image limits](chat-admin.md#image-limits)). The assistant can also look at an image again, or at
  one region of it at full resolution, with the `view_image` tool; each attached image carries a
  short `[image attached: /mnt/data/<name>]` line with its path, and `crop` accepts fractions (see
  [Images in tool results](chat-admin.md#images-in-tool-results)).
- **PDFs and Office documents** are bytes no model reads, so the gateway's
  document reader turns each into text. Word, Excel, PowerPoint, OpenDocument
  and EPUB files always go to the deployment's own reader, and old Word `.doc`
  files are read too, even when saved with a `.docx` name; only PDFs go to the
  reader an administrator chose, and a PDF whose chosen reader fails (a rate
  limit, say) is read by the local one. This happens **once, when you attach
  the file**, and the text is stored beside it. That is a billing decision:
  the reader is priced per page, so reading again on every turn would charge
  for the same twelve-page PDF on every question about it.
- **A scanned PDF** (pictures of pages, no text layer) is read **by the model**
  when the deployment's own reader is the one reading PDFs and the
  chat's model can see images: the reader renders the pages (at most
  the first 20, or as many as `CHAT_PDF_IMAGE_PAGES` allows, so a longer scan says "only the first 20 of N pages"), they are
  stored as attachments of the chat, and they are sent to the model
  exactly like images you attached, beside a note ("Scanned PDF name.pdf: pages
  1–N attached as images"). They are deleted with the chat. A model that
  cannot see images is told the PDF is a scan and that it needs an OCR reader or
  a model that reads images; if you switch to such a model later, the stored pages
  are not sent (the note says so) and are sent again if you switch back. When a
  remote OCR model is the PDF reader, it reads the scan itself and no pages are
  rendered. Whether a model sees images is its **vision** switch under
  Resources → Models.
- **Audio** (mp3, m4a, wav, ogg/opus, webm, flac; also the audio-only MP4 and 3GPP
  files phones record) is transcribed by the
  deployment's transcription model, **once, when you attach the file**, as you
  (it is metered per audio minute with your account), and the transcript is
  stored beside the file. The assistant reads the transcript, labelled with the
  file name and duration, never the sound. Click the file in the chat to
  play it and read the transcript. Audio may be up to 25 MB (about 25
  minutes of ordinary audio, the gateway's own limit); a recording the transcription service cannot take is kept
  and the assistant is told it has no transcript. The audio goes to the provider
  that serves the model and is not screened by redaction. Audio is not
  offered when no transcription model is available to you. What a file is
  comes from its contents, not its name or the type your browser reports, so an
  `.opus` or `.m4a` a phone gives no type is still taken. Raw AAC (`.aac`) is
  not supported: export it as M4A or MP3. A file with a video track is not
  transcribed.

**Transcribing a recording that did not arrive as an attachment.** When a transcription
model is available to you (the one that transcribes attachments), the assistant also has a
`transcribe` tool. It takes the name of an audio or video file already in the conversation: a
recording it downloaded or made in the sandbox, or one a connector returned. (It takes a file name,
not a URL: the assistant downloads the file in the sandbox first.) It accepts the audio types above
and MP4, MOV, M4V, 3GP, WebM and MKV video, sent as they are (nothing is converted), up to 25 MB, and
may name the language. It is called as you, so it is metered per audio minute with your account, your
model access groups and bill-to apply, and a privacy routing rule applies to the call as to any other.
The transcript comes back with the language and duration when the model reports them, is kept for
the conversation so asking again for the same file costs nothing, and is cut at 60,000 characters
(the assistant continues from where it stopped). A recording you attached already has its transcript,
which the tool returns without a new call. Without a transcription model the tool is not offered.

- **A document with no readable text** (a scan the reader could not make sense of) is not skipped silently. The assistant is told the file had no readable text, and why when the reader said, so it says so rather than answering as if nothing were attached.
- **Code the assistant runs** finds the chat's attachments at
  `/mnt/data/<name>`, with the text read from each beside it as `<name>.md`
  ([Python in the browser](pyodide.md#files-you-attach)). A long paste is a
  file there too, named `pasted-1.txt` (`pasted-1.json` when it starts like
  JSON), numbered in the order of the chat's pastes.

**Large attachments and pastes.** Text that would take too much of the model's
context window is not put into the prompt whole. When a message's text
attachments, extracted documents and pastes together pass **25% of the model's
window** (counted at four characters a token; a quarter of the default history
budget when the model reports no window), the largest ones are handed to the
model as a file: its name, size and line count, the first 3,000 and last 500
characters cut at line ends, and where the whole content is under `/mnt/data`
(for a document, its extracted text `<name>.md` and the original). The assistant
reads it with code, only as far as it needs: it filters, queries or summarises
structured data (JSON, CSV, logs) instead of printing it. For prose that has to
be read in full (to summarise or review it), it **asks you first** whether to
read it in chunks, and if you agree it reads chunk by chunk, using sub-agents
when the delegate tool is available. Earlier turns are judged the same way when
they are sent again. There is no setting for this. Where code cannot run (the
tool is off for you, the model or the deployment, or the file is over the
mount limits) the model gets the sample and is told plainly that the content is
too large for it and cannot be read here; it then suggests a model with a
larger window or shortening the content. Nothing is cut silently. Redaction
rules and what the transcript shows are unchanged.
The content is classed cheaply from its name, type and sample (data, prose or unknown): data is queried with code, prose (a markdown export, a document's text) is read and not parsed, and answered from its start and end, asking what to pick up when it is an earlier conversation; with no reported window, prose is inlined up to 200,000 characters.

**Previews, editing and converted files.** Click a file in the chat to open it in
the side pane. A document, table or deck the assistant wrote opens as a page you
can edit ([Documents](documents.md)), and where an [Office editor](office-editor.md) is
connected, your own Word, Excel and PowerPoint files open for editing too. A deployment with the document converter ([Office
previews](office.md)) shows Word, Excel, PowerPoint and OpenDocument files as a
PDF, and the assistant can **convert** a file already in the chat to a
PDF, or write Markdown or HTML out as one; the result is saved in the
chat like any file it produced. Without the converter, decks are drawn in
the browser and other Office files can still be downloaded.

Which model reads documents is decided by the **Knowledge** settings (an
administrator's choice, see [Administering the chat](chat-admin.md)); a
deployment can also point extraction at a reader directly
([Configuration](configuration.md)).

## Images

When your account has an image model, the assistant can draw pictures: ask for one in the chat ("a watercolour of a lighthouse at dusk, portrait"), or choose **+ → Create an image**, which starts your message with "Create an image of " and puts the cursor after it. Each picture appears in the chat as a file card with a download button, with the prompt it was drawn from. Image models often rewrite the prompt first; when this one did, the card shows the rewritten prompt too.

- **Cost.** Each image is metered to you, like any other model call, and billed to the [billing group](#your-billing-group) you have chosen. Images are cheap, but they are not free: ask for the variations you want and not many more.
- **Limits.** At most **4 images per turn**, counted across the assistant's calls in that turn. Sizes are square (1024 x 1024), landscape (1344 x 768) and portrait (768 x 1344), about one megapixel: image models deliver roughly that at most, whatever is asked, and the assistant is told the size that came back. It picks from your words ("a wide banner"). Pictures are usually JPEG.
- **Where they go.** The pictures are files in the chat, kept like any file the assistant makes (see [Storage](chat-admin.md#storage)), so you can ask for code that reads them, or for them to be put into a document. A model that can see images is shown what it drew, for that turn.
- **What leaves.** Your prompt goes to the provider that serves the image model; the gateway's redaction applies to it.
- **Asking first.** An administrator can make the assistant ask before each generation: you then get an approval card, as for [other tools](#tool-approvals). A [scheduled chat](#scheduled-chats) cannot answer one, so it cannot make images then.
- **When it is missing.** No "Create an image" item and no image tool means no image model is granted to your account. Ask an administrator.

## Web search and web fetch

![A chat answered with web search, showing the cited source.](assets/screenshots/chat-web-search.webp)

There is no web search button in the composer: the assistant searches the web
whenever it needs to, as long as an administrator has set up a search backend.
The search runs through the deployment's search backends and is metered to you.
If you would rather it never searched for you, turn off **Use web search when
available** in **Settings → Application**. It is on for everyone until you do,
and it applies to all your chats.

If you have no search backend (none in the gateway, or none granted to you),
the switch in your settings and the project default are shown disabled with
"Web search isn't set up on this deployment"; an administrator also sees where
to fix it. Nothing is offered that could not work.

Search is offered to the model as a tool call, so a model that cannot use tools
cannot search; the assistant says so instead of claiming it has no web access.
When you have turned search off but a backend is granted, the assistant knows
and tells you where to turn it back on.

This is the deployment's own search, not the model's. **Administration → Web
search** lists the search backends the gateway offers and lets an administrator
choose which one runs (`WEB_SEARCH_MODEL` in the environment overrides it).
With none chosen, or when you are not granted the chosen one, the gateway uses
your billing group's search policy, so the same question searches the same
sources whoever asks it.

The assistant can narrow a search when the backend supports it: results from
the last day, week, month or year, a language, only or never certain sites, and
the text of the pages instead of snippets alone. Which of these are offered
follows the search backend's own capabilities, which the gateway lists up front
for each backend; an option the backend does not act on is not offered, and if
the assistant asks for one anyway it is told it was not applied. Results show
their publication date when the backend knows it, and the backend's own warnings
reach the assistant. These options need a gateway with unified search (the
Pystino release after 0.34.1 that ships ADR 0136); on an older gateway the search
works as before, without them.
If the search backend's account is unfunded or its key is rejected, the
assistant tells you to ask the administrator instead of trying again.

Whether search is on for a turn follows your setting first: if you turned it
off, it is off everywhere. Otherwise a project that turns it off in its defaults
keeps it off for the chats inside that project, and everything else searches.

When you paste a link, or search finds one, the assistant can also **fetch the
page** and read it. Plain fetches and the headless browser both send `Accept-Language: en-US,en;q=0.9`, because some servers refuse a request that has none. Some sites stay empty until JavaScript has run. If the assistant reports a page as empty, your deployment may not have the headless browser that reads pages the way a browser does; that is an operator's choice.

Fetching refuses addresses on the deployment's internal networks, so a page or a
model cannot point it at internal services: the `10.0.0.0/8` range and the
`100.64.0.0/10` range that mesh VPNs such as Tailscale and NetBird use are
refused, and so are loopback, link-local and the other private ranges. An
operator who must fetch from an internal host can allow the first two with
`CHAT_FETCH_ALLOW_INTERNAL_NETWORKS` ([Configuration](configuration.md#web-fetch));
[connectors](connectors.md) are not covered by this rule and may reach them. The same
rule applies to **Attach from URL**.

## Tool approvals

![An approval card in a chat: what the tool wants to do, with Deny on the left and Allow for this chat and Allow once on the right.](assets/screenshots/chat-approval-card.webp)

Some tools act outside the chat, so by default (**Tools ask first**) they wait for you. A [connector](connectors.md) tool that only reads never waits: when its connector marks it read-only, it runs without a card in every chat, in [sub-agents](#plans-and-sub-agents), background tasks and scheduled chats, and the tool's details say it ran without asking. No setting turns this off. The mark comes from the connector, so add connectors you trust. (A [sub-agent](#plans-and-sub-agents) that needs your approval pauses and asks you the same way. A background task that needs it stops and waits for you: it ends "needs you", and the chat asks on its own card. A scheduled chat has nobody to ask, so the call is not run and the assistant is told the run is unattended and the call cannot be used; the run goes on without it.) When the assistant wants to open a page that neither you nor a search result supplied, or to use a connector tool that is not marked read-only, the answer pauses on an approval card showing what it wants to do and with what. You choose: **Deny** (on the left), **Allow for this chat** (this tool, for the rest of the chat) or **Allow once** (on the right). On a phone the buttons stack, with Deny last. If it wants several, you approve each one. A card you leave unanswered is **denied** when its time runs out.

The **shield** in the composer shows and changes the policy for **this chat
only**: it is a plain icon while the chat asks first, and says **Allow** (with a
tint) when you let tools run without asking. Click it to choose **Ask** or
**Allow**, or open **Default for new chats…** for the app-wide default, which lives
in your settings.

There are always two choices: **Ask** and one more. Your administrator decides whether
the other one is **Allow** (every call runs) or **Auto**. With **Auto**, a reviewing model
looks at each call that would change something and lets it run, or asks you with the usual
card when it is not sure. It reads what you asked for in this chat, in your own words, and
what the assistant did before the call. It never refuses a call by itself, and there are no reviewer
settings for you to change. See [Tool approvals in chat](chat-admin.md#tool-approvals-in-chat).
Python the assistant runs in the [in-browser sandbox](pyodide.md) never asks first: it runs in your own browser, with no network access, so it cannot act outside the chat.

## Location

Settings, Application, **Location** lets the assistant know where you are, so
answers about weather, local time, nearby places and units fit without you
typing it each time. It is off by default, and there are two ways to turn it on:

- **A place I type**, for example "Torino, Italy" (up to 100 characters, one
  line).
- **From this device**, which uses the browser's location permission. The
  browser asks only when you choose this option. Coordinates are rounded to
  about 1 km and read again whenever you open a chat. They stay in your
  browser and travel with each message; the server does not store them. If the
  permission is denied or the device cannot tell, the setting stays but nothing
  is shared.

While sharing is on, one line goes to the model provider with every chat
message, for example `The user's location (shared by them): Torino, Italy,
timezone Europe/Rome.` The line includes your browser's timezone. It is not
saved on the messages and the server never adds it to tool calls: the model
sees it as context and decides when it matters. It applies to chats only, not
to the /code panel or to title generation.

## Plans and sub-agents

With a model that can call tools, the assistant keeps a **plan** for work with
several steps: a short list of steps, one in progress, ticked off as it goes.
The plan card shows it live and stays in the finished message. A plan has at
most 20 steps, with one in progress at a time, and the assistant rewrites it
whole on each update (it keeps a one-paragraph statement of your goal beside it,
folding in corrections as you make them). It belongs to the chat, so the
assistant sees its current plan again on your next message and revises it when
the request changes. For a simple question there is no plan. The plan is the
assistant's own working list: there is nothing to approve, and it does not
change what the assistant may do.

The assistant can also hand a self-contained sub-task to a **sub-agent**: a
second run of a model, in a fresh context, that sees only the brief it was
given and gives back only its final answer. Each one is its own card in the
message, with a title, the model it runs on, a live line for what it is doing
("searching ...", "reading ...") and, once done, its answer and the list of
steps it took. The assistant starts one with its `delegate` tool, and several
`delegate` calls in one step run side by side.

To see what a sub-agent did, choose **Open transcript** on its card, or open it
from the **Helpers** list in the **In this chat** panel. The transcript shows in
the side pane what it was asked, what it wrote, and each tool call: open a call
for its arguments and result; a call that failed or was refused shows why
without opening it. It updates while the sub-agent works. Passwords, tokens and
keys that are recognised are hidden, very long results are shortened, and the
transcript is kept as long as the chat (it is part of your data export). Sharing
an artifact or a file never shares it. A sub-agent you moved to the background is
listed under **Background work** instead.

- **Which model.** By default the chat's model. The assistant may pick
  another tool-capable model you can use (never one of your custom models), for
  instance a cheaper one for a simple lookup. The card names the model it ran on.
- **What it can use.** The same server-side tools as the chat: web search,
  fetching pages, and the [connectors](connectors.md) you have switched on. It
  cannot run code in your browser, make a plan, or start sub-agents of its own.
- **Approvals.** A sub-agent uses a connector tool that its connector marks
  read-only, or one this chat already allows (you chose "allow this tool for the
  rest of the chat", or tools are auto-approved), without asking. When it wants
  a tool that writes or acts, it **pauses and asks you**: the approval card appears
  in the message, named after the helper that wants it ("Research helper" or
  "Helper" and its title), and the sub-agent's card says **Waiting for you**. Allow
  it and the call runs and the sub-agent carries on; deny it and the sub-agent is
  told you declined and carries on without it. "Allow for this chat" covers every
  helper from then on. Several sub-agents that wait at once ask one at a time, in
  order, and the message goes on once you have answered them all. The wait can
  last as long as you take (even past a restart of the server) and does not use up
  the sub-agent's 30 minutes or its tool calls. **Stop** ends a waiting sub-agent with the rest
  of the message. In a background task or a [scheduled chat](#scheduled-chats)
  nobody can answer: the tool is refused, and the assistant is told which one needs
  your approval.
- **Limits.** **Three** run at once (a fourth is refused until one returns) and
  one message may start **ten** in all; the eleventh is refused, and the assistant
  is told to finish the rest itself or say what is left. Each sub-agent stops after
  **100 tool calls** or **30 minutes**, whichever comes first (or when its model's
  context is full), and answers with what it has. It has no limit on tokens. Each
  one may read **20 web pages**, counted apart from the message's own 20 and from
  other sub-agents; after that it can still search, but not open pages. (Where a headless
  browser runs, reading a page's structure has a separate count of 20.) A page
  that could not be read for good (not found, refused, too large, behind a wall)
  is not fetched again, and one that timed out gets one more try. A sub-agent you
  move to the background, or continue there later, starts its counts again.
- **Long answers.** The time a sub-agent works does not count against the
  message's own time limit.
- **Stop.** The composer's **Stop** ends the message, and every running sub-agent
  with it.
- **Cost.** A sub-agent's model calls are billed to you like any message, and
  several in parallel use your quota faster.
- **Research.** Where web search is on, the assistant can start a **research**
  sub-agent: it plans queries, reads primary sources, cross-checks them and
  answers concisely with the sources it cites, saying where they disagree or are
  thin. It uses the web only.

An administrator can turn sub-agents off for the whole deployment, under
**Administration → Assistant → Sub-agents** ([Sub-agents](chat-admin.md#sub-agents)); the
assistant is then not offered `delegate` or `research`. Coding agents on your own
computers have their own, separate kind of delegation: see
[Delegating work](agent-machines-reference.md#delegating-work).

## Tools

**Tools**, at the foot of the sidebar (and in the phone's menu and the command
palette), is one page with three sections: **Schedules** (see [Scheduled chats](#scheduled-chats)),
**Document extraction** and **Transcription**. Every signed-in user has them; there is no role
to ask for. Each section has its own address (`/tools/schedules`, `/tools/extraction`,
`/tools/transcription`), and on a phone the sections are one switcher under the title.
A section that has nothing behind it says so instead of showing a form: no document
reader or no transcription model set up means an explanation (and who can fix it), and
Schedules is left out when an administrator turned scheduled actions off.

Both tools do on demand what the chat does with an attachment, as you: the file goes to the
gateway with your sign-in, so it is metered, limited by your groups, billed to your billing
group and subject to privacy rules exactly as in a chat. A privacy refusal is shown as the
reason. Whatever failed is shown in a sentence, never silently.

**Document extraction.** Choose a PDF, a Word, Excel, PowerPoint, OpenDocument or EPUB
file, or a PNG, JPEG or WebP image, up to **30 MB**, and get its text, as Markdown where the
reader provides it. For a PDF you can enter a page range (`3`, `2-4, 7`); a reader that
cannot read selected pages reads (and bills) the whole document, and the page says so and
cuts the text to your pages when it can. When you may use more than one reader, a picker
appears. Copy the text, or download it as `.md` or `.txt`. A very long text is shown cut on
the page; copy and download always give all of it.

**Transcription.** Choose an audio file (MP3, M4A, WAV, OGG/Opus, FLAC, WebM) or a video
file (MP4, MOV, M4V, 3GP, WebM, MKV), up to **25 MB** (the gateway's limit, about 25
minutes), and get its transcript. Pick the language when you know it; when you may use
more than one transcription model, a picker appears. Copy the text or download it as `.txt`.
The gateway returns text without timings, so there is no subtitle (`.srt`/`.vtt`) download.
Recording here is not offered: the message box already has dictation.

**Recent, and what is stored.** Each run of Document extraction or Transcription is kept as
an entry of your history, under **Recent** in its section, by the same rule as a chat's
attachments: **kept until you delete it.** An entry owns the file you uploaded and the
results read from it, stored like a chat's attachments (the same file store and the same size
limits: 25 MB for a recording, 30 MB for a document). It shows the file name, the date, the
tool, the size and the model or reader. **Open** shows the result again (copy or download it),
and puts the stored file back in the form: choose other options (another language, model,
pages or reader) and **Run again with these options** without uploading the file. The same
model, language and pages (or reader and pages) answer from the stored result, and nothing is
sent or billed a second time; other options add a result to the entry (up to 20 per entry).
A run that fails keeps nothing. The list shows your newest 20 entries; **Show more** loads
the next 20.

**Delete** removes the entry: the file, every result and anything cached from them, after a
confirmation, as deleting a chat deletes its attachments. The rest follows the chats too:
an entry is deleted with your account (erasure removes the rows and the stored files); when
two accounts are merged, the entries of the merged-away account move to the surviving one; and
the cleanup that removes the attachments of a deleted chat also removes the files of an entry
that is gone and the entries of a user who is gone. Chats have no retention setting, so
entries have none either. Another user never sees your entries: an id that is not yours
answers as one that does not exist. (The first release of Tools kept only a transcript cache
per account; it is removed by that cleanup, as it was only a cache.)

## Scheduled chats

Schedules live under **Tools** in the sidebar (`/tools/schedules`; `/schedules` redirects there).

![The Schedules page with a chat schedule and an agent schedule.](assets/screenshots/schedules.webp)

A **scheduled chat** sends a prompt of yours again on a timetable and lets the
assistant answer, with nobody at the screen: "every Monday at 08:00, summarise
the news on space travel", "every Friday, remind me to send the report". Every
signed-in user has them; they are not part of the coding agents. If the chat a
schedule posts to is open when a run starts, the run appears there by itself: the
message, the reply as it is written, and any approval card, with no reload.

**Making one.** Three ways:

- Open a chat's **⋯** menu in the sidebar and choose **Schedule…**. The
  editor opens on that chat.
- Open **Tools** at the foot of the sidebar, then **Schedules**, and choose **New schedule**. One page lists chat and agent schedules, each marked **Chat** or **Agent**; the filter (**All · Chats · Agents**) starts on the side you came from.
- Ask the assistant: "remind me every Friday at 4 pm to send the weekly report".
  It proposes the schedule on a card, with its name, timetable, where it runs
  and the prompt it will send, and the schedule exists only if you press
  **Create schedule**. There is no "allow for this chat" on that card:
  each schedule is confirmed by you, one at a time.

In the editor you give a name, the prompt, how often (every N hours, daily,
weekdays, weekly, or a cron expression; at least 15 minutes apart; read in the
timezone you choose), and where it runs:

- **Continue this chat** (the default): each run posts the prompt into the chat
  and the assistant answers there, with the chat's earlier messages as context.
- **New chat each time**: each run starts a new chat, titled with the schedule's
  name and the time, on the same model (and project, when it was made from a
  chat in one).
- **A dedicated chat for this schedule**: the first run creates a chat named after
  the schedule, on the same model (and project) as a new chat would have, and every
  later run posts into that same chat. Editing the schedule keeps the chat. If you
  delete the chat, the next run makes a new one; the schedule stays on.

You can also set it to stop after a number of runs (one run makes a one-time
reminder), switch it off and on, edit it, or press **Run now** to try it.

**What a scheduled run can do.** It runs as you, on the server, in the same way as
a message you send: your model access, quota, billing group and instructions
apply, and your connectors that run on the server, web search and fetching, and
the document tools work. Two things do not, because nobody is there:

- **No Python.** The sandbox runs in your browser, so a scheduled run cannot run
  code. The assistant is told so; it can still write code for you to read.
- **Tools that need approval depend on the schedule's permission mode**, which you
  set in the editor like a coding agent's: **Ask** (the default for a user on the
  manual approval setting) refuses every such tool, the way a sub-agent's are, and the
  assistant says that step needs you, whatever else you approved before. **Allow** (only
  for a user whose approval setting is "always allow") runs them as they would for
  you, under that setting and what the chat already approved. Content a run reads (a
  web page, a document, a connector's answer) can try to steer a tool, so choose Allow
  only for work you trust. A schedule is never looser than your own setting, and the
  assistant's own proposals are never looser than the chat's. Nobody can answer
  a question or a card in a scheduled run, so nothing waits for you.

Every scheduled prompt starts with one line you did not write, naming the
schedule, its timetable, when it last ran and the two limits above; the prompt
follows as you wrote it.

**Where the answer is.** In the chat. A chat a scheduled run answered in has a dot
in the sidebar until you open it, and, if you turned on **A scheduled run
finishes** under [Notifications](notifications.md), a notification says it
answered (or failed). Each schedule's **History** lists every run, fired or
not, and links to the chat. A run is **sent**, **skipped** (the previous turn in
that chat was still generating, so the next waits for its time), or **failed**;
three failures in a row switch the schedule off, with the reason shown on it.

**Background access.** A run has no signed-in session of yours, so it uses the
background access your sign-in leaves behind: your identity provider issues a refresh
token (the first sign-in on a browser asks for it, and your provider may show a consent
screen for it, once per browser), and Cerea keeps one per user, sealed, shared by your
browser sessions and your scheduled runs (the newest sign-in replaces the older). Runs
refresh an access token from it and call the models as you, so your quota, billing
group, redaction rules and model access apply and usage is yours. Signing out of one
device keeps it. If your identity provider refuses it (you were deprovisioned, or
revoked it), you are signed out. Your chat schedules stay on but show a warning and skip
their runs ("Skipped: sign in again") until you sign in again; signing in again restores the
access, the warning goes by itself and the next run goes ahead (skipped runs are not made up).
**Settings → Application → Background access for schedules → Stop**
switches your chat schedules off and stops them using it; it does not sign you out
(your sessions keep refreshing through it), and turning a chat schedule on again, or
signing in again, gives it back. Deleting your account removes it. If your identity
provider issues no refresh token, chat works as always but schedules explain that your
administrator has to allow refresh tokens. You may have up to 20 schedules by default;
your administrator can change that.

## Turn details and redaction

Under each answer, next to the copy and retry icons, a small **i** opens the
**turn details**: a popover on a computer, a sheet on a phone. It shows the
model's name, the input, output and reasoning tokens, the time to the first
token, the speed (output tokens per second, from the first token to the end),
the cost, and the time of the turn. Anything not known shows "—". The numbers
are measured where Cerea reads the answer and are kept with it, so they are
there after a reload. In a turn with tools, the tokens add up over the model's
calls, and over the calls of any helper (a delegated task or the browser agent)
the turn started. When a helper made calls, a **Helpers** row gives its share,
for example "41,200 in · 3,100 out"; the token rows above it are the totals.
The time to the first token and the speed are the chat model's only.

The **cost** is not known while the answer streams: the gateway settles it a
moment afterwards. So when the turn ends, Cerea reads it in the background and
keeps it with the answer, in the deployment's currency. Until then the details
show the cost the stream reported (the chat model's calls only), which the
settled figure replaces. If the background read found nothing, Cerea reads it
the first time you open the details of the answer (once), showing "…" when it
has nothing to show meanwhile. Every request of the turn is labelled
`turn:<answer id>` for the gateway (`x-pystino-tag`), and the cost is the
gateway's total for that label, the figure that counts toward your quota. It
adds up the model's calls of the answer, helpers' calls included, every round of a tool turn included,
and images the model generated during it. It does not include the conversation's
title (made beside the answer), a coding agent's work, or anything not metered
by the gateway (your own provider keys). If nothing has settled yet, Cerea
asks once more after about two seconds; if there is still nothing, or the
deployment has no gateway or its accounting is off, the cost shows "—" and
it is asked for again the next time the page is loaded.

The **i** is grey. When the gateway's redaction
hid values from the model it turns **yellow** and the overlay says "Values
hidden"; if the request was refused it turns **red** and says "Request
refused". Redaction is a gateway feature: with none configured, the dot stays
grey and the overlay has no redaction part.

The redaction part says what was hidden, for example: "Hidden from the model:
2 names, 1 fiscal code (admin rule "Cloud providers"); 1 record number (your
rule)." Each kind of value also shows what happened to it (restored in the
answer, kept hidden, or request refused) and where it came from (your message,
a tool result). Where the deployment has a console, **See all redactions**
opens its redactions page.

**Show hidden values in the turn details** (Settings, Application) is off by
default. When it is on while an answer is made, the overlay also lists each
hidden value as "original → kind". The values come from the gateway for that
answer only and are kept with the chat, where the original text already is.
They are never part of a Markdown export or the data export, which keep the
summary only.

This covers chats that go through the gateway, tool turns included. Coding
agent sessions have no turn details: their requests show in the gateway's log.

## Notifications

Cerea can send a notification to your phone or desktop when a long chat answer is
ready, or when one of your coding agents needs you or has finished, even with the
tab closed. It is off until you turn it on, per device, under **Settings,
Notifications**; see [Notifications](notifications.md).

## Memory

Memory keeps a few short **standing facts about you** and carries them into
every chat, so you need not repeat "reply in Italian". It is **off
until you turn it on** in your settings, because it writes things you said
into a store that outlives the chat.

- It is a **list, injected whole** on every turn, not a search: what the
  **Memory** tab of the Resources page shows is exactly what the model sees.
- A fact is at most 400 characters and you can keep 200. The prompt block has
  a character budget (1,500), and past it the **oldest** facts stop being
  sent, which the tab says.
- With memory on, you can just say it: "remember that I reply in Italian", "forget where I work". The assistant saves and removes facts itself, and you can add, edit and delete them on the tab, which shows who wrote each fact and in which chat.
- Turning memory off stops it being used and written, but does not delete the
  facts. Deleting happens on the tab.
- If your deployment has switched memory off, the tab is not there.

For memory that scales beyond a list, use a knowledge base
([Knowledge and projects](knowledge.md)); a project can also keep its own
shared [memory](knowledge.md#project-notes) and search its
[past chats](knowledge.md#past-chats).

## Skills

A **skill** is a set of instructions for a kind of task, written as a
`SKILL.md` file (a name, a description, and a markdown body), optionally with
files bundled beside it. The **Skills** tab of the Resources page adds them,
including from a zip of a skill folder, so a skill written elsewhere ports in
unchanged.

Every enabled skill's name and description ride each turn; the model loads a
skill's full text when the task matches, or you force it by writing
`@skill-name` in your message. Skills are personal (no sharing, no versions),
though an administrator can provide deployment-wide ones that everybody sees.

A skill is **instructions, never code that runs on the server**. If it needs
Python, the model runs it in the [browser sandbox](pyodide.md). A skill whose
workflow needs a shell is out of scope by design.
