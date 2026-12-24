# Configuration

!!! info "For operators"

    The environment variables you can set on the chat, by feature.

Cerea reads its settings from the environment. The repository's `.env` lists the variables with
their comments and shipped values. A value exported into the environment, or set in `.env.local`,
wins over `.env`.

With the deploy kit, the variables in its `.env.example` are changed with
`./configure --set KEY=VALUE` (see [Deploying](deploy.md)).

!!! warning "The kit passes only the variables its `compose.yaml` names"

    Any other variable on this page does nothing in the kit's `.env`. `./configure --set` still
    writes it and warns you; editing `.env` by hand says nothing. Give it to the chat in
    `compose.override.yaml` beside `compose.yaml`, then run `docker compose up -d`:

    ```yaml
    services:
      chat:
        environment:
          MCP_TOOL_TIMEOUT_MS: "300000"
    ```

    To take the value from the kit's `.env`, write `"${MCP_TOOL_TIMEOUT_MS}"` instead.

    The kit's `.env` also has its own names for the endpoint and sign-in settings:
    `CHAT_OPENAI_BASE_URL`, `CHAT_OPENAI_API_KEY`, `CHAT_USE_USER_TOKEN` and `OIDC_*`.

Switches take the exact string `true` or `false`; `1` or `TRUE` do not count. Where a setting also
has a control under Administration, the value saved there wins (with `ENABLE_CONFIG_MANAGER=true`,
as shipped).

## The variables that choose your deployment shape

| Variable              | Default | What it does                                                                                                                              |
| --------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `OPENAI_BASE_URL`     | none    | Where inference goes: a Pystino gateway's `/v1`, or any OpenAI-compatible endpoint. Empty, the chat does not start.                       |
| `USE_USER_TOKEN`      | off     | `true` is Pystino mode: every call carries the signed-in user's token. Otherwise standalone mode: one shared key and no per-user billing. |
| `OPENAI_API_KEY`      | empty   | The shared key of standalone mode. Must be empty in Pystino mode.                                                                         |
| `OPENID_PROVIDER_URL` | none    | The identity provider users sign in with; set it together with `OPENID_CLIENT_ID`. The kit sets it from `OIDC_ISSUER`.                    |

!!! warning "Pystino without `USE_USER_TOKEN=true`"

    A chat you set up by hand against Pystino without it bills everything to the shared key, not to
    the users.

### Two modes, never a mix

|                  | Pystino mode (`USE_USER_TOKEN=true`)                       | Standalone mode (otherwise)    |
| ---------------- | ---------------------------------------------------------- | ------------------------------ |
| Credential       | each user's own sign-in token                              | one shared `OPENAI_API_KEY`    |
| Endpoints        | the gateway, for every model, including `MODELS` overrides | one OpenAI-compatible endpoint |
| `OPENAI_API_KEY` | must be empty                                              | the shared key                 |

A mix bypasses the gateway's per-user access, billing and redaction, or hides models users are
entitled to, so **the chat refuses to start** and names the setting to change:

- `OPENAI_API_KEY` is set while `USE_USER_TOKEN=true`: empty it, or set `USE_USER_TOKEN=false`.
- In Pystino mode, a `MODELS` entry has `endpoints` with a `baseURL` other than `OPENAI_BASE_URL`
  (no `baseURL` counts: it means `api.openai.com`) or with its own `apiKey`: remove `endpoints`
  from that entry. Overrides that only set flags, such as `supportsArtifacts`, are fine.
- `USE_USER_TOKEN=true` with no `OPENAI_BASE_URL`.

After an upgrade, an install that mixed the two does not start until you fix it. With the kit, run
`./configure`: it reports the mix and offers the fix. The `generic` preset writes a shared key with
personal tokens off; the other presets write no key.

## Sign-in

