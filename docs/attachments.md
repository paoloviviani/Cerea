# Files, images and dictation

!!! info "For everyone"

    Attaching files and recordings, dictating, and having the assistant draw pictures.

## Attaching files

Use the **+** in the message box, drag files onto the window, or paste. **+** also offers **Take
photo**, **Add from a web address** (`https://`, not on a private network) and, where available,
**Add audio**.
A paste of about 4,000 characters or more becomes a file chip, unless you turned on **Paste text
directly** in Settings. Waiting files sit above the message box.

**Limits:**

| Limit                             | Size                     |
| --------------------------------- | ------------------------ |
| One file                          | 30 MB                    |
| One audio file                    | 25 MB (about 25 minutes) |
| All files of one message          | 90 MB                    |
| Files in one message              | 500                      |
| Scanned PDF, pages read as images | first 20                 |

Your administrator can change the scanned-page number.

Attached files are only ever downloaded, never run, so an uploaded `.html` or `.svg` file cannot run
in Cerea.

## What each kind does

### Text

Any text file is accepted, whatever its name: `.drawio`, `.excalidraw`, `.toml`, a `Makefile`, a log,
source code. Cerea looks at the content, not the extension. A file that is not text, an image, a
document or audio (a program, an archive, a video) is refused with "This file type isn't supported".
The same rule applies to project files, knowledge bases and coding agents.

### Images

A model that can see images looks at them. Phone photos are turned upright and reduced to at most
2048 px on the longest side (never enlarged), so small print stays readable. The assistant can look
again at an image, or at one part of it at full resolution.

### PDFs and Office documents

The text is read **once, when you attach the file**, and kept beside it. Word, Excel, PowerPoint,
OpenDocument and EPUB files are read by Cerea's own reader; you can choose the reader for PDFs under
**Settings → Application settings → Document reader**.

- A document with no readable text is not ignored: the assistant is told, and says so.
- A **scanned PDF** (pictures of pages) is read by a model that sees images: the pages are attached as
  images, so longer scans are cut to the first 20. A model that cannot see images tells you the PDF is
  a scan; pick another model, or ask your administrator for an OCR reader.

### Audio

Audio (mp3, m4a, wav, ogg/opus, webm, flac, and audio-only MP4 and 3GPP files from phones) is
**transcribed once, when you attach it**. The assistant reads the transcript, never the sound. Click
the file to play it and read the transcript.

- It costs per minute, charged to you. The audio goes to the provider of the transcription model and
  is **not screened by redaction**.
- Raw `.aac` is not supported: export it as M4A or MP3. A file with a video track is not transcribed.
- If the transcription service cannot take a recording, the file is kept and the assistant is told it
  has no transcript.
- Audio is not offered when you have no transcription model.

The assistant can also transcribe a recording or video that is already in the chat (made or downloaded
by code, or returned by a connector), up to 25 MB. To transcribe a file outside a chat, use
[Tools](chat-tools.md#tools).

## Large files

A file or paste too big for the model is not put into the chat whole. When a message's text passes a
quarter of the model's context window, the assistant gets the file name, size, a short sample, and the
file itself to read with code.

- Data (JSON, CSV, logs) is filtered and summarised with code.
- For a long text that has to be read in full, it **asks you first**, then reads it in parts.
- Where code cannot run, it tells you the file is too large for that model. Use a model with a larger
  window or shorten the file. Nothing is cut silently.

Code the assistant runs finds your files in `/mnt/data/` ([Python in the
browser](pyodide.md#files-you-attach)).

## Opening and converting files

Click a file in the chat to open it in the side pane. Documents, tables and decks the assistant wrote
can be edited there ([Documents](documents.md)), and with an [Office editor](office-editor.md), your
own Word, Excel and PowerPoint files too. Where Office previews are set up
([Office files](office.md)), they show as a PDF, and the assistant can **convert** a file in the chat
to PDF, or Markdown and HTML to a PDF.

## Dictation

Where your administrator allows it, a **microphone button** sits at the right of the message box.
Press it to start and again to stop. Nothing is sent until you press Send.

There are two kinds, chosen by your administrator:

- **Browser dictation.** Your words appear as you speak, in your browser's language. It stops when you
  type, send, click elsewhere, leave the page or stay silent.
- **Transcription model.** Cerea records (up to five minutes) and transcribes through the service as
  you. It works in Firefox too. With a model that transcribes live, words appear as you speak and you
  can keep typing (up to 30 minutes).

If it cannot start, a message says why (microphone blocked, no microphone, no speech heard, no
connection).

!!! warning "Your browser may send the audio to its vendor"

    With browser dictation, Chrome, Edge and Safari send your speech to their vendor's cloud service,
    and the vendor's privacy terms apply. Firefox has no speech recognition, so no button. With a
    transcription model the audio goes to the provider of that model and is not screened by
    redaction.

## Images made in the chat { #images }

Where your account has an image model, ask for a picture ("a watercolour of a lighthouse at dusk,
portrait") or choose **+ → Create an image**. Each picture appears as a file card with a download
button and the prompt it was drawn from (rewritten by the image model, if it was).

- **Cost.** Each image is charged to you and your billing group.
- **Limits.** At most **4 images per answer**. Sizes are square (1024 × 1024), landscape (1344 × 768)
  or portrait (768 × 1344).
- **Kept** like any file the assistant makes, so you can ask for them in a document or for code to
  read them.
- **Privacy.** Your prompt goes to the image model's provider, and redaction applies to it.
- **Asking first.** Your administrator can make the assistant ask before each picture. A
  [scheduled chat](schedules.md) cannot answer, so it cannot make images then.

If there is no **Create an image** item, no image model is granted to your account: ask your
administrator.
