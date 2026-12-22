# Python in the browser

!!! info "For everyone"

    What the in-browser Python sandbox does and its limits. The last section is for operators.
    Where an operator has turned on the [server sandbox](sandboxes.md), the assistant's code runs
    there instead.

Cerea runs Python **in your browser**, with [Pyodide](https://github.com/pyodide/pyodide). The
assistant writes the code, it runs on your device and its output appears under it. The code can
reach no address except PyPI's, for packages, but the files you attach and the files it makes are stored in the chat, and
the assistant reads the output. A Python block in an answer runs by itself when the answer
finishes. Where the deployment allows it, the assistant can also run code while it answers and use
the result.

## What you can do

- **Calculations and analysis.** `numpy`, `pandas` and the rest of Pyodide's scientific set are
  available, plus `python-docx`, `openpyxl`, `pypdf`, `python-pptx`, `XlsxWriter`, `reportlab` and
  `seaborn`.
- **Your files.** Attach a file, or use a knowledge base: the code sees it under
  `/mnt/data/<filename>`.
- **A file back.** "Give me this as an Excel sheet." The file appears under the answer with
  **Download** and often a preview, and is kept as an [artifact](artifacts.md). Only files saved to
  `/mnt/output` are offered, and only those the run created or changed.
- **Charts.** See below.

## Files you attach

Files attached to a chat's messages are put in the sandbox before code runs, each at
`/mnt/data/<original name>` with its original bytes, so `pd.read_excel("/mnt/data/sales.xlsx")`
works even if the assistant could not read the file's text. Extracted text sits beside it as
`<name>.md`. A knowledge-base document arrives as its indexed text, not the original.

- **Files made in the chat are there too**, as their latest version. Images drawn by code or saved by
  tools are mounted only when the code names them.
- **Same name, different content:** the second becomes `report (2).pdf`.
- **After a restart** (time limit or crash) the files are mounted again. Variables and files the code
  wrote itself are lost.
- **Size:** a file over 30 MB is not mounted, and once 100 MB is mounted the rest are not. A chip says
  which file was left out.
- **Not mounted:** page images of scanned PDFs, pasted text, and anything in shared or read-only views
  or the [Agents panel](agents-panel.md), which has its own computer.
- Switching chats removes the previous chat's files. Knowledge files you mounted yourself stay.

## Charts

"Plot monthly sales as bars" shows an image under the answer, with a card to download or open it.
Charts are named `figure-1.png`, `figure-2.png`, … per run, so a redrawn chart becomes the next
version of the same artifact.

- Ask for a name ("save it as `sales-2026.png`") to get just that file.
- **At most 20 charts per run.** Later ones are dropped and the output says so.
- If no chart appears, ask the assistant to save it to a file.
- A later run can reopen an earlier chart image to build on it.

You need no `savefig`: `plt.show()` and any figure left open are saved. A figure you save with
`savefig` is not saved twice.

## Limits

|           |                                                                  |
| --------- | ---------------------------------------------------------------- |
| Time      | 60 s per run by default, up to 300 s if the operator raises it   |
| Output    | 8,000 characters each of stdout and stderr                       |
| Files     | 50 MB per file in a run; attachments 30 MB each, 100 MB together |
| Memory    | running out raises `MemoryError`                                 |
| Network   | none for the code; only package installs reach PyPI              |
| First run | loads the runtime once; later runs start at once                 |
| Listing   | at most 200 files and 20 figures per run                         |
| Retention | produced files are kept 30 days by default                       |

A run past the time limit is stopped and the sandbox restarts. Ask for smaller steps or a sample. On
a phone, a run continues only while the page is open.

## More packages

You do not need to install anything: imports of Pyodide's packages and the office libraries load by
themselves. For a **pure-Python** package from PyPI, the setting **Let code install extra Python packages** under Settings → Application settings (on by
default, no credentials sent) lets code fetch it. `ModuleNotFoundError` means the package is not
available: compiled packages that Pyodide does not ship cannot be installed.

## What rendered artifacts can do

HTML artifacts run in sandboxed frames with no access to cookies, storage or the page. A content
security policy blocks network requests, form submission and remote images or media. Only the
libraries the preview loads itself (Tailwind, React, Mermaid) come from their CDNs. So a document in a
knowledge base cannot turn an artifact into a way to send data out.

## For operators

- **Where code runs:** `CHAT_CODE_EXECUTION` is `browser` (default), `off` (no code features) or
  `server` (the [server sandbox](sandboxes.md)). See [Configuration](configuration.md).
- **Time limit:** `CHAT_CODE_RUN_TIMEOUT_SECONDS`, held between 5 and 300.
- **PyPI:** fetching from `pypi.org` and `files.pythonhosted.org` is outbound traffic from the user's
  browser. `CHAT_PYODIDE_PYPI_DISABLED=true` turns it off for everyone and hides the user's option.
- **Phones:** `CODE_PAUSED_WAIT_MS` is how long a reply waits for a backgrounded page.
- **No CDN:** the runtime and wheels are served by the chat itself, at `<base>/pyodide/`.
- **Keep the headers:** the chat serves the Python worker with its own `Content-Security-Policy`, which
  stops code from loading a remote address. Your reverse proxy must not remove or replace it.
- **Licences:** Pyodide is MPL-2.0 and served unmodified; the bundled wheels are MIT, BSD or PSF, each
  listed in `static/pyodide/wheels/NOTICE.txt`.