| Variable                                               | Default                                              | What it does                                                                                                                                                                  |
| ------------------------------------------------------ | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUBLIC_ORIGIN`                                        | the request's origin                                 | The address users type, with `https://` and no path (the kit sets it). Sign-in redirects and connector callbacks are built from it. See the warning below.                    |
| `OPENID_CLIENT_ID`, `OPENID_CLIENT_SECRET`             | empty                                                | The chat's client at the identity provider. **No client id means no sign-in: anyone who can open the chat can use it.**                                                       |
| `OPENID_SCOPES`                                        | `openid profile inference-api read-mcp read-billing` | Scopes asked for at sign-in. The kit writes `openid profile email groups`, less what your provider does not list. Keep equal to the gateway's `GATEWAY_OIDC__SCOPES`.         |
| `OPENID_OFFLINE_ACCESS`                                | `auto`                                               | Also asks for `offline_access` when the provider lists it; [scheduled chats](chat-admin.md) run on that refresh token. `off` stops it. Kit: `OIDC_CHAT_OFFLINE_ACCESS`.       |
| `OPENID_INTERNAL_URL`                                  | empty                                                | Server-to-server address of the provider, when the public one would loop back through the proxy.                                                                              |
| `OPENID_LOGOUT_URL`                                    | empty                                                | Logout page, for a provider that publishes none. `{redirect}` is where to land.                                                                                               |
| `OPENID_NAME_CLAIM`                                    | `name`                                               | Claim shown as the display name.                                                                                                                                              |
| `OPENID_TOLERANCE`, `OPENID_RESOURCE`, `OPENID_CONFIG` | empty                                                | Extra OpenID client options.                                                                                                                                                  |
| `ALLOWED_USER_EMAILS`, `ALLOWED_USER_DOMAINS`          | `[]`                                                 | If set, only these addresses or email domains may sign in.                                                                                                                    |
| `ALTERNATIVE_REDIRECT_URLS`                            | `[]`                                                 | Other redirect addresses accepted at sign-in.                                                                                                                                 |
| `AUTOMATIC_LOGIN`                                      | off                                                  | `true` sends signed-out visitors straight to the sign-in page.                                                                                                                |
| `COOKIE_NAME`                                          | `hf-chat`                                            | Session cookie name. **Use `__Host-hf-chat`** on https; see below. Changing it signs everyone out; with Pystino, put the new name in `GATEWAY_LOGOUT_ALSO_CLEAR_COOKIES` too. |
| `COOKIE_SECURE`, `COOKIE_SAMESITE`                     | secure, `lax`                                        | `COOKIE_SECURE=false` allows plain http. With `ALLOW_IFRAME=true` the default is `none`.                                                                                      |
| `ALLOW_INSECURE_COOKIES`                               | off                                                  | Older switch for plain http; use `COOKIE_SECURE`.                                                                                                                             |
| `COUPLE_SESSION_WITH_COOKIE_NAME`                      | empty                                                | End the session when this other cookie changes.                                                                                                                               |
| `ALLOW_IFRAME`                                         | off                                                  | `true` lets other sites embed the chat.                                                                                                                                       |
| `LOGOUT_ALSO_CLEAR_COOKIES`                            | empty                                                | Other apps' cookies to expire on sign-out, `name` or `name:path`, comma-separated. With Pystino: `gw_session,gw_idt:/auth`.                                                   |
| `CHAT_MIGRATE_ISSUER_FROM`                             | empty                                                | When changing identity provider: the old issuer. A first sign-in takes over the old account with the same verified email.                                                     |
| `ADMIN_CLI_LOGIN`                                      | off                                                  | `true` prints a one-time admin login link in the server log at start. Always off when OpenID is configured.                                                                   |
| `ADMIN_TOKEN`                                          | random each start                                    | The token in that link. Best left empty.                                                                                                                                      |
| `ADMIN_API_SECRET`                                     | empty                                                | Secret for admin routes called by programs.                                                                                                                                   |

