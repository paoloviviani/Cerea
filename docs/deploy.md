# Deploying

!!! info "For operators"

    Three ways to run Cerea. This page is the map; [the deploy kit](deploy-kit.md) is the runbook.

Cerea needs a MongoDB, an OpenAI-compatible endpoint and an OIDC identity provider for sign-in.

## The three deployment paths

| Path                             | What you run                                                                              | You get                                                                         | Effort                            |
| -------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | --------------------------------- |
| **The deploy kit** (recommended) | the whole stack: chat, Pystino gateway and console, identity provider, TLS proxy, add-ons | quotas, accounting, redaction, console, computer enrollment for `/code`         | one `./configure`                 |
| **Cerea without the deploy kit** | the chat's own containers, with settings written by hand                                  | the same chat, against a gateway or endpoint you already run                    | you set every variable and secret |
| **Cerea without Pystino**        | the chat only, against an existing endpoint                                               | the chat; no per-user accounting, quotas, model access rules or gateway console | least, with the least control     |

### With the deploy kit

The `kit/` directory holds the stack as one `compose.yaml`, a commented `.env.example` and a
`./configure` script that writes your `.env` and creates every secret. The installer fetches only
that directory:

```sh
curl -fsSL https://raw.githubusercontent.com/paoloviviani/Cerea/stable/kit/get-kit.sh | sh
cd cerea/kit
./configure
docker compose up -d
```

TLS, upgrades, backups, the identity provider and recovery are in [The deploy kit](deploy-kit.md).

### Without the deploy kit

The repository has a `Dockerfile` and `entrypoint.sh`, not a compose file:

1. `docker build -t cerea .` serves the app at the root. For a path, add
   `--build-arg APP_BASE=/chat`: it is fixed at build time.
2. Run a MongoDB the chat can reach (`MONGODB_URL`, `MONGODB_DB_NAME`). Use MongoDB 8 where you
   can. MongoDB 5 and later need a CPU with AVX (otherwise use `mongo:4.4`), and MongoDB 8.0 does
   not start on Linux 6.19 to 7.0.13.
3. Run the image with your settings: mount `-v $PWD/.env.local:/app/.env.local`, or pass the file's
   contents in `DOTENV_LOCAL`.

Set `MONGODB_URL` and `CHAT_SECRET_KEY` (encrypts connector credentials; without it, adding a
connector fails). Then, depending on what the chat talks to:

- **Pystino:** `OPENAI_BASE_URL` at the gateway's `/v1`, `USE_USER_TOKEN=true`, `OPENAI_API_KEY`
  empty, the sign-in variables for **the same identity provider the gateway trusts**
  (`OPENID_PROVIDER_URL`, `OPENID_CLIENT_ID`, `OPENID_CLIENT_SECRET`, `OPENID_SCOPES`), the
  `CHAT_ERASURE_TOKEN` shared with the gateway, and `CHAT_PG_URL` for knowledge bases. **Without
  `USE_USER_TOKEN`, everything is billed to a shared key.**
- **Any other endpoint:** `OPENAI_BASE_URL`, `OPENAI_API_KEY` (one shared key), `USE_USER_TOKEN`
  unset or `false`, and sign-in variables for your identity provider.