!!! warning "`PUBLIC_ORIGIN` and the cookie name"

    The desktop app's browser link needs `PUBLIC_ORIGIN`: without it, every connection is refused.
    A `__Host-` cookie name stops a sibling site on the same domain from planting a session cookie.

## Secrets shared with the gateway

| Variable             | Default | What it does                                                                                                                                                            |
| -------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CHAT_SECRET_KEY`    | none    | Encrypts stored connector credentials and computers' sign-in tokens. Without it connectors do not work. **If you change it, stored credentials can no longer be read.** |
| `CHAT_ERASURE_TOKEN` | empty   | Lets the gateway delete a user's data in the chat. `./configure` creates it. Internal routes are used over the compose network and refuse proxied requests.             |

## Notifications

`./configure` creates the key pair. Without it, push is off ([Notifications](notifications.md)).

| Variable                 | Default | What it does                                                                       |
| ------------------------ | ------- | ---------------------------------------------------------------------------------- |
| `CHAT_VAPID_PUBLIC_KEY`  | empty   | Web Push public key. **Replacing it breaks every existing subscription.**          |
| `CHAT_VAPID_PRIVATE_KEY` | empty   | Private half; keep it with your secrets. `./configure --check` reports a bad pair. |
| `CHAT_VAPID_SUBJECT`     | empty   | A `mailto:` or `https:` address where a push service can reach you.                |

## Models and limits

| Variable            | Default          | What it does                                                                           |
| ------------------- | ---------------- | -------------------------------------------------------------------------------------- |
| `MODELS`            | empty            | JSON overrides for models in the catalogue.                                            |
| `TASK_MODEL`        | the chat's model | Fallback model for reasoning summaries. It does not write titles.                      |
| `TITLE_MODEL`       | empty            | A public model for chat titles; else each chat's own. Also under Administration.       |
| `HIDDEN_MODELS`     | empty            | Model ids hidden from the picker, comma-separated. The default model cannot be hidden. |
| `LLM_SUMMARIZATION` | `true` in `.env` | Generate chat titles with a model.                                                     |
| `REASONING_SUMMARY` | off              | `true` shows a short summary of the model's reasoning while it thinks.                 |
| `USAGE_LIMITS`      | `{}`             | JSON caps on conversations, messages, message length and messages per minute.          |
| `RATE_LIMIT`        | empty            | Older messages-per-minute limit; use `USAGE_LIMITS`.                                   |

## Documents and knowledge

| Variable                 | Default         | What it does                                                                                                                                  |
| ------------------------ | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `CHAT_PG_URL`            | empty           | PostgreSQL with pgvector for knowledge bases. Empty: no knowledge store.                                                                      |
| `CHAT_KNOWLEDGE_ENABLED` | on              | `false` hides knowledge bases (for a chat without Postgres).                                                                                  |
| `CHAT_KNOWLEDGE_HYBRID`  | on              | `false` searches by meaning only, without keywords.                                                                                           |
| `CHAT_OCR_MODEL`         | first OCR model | The model that reads attached PDFs ([Knowledge](knowledge.md)). **Naming an upstream model sends documents to it.**                           |
| `CHAT_OCR_BASE_URL`      | the gateway     | Without a gateway: call `{base}/ocr` directly. PDFs only, up to 10 MB, needs `CHAT_OCR_MODEL`.                                                |
| `CHAT_OCR_API_KEY`       | empty           | Shared key for `CHAT_OCR_BASE_URL`.                                                                                                           |
| `CHAT_OCR_TIMEOUT_MS`    | `180000`        | Time allowed to read one document; past it the file is stored without text. Raise the gateway's `GATEWAY_EXTRACTOR__TIMEOUT_SECONDS` with it. |
| `CHAT_PDF_IMAGE_PAGES`   | `20`            | Pages of a scanned PDF sent as images to a model that sees images; at most 50, `0` turns it off.                                              |

## Features

### Code execution

| Variable                        | Default           | What it does                                                                                                                             |
| ------------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `CHAT_CODE_EXECUTION`           | `browser`         | Where code runs: `browser` ([in the user's browser](pyodide.md)), `server` ([server sandboxes](sandboxes.md), needs `SANDBOX`) or `off`. |
| `CHAT_CODE_TOOL_ENABLED`        | off (kit: `true`) | `true` lets tool-capable models run code while answering. Off, Python runs only from blocks in a finished answer.                        |
| `CHAT_CODE_RUN_TIMEOUT_SECONDS` | `60`              | Longest run of code in the browser or a server sandbox, 5 to 300.                                                                        |
| `CODE_PAUSED_WAIT_MS`           | `900000`          | How long an answer waits for code while the user's page is in the background (2 to 60 minutes).                                          |
| `CHAT_PYODIDE_PYPI_DISABLED`    | off               | `true` stops browser code installing packages from PyPI, for everyone. Built-in packages still work.                                     |
| `CHAT_CODE_MODE`                | on                | `false` stops server sandbox code calling the chat's tools.                                                                              |

### Assistant

| Variable                               | Default   | What it does                                                                                                        |
| -------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------- |
| `CHAT_COMPACTION_PERCENT`              | `80`      | Share of the context window (30 to 90) at which a long chat is summarised for the model. Also under Administration. |
| `CHAT_MEMORY_ENABLED`                  | on        | `false` removes [memory](chat-tools.md#memory), including projects' shared memory.                                  |
| `CHAT_ASK_USER_QUESTION_ENABLED`       | on        | `false` stops the assistant asking questions with clickable options.                                                |
| `CHAT_DELEGATION`                      | on        | `false` removes sub-agents.                                                                                         |
| `CHAT_SKILLS_DISABLED`                 | empty     | Skill names to switch off, comma-separated.                                                                         |
| `ADMIN_INSTRUCTIONS`                   | empty     | Instructions added to every chat, up to 4,000 characters.                                                           |
| `ADMIN_INSTRUCTIONS_VISIBLE`           | shown     | `false` hides them from users; they still apply.                                                                    |
| `STARTER_SUGGESTIONS`                  | off       | `true` shows four suggestions on a new chat (desktop only).                                                         |
| `CHAT_SLIDES_DEFAULTS`                 | empty     | Brand settings for slide decks, as JSON (also under Administration).                                                |
| `MCP_APPS`                             | `all`     | Where [apps from connectors](connectors.md) may show: `off`, `deployment` or `all`. Unknown values mean `off`.      |
| `CHAT_STREAM_IDLE_TIMEOUT_MS`          | `300000`  | Silence from a model before the answer stops; at least 30000. Includes the wait before the first word.              |
| `CHAT_STREAM_TOOLCALL_IDLE_TIMEOUT_MS` | `1200000` | The same for steps using tools; some servers send nothing while writing a long tool call.                           |
| `CHAT_TURN_MAX_MINUTES`                | `30`      | Longest one answer may run, not counting sub-agents (30 minutes each).                                              |

### Models for pictures and audio

| Variable                   | Default                   | What it does                                                   |
| -------------------------- | ------------------------- | -------------------------------------------------------------- |
| `CHAT_IMAGE_MODEL`         | first image model         | See [Images](#images).                                         |
| `CHAT_TRANSCRIPTION_MODEL` | first transcription model | See [Transcription](#transcription).                           |
| `CHAT_DICTATION`           | from the old settings     | `browser`, `model` or `off` ([Transcription](#transcription)). |
| `CHAT_SPEECH_MODEL`        | first speech model        | See [Speech](#speech).                                         |

### Files and pages

| Variable                        | Default   | What it does                                                                                       |
| ------------------------------- | --------- | -------------------------------------------------------------------------------------------------- |
| `CHAT_FILE_RETENTION_DAYS`      | `30`      | Days [files a run produced](artifacts.md) are kept; `0` for ever. Also under Administration.       |
| `ARTIFACT_MAX_VERSIONS`         | unlimited | Versions kept per artifact. Older ones are deleted hourly, except those with an active share link. |
| `DELIVERABLE_SWEEP_INTERVAL_MS` | `3600000` | How often that clean-up runs.                                                                      |
| `CHAT_WEBFETCH_CACHE_DAYS`      | `7`       | Days the text of a fetched page is kept for its chat (at most 365; `0` off).                       |
| `CHAT_WEBFETCH_FRESH_MINUTES`   | `10`      | Reuse a fetched page this long before downloading it again (at most 1440).                         |

### Screens and data

| Variable                | Default          | What it does                                                                      |
| ----------------------- | ---------------- | --------------------------------------------------------------------------------- |
| `CHAT_USAGE_ENABLED`    | on               | `false` hides Settings → Usage and the quota line.                                |
| `CHAT_CONSOLE_ENABLED`  | off              | `true` when the Pystino console is at `/console`, so the admin panel links to it. |
| `ENABLE_DATA_EXPORT`    | `true` in `.env` | Users can export their data.                                                      |
| `ENABLE_CONFIG_MANAGER` | `true` in `.env` | Administrators can change settings in the app.                                    |

## Browser use

Settings for [the assistant driving a browser](browser-use.md) on the user's computer. It also needs
[local connectors](local-connectors.md) and `CHAT_SECRET_KEY`; with the kit, `./configure --browser`.

| Variable                   | Default | What it does                                                     |
| -------------------------- | ------- | ---------------------------------------------------------------- |
| `CHAT_BROWSER_ENABLED`     | off     | `true` offers browser use to users.                              |
| `CHAT_BROWSER_MAX_FILE_MB` | `100`   | Largest file the browser may download into a chat; at most 1024. |
| `CHAT_BROWSER_SITES_ALLOW` | empty   | Hosts where actions that commit need no approval.                |
| `CHAT_BROWSER_SITES_DENY`  | empty   | Hosts the browser may not use at all.                            |

## Connectors

| Variable                     | Default   | What it does                                                                  |
| ---------------------------- | --------- | ----------------------------------------------------------------------------- |
| `MCP_SERVERS`                | `[]`      | JSON list of connectors the deployment provides.                              |
| `MCP_INTERNAL_HOSTS`         | empty     | Host names of connector servers beside the chat that may use plain http.      |
| `MCP_ALLOW_INSECURE_URLS`    | off       | Allows http and private addresses. **Development only; never in production.** |
| `MCP_TOOL_TIMEOUT_MS`        | `120000`  | How long a tool call may go without a response.                               |
| `MCP_ELICITATION_TIMEOUT_MS` | `3600000` | How long a connector's question to the user stays open.                       |
| `MCP_DISABLE_ELICITATION`    | off       | `true` stops connectors asking users for input.                               |
| `MCP_FORWARD_HF_USER_TOKEN`  | off       | `true` sends the user's token to the Hugging Face connector if it is listed.  |
| `EXA_API_KEY`                | empty     | Offers the Exa connector with this key.                                       |

## Artifact share links

For [public links to an artifact](artifacts.md#sharing-an-artifact). The kit writes these
([deploy kit](deploy-kit.md#artifact-share-links)).

| Variable                   | Default    | What it does                                                                                                      |
| -------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------- |
| `ARTIFACT_SHARING_ENABLED` | on         | `false` turns sharing off. The administrator's toggle wins once set. Off stops every link working.                |
| `ARTIFACT_SHARE_ORIGIN`    | empty      | A share subdomain for anyone's links. Your proxy must route it to `<base>/s/<token>` and send no cookies.         |
| `ARTIFACT_SHARE_PATH`      | `<base>/s` | Path for links on the app's own address. Signed-in links always use it. A different prefix needs a proxy rewrite. |

## File storage

Variables `CHAT_BLOB_STORE` and `CHAT_S3_*`: see [File storage](storage.md#settings-s3).
**Do not change `CHAT_BLOB_STORE` on a deployment that holds files without
[migrating them](storage.md#moving-an-existing-deployment-from-gridfs-to-s3).**

## Web fetch

| Variable                             | Default        | What it does                                                                                                                   |
| ------------------------------------ | -------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `CHAT_FETCH_ALLOW_INTERNAL_NETWORKS` | off            | `true` lets web fetch and "Attach from URL" reach internal hosts. See below.                                                   |
| `WEB_SEARCH_MODEL`                   | Administration | The gateway search backend. Overrides the admin screen. Users without access to it get their billing group's search policy.    |
| `PLAYWRIGHT_WS_ENDPOINT`             | empty          | A [headless browser](browser.md) for pages that plain fetching cannot read. **Never publish it.** `FETCH_BACKEND` is not read. |

!!! warning "Internal networks"

    By default web fetch and "Attach from URL" refuse `10.0.0.0/8` and `100.64.0.0/10` (used by mesh
    VPNs), so a model or a page cannot aim them at internal services. Turn this on only if the chat
    must fetch from internal hosts. Loopback, link-local and other private ranges stay refused.
    Connectors may reach both ranges.

## Services

| Variable                        | Default        | What it does                                                                                                                            |
| ------------------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `CHAT_DOCUMENTS_URL`            | off            | The document service that creates and edits [Word, Excel, PowerPoint and PDF files](office.md). Kit: `http://documents:8090`.           |
| `CHAT_DOCUMENTS_SECRET`         | empty          | Its shared secret; without it the file tools are off. `./configure` creates it.                                                         |
| `CHAT_GOTENBERG_URL`            | off            | Gotenberg, for Office previews and file conversion (kit presets `team` and `enterprise`).                                               |
| `CHAT_REDACTION_URL`            | the kit's      | Redaction health address for the admin Services page.                                                                                   |
| `CHAT_EURO_OFFICE_URL`          | off            | Where browsers reach the [Office editor](office-editor-setup.md). Empty keeps previews only.                                            |
| `CHAT_EURO_OFFICE_JWT_SECRET`   | empty          | The editor's secret, 32 characters or more, the same on both sides. Environment only; `./configure --office-editor bundled` creates it. |
| `CHAT_EURO_OFFICE_INTERNAL_URL` | the URL above  | Where the chat calls the editor. Kit: `http://euro-office`.                                                                             |
| `CHAT_EURO_OFFICE_CALLBACK_URL` | public address | Where the editor calls the chat, `/chat` included. Kit: `http://chat:3000/chat`.                                                        |

## Server sandboxes and cloud environments

`SANDBOX`, `SANDBOX_MANAGER_URL`, `SANDBOX_MANAGER_TOKEN` and `SANDBOX_MANAGER_TLS_INSECURE` are
described in [Server sandboxes](sandboxes.md). `CLOUD_ENVIRONMENTS`, `CLOUD_MANAGER_*`,
`CLOUD_ENV_CEREA_URL`, `CLOUD_ENV_GATEWAY_URL` and `SANDBOX_MACHINES_PER_USER` are in
[Cloud environments](cloud-environments.md). All are read from the environment only.

## Coding agents

What these do in the [`/code` panel](code-panel.md):

| Variable                            | Default               | What it does                                                                                                               |
| ----------------------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `CODE_AGENTS_ENABLED`               | off                   | `true` shows the Agents panel.                                                                                             |
| `LOCAL_CONNECTORS_ENABLED`          | off (kit: `true`)     | `true` lets users connect [MCP servers on their own computer](local-connectors.md).                                        |
| `CODE_FILES_ENABLED`                | on                    | `false` turns the file explorer off.                                                                                       |
| `CODE_FILE_WRITE_ENABLED`           | on                    | `false` turns saving files from the explorer off. A computer can also refuse it.                                           |
| `CODE_TERMINAL_ENABLED`             | off                   | `true` allows browser terminals, on computers that permit them.                                                            |
| `CODE_RELAYED_COORDINATION_ENABLED` | on                    | `false` stops agents on one computer reaching sessions on another. Needs one chat replica.                                 |
| `CHAT_SCHEDULES_ENABLED`            | on                    | `false` stops all scheduled chats, agent schedules and background tasks. Schedules are kept.                               |
| `CHAT_SCHEDULES_MAX_PER_USER`       | `20`                  | Schedules one user may have.                                                                                               |
| `BACKGROUND_TASKS_MAX_PER_USER`     | `3`                   | Background tasks one user may run at once.                                                                                 |
| `CHAT_AUTO_PERMISSIONS`             | on                    | `false` disables agent auto-approval. Auto-approval also needs an administrator to choose a model and turn it on.          |
| `AUTO_REVIEW_TIMEOUT_SECONDS`       | `20`                  | Time for the reviewing model before the request goes to the user.                                                          |
| `AUTO_REVIEW_WATCHDOG_SECONDS`      | `60`                  | When a held "needs you" notification is sent anyway. Keep above the timeout.                                               |
| `CODE_MACHINE_ISSUER`               | `OPENID_PROVIDER_URL` | Issuer a computer's token must come from.                                                                                  |
| `CODE_MACHINE_AUDIENCE`             | `pystino-api`         | Audience the token must carry.                                                                                             |
| `CODE_MACHINE_CLIENT_ID`            | `opencode-enrollment` | Client the token must be issued to. Kit: `OIDC_MACHINE_CLIENT_ID` (`--machine-client-id`); `./configure --check` tests it. |
| `CODE_MACHINE_FLOW`                 | `auto`                | How a computer signs in: `device`, `loopback` or `auto`.                                                                   |
| `CODE_GATEWAY_ORIGIN`               | the browser's         | Gateway address shown in the command that connects a computer.                                                             |
| `GALOPIN_DIST_DIR`                  | `/app/galopin-dist`   | Where the downloadable galopin programs are.                                                                               |