The chat refuses to start on a mix of the two
([Configuration](configuration.md#two-modes-never-a-mix)). See [Configuration](configuration.md) for
the other variables. You also maintain the secrets, the identity provider and the versions yourself.

### Without Pystino

Point `OPENAI_BASE_URL` at any OpenAI-compatible endpoint. Chats, attachments, artifacts, code
execution and knowledge bases (with a pgvector Postgres) work. You do not get what the gateway
provides: per-user tokens and billing, quotas, per-user model access, redaction, the console and
billed coding agents. Computers still pair with `/code`, but to call models they must be enrolled
with `--allow-opencode-provider` or `--allow-free-models`, using their own providers and keys, and
nothing they spend is metered. The `generic` preset is this shape.

## Your own reverse proxy

The kit's proxy handles these. If you put your own in front:

- Allow request bodies of up to 100 MB: attachments, and at least 51 MB on
  `/chat/conversation/<id>/pdf-edit` (saving an edited PDF).
- Pass `/chat/api/v3/` with `GET`, `HEAD`, `POST`, `PUT`, `PATCH` and `DELETE`, without buffering the
  answers. The web interface uses it for chats, files, artifacts, projects, knowledge bases, memory,
  skills, tools, settings, connectors, computers, schedules, cloud environments and coding agents.
- Do not buffer `text/event-stream` answers on any other path either.
- Speak HTTPS with HTTP/2 or later to browsers. Over HTTP/1.1 the web interface opens no live event
  stream, so lists of sessions and approvals update more slowly, and chats changed in another window
  show so only on a reload or when the user comes back to the window.
- For native apps, also pass `/chat/app-sign-in` and `/chat/mcp/signed-in`, and the `Authorization`
  and `Last-Event-ID` headers.
- Pass `/chat/api/v2/browser-extension/config`, `/chat/api/v2/browser-extension/download` and
  `/chat/api/v2/code/browser`, the last with WebSocket upgrades, and add no `X-Frame-Options` or
  framing policy of your own to them.
- Set `PUBLIC_ORIGIN` to the address users type, or pass the original `Host`: writes from any other
  address are refused.
- Pass the terminals' WebSockets, `/chat/api/v2/code/terminal` and `/chat/api/v3/terminals/connect`,
  with WebSocket upgrades.
- Pass `/chat/api/v2/runs/` and `/chat/api/v2/transfer/`, with `POST`, `HEAD`, `PATCH` and `Range`.
- For computers, pass their WebSocket `/chat/api/v2/code/machine`, with upgrades, and the galopin
  downloads under `/chat/galopin/`.

Drop `/chat` from these paths if you serve the app at the root.

## Upgrading

- **From 0.94.1 or older**, the database is rewritten once at first start. Stop the chat on every
  replica and back up (including your S3 bucket) first. There is no rolling upgrade and no
  downgrade. See [The deploy kit](deploy-kit.md).
- Update all chat replicas together.
- Password reset by email (with `SMTP_HOST`) needs `AUTHELIA_RESET_PASSWORD_JWT_SECRET`.

## Presets (the deploy kit)

`./configure --preset` picks the starting set of services and features. You can change them later;
switching presets leaves no old feature setting behind.

| Preset       | Runs                                                                               | For                  |
| ------------ | ---------------------------------------------------------------------------------- | -------------------- |
| `homelab`    | gateway, console, chat, local document reader; no ledger, quotas or redaction      | one user or a family |
| `team`       | homelab + ledger, quotas, pattern-based PII redaction, Office previews (Gotenberg) | a team (the default) |
| `enterprise` | team + NER redaction (built locally) and headless-browser fetch                    | an organisation      |
| `satellite`  | the chat only, against a central Pystino and its IdP                               | a second site        |
| `generic`    | the chat only, against any OpenAI-compatible endpoint                              | no gateway at all    |

`satellite` still has per-user tokens and quotas, managed at the central Pystino, and no console
link. A central Pystino serves one chat client (several satellite chats share it, each with its
redirect address registered), and **deleting a user at the centre erases their data in only one
chat**, not on the satellites.

`COMPOSE_PROFILES` in `.env` lets you differ from any preset: `gateway` (Pystino and console),
`chat`, `authelia` (bundled identity provider, chosen with `--idp`, not by the preset), `redaction`,
`documents` (reader for uploaded files, included in `redaction`), `office` (Gotenberg),
`euro-office` (the [Office editor](office-editor-setup.md), `./configure --office-editor bundled`)
and `fetch` (headless browser). The proxy, Postgres and its `bootstrap` job always run.

Related pages: [Configuration](configuration.md), [headless browser](browser.md),
[Office editor](office-editor-setup.md), [`/code` panel](code-panel.md).