## Server, database and appearance

| Variable                                                                           | Default             | What it does                                                                                              |
| ---------------------------------------------------------------------------------- | ------------------- | --------------------------------------------------------------------------------------------------------- |
| `MONGODB_URL`                                                                      | in memory           | Your MongoDB. **Empty, data is not durable (development only).**                                          |
| `MONGODB_DB_NAME`                                                                  | `chat-ui`           | Database name.                                                                                            |
| `MONGODB_DIRECT_CONNECTION`                                                        | off                 | Connect to one MongoDB member directly.                                                                   |
| `MONGO_STORAGE_PATH`                                                               | temporary           | Folder of the in-memory database.                                                                         |
| `CHAT_REPLICAS`                                                                    | `1`                 | How many chat replicas you run.                                                                           |
| `CHAT_VALKEY_URL`                                                                  | empty (kit: set)    | Speeds up updates between replicas. **With more than one replica and no Valkey, the health check fails.** |
| `LOG_LEVEL`                                                                        | `info`              | Server log detail.                                                                                        |
| `METRICS_ENABLED`, `METRICS_PORT`                                                  | off, `5565`         | Metrics server.                                                                                           |
| `PUBLIC_APP_NAME`                                                                  | `Cerea`             | Name shown in the app.                                                                                    |
| `PUBLIC_APP_ASSETS`                                                                | `chatui`            | Folder of logos in `static/`.                                                                             |
| `PUBLIC_APP_DESCRIPTION`, `PUBLIC_CAVEAT`                                          | shipped text, empty | App description and the note under the composer.                                                          |
| `PUBLIC_ANNOUNCEMENT_BANNERS`                                                      | `[]`                | Banners above the new-chat form, as JSON.                                                                 |
| `PUBLIC_TURIN_PHRASES`                                                             | a list in `.env`    | Greetings beside the logo, comma-separated; `false` or empty shows the name.                              |
| `PUBLIC_GOOGLE_ANALYTICS_ID`, `PUBLIC_PLAUSIBLE_SCRIPT_URL`, `PUBLIC_APPLE_APP_ID` | empty               | Analytics and the iOS app banner.                                                                         |

## Gateway settings in the kit

The kit's `.env` also holds Pystino's settings; see the
[Pystino documentation](https://paoloviviani.github.io/Pystino/). Recent ones:

| Variable                                         | Default    | What it does                                                                               |
| ------------------------------------------------ | ---------- | ------------------------------------------------------------------------------------------ |
| `ACCESS_LOCAL_CONNECTORS`                        | `on`       | Whether new groups may use local connectors. Console settings win.                         |
| `ACCESS_CONSOLE`                                 | `on`       | Whether new groups may use the console.                                                    |
| `ACCESS_BYOK`                                    | `off`      | Whether new groups may bring their own provider keys (sends traffic to hosts they choose). |
| `ACCESS_BYOK_PRIVATE_NETWORKS`                   | `false`    | **`true` lets those providers point at private and internal addresses.**                   |
| `GATEWAY_REDACTION__TIMEOUT_SECONDS`             | `30`       | Time to screen a request before it is refused.                                             |
| `GATEWAY_TRANSCRIPTION__MAX_UPLOAD_BYTES`        | `26214400` | Largest audio upload.                                                                      |
| `GATEWAY_TRANSCRIPTION__TIMEOUT_SECONDS`         | `300`      | Time the transcription provider may take.                                                  |
| `GATEWAY_TRANSCRIPTION__ALLOWED_UNDER_REDACTION` | `true`     | Audio cannot be redacted; `false` refuses users who have a redaction rule.                 |

## Images

The assistant draws with a gateway image model, as the signed-in user, billed to them. The model is
the administrator's choice (Administration → Assistant → Images), else `CHAT_IMAGE_MODEL`, else the
first image model the user may use. Without one, image tools are not offered. The "Ask before
generating images" switch on the same screen has no variable.

```ini
CHAT_IMAGE_MODEL=flux-2-klein-4b
```

## Transcription

Audio is transcribed by a gateway transcription model, as the signed-in user, billed per minute of
audio. It is used for audio attachments (transcribed once, at upload) and for dictation when
Administration → Assistant → Voice & audio is set to "Transcription model". The model is the choice on
that screen, else `CHAT_TRANSCRIPTION_MODEL`, else the first one the user may use.
**The gateway's redaction does not screen audio.**

Limits: audio attachments up to 25 MB (about 25 minutes), other attachments up to 30 MB, 90 MB per
message.

**Deprecated direct endpoint.** `TRANSCRIPTION_BASE_URL` with `TRANSCRIPTION_MODEL` sends dictation
straight to that address with the deployment's own key (`OPENAI_API_KEY`, or the user's token when
`USE_USER_TOKEN=true`), not through the gateway and not billed per user. While both are set, they
keep serving dictation. Remove them to use the gateway.

`CHAT_DICTATION` values `browser` (the browser's speech recognition only), `model` (record and
transcribe only) and `off` mean the same with or without that pair. The older values:

| `CHAT_DICTATION`    | pair unset     | pair set                    |
| ------------------- | -------------- | --------------------------- |
| unset or `fallback` | browser button | recorder only               |
| `yes`               | browser button | recorder and browser button |
| `no`                | nothing        | recorder                    |

## Speech

**Tools → Speech** turns text into audio with a gateway speech model, as the signed-in user. The model
is `CHAT_SPEECH_MODEL` for users who may use that model, else the first one the user may use; a user
who may use several can pick. There
is no setting for it under Administration. It needs a Pystino version with speech support: with an
older one the page says that no speech model is set up.
