# Google Workspace MCP

!!! info "Adapted from LibreChat's documentation"

    This page is adapted from LibreChat's
    [Google Workspace MCP](https://www.librechat.ai/docs/mcp_servers/google_workspace)
    page, MIT License, Copyright (c) 2026 LibreChat. The Google Cloud steps,
    scope lists, prompts and troubleshooting are theirs; the parts that differ
    for Cerea are rewritten. See `NOTICE`.

There are two ways to use Google Workspace from Cerea: Google's own servers, or a community server that you run yourself.

## Which one to use

| You have                                                                               | Use                                                                                                                        |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| A personal Google account, only for yourself                                           | Google's own servers, with its [personal setup](#set-up-google): one page, no app verification                             |
| Several users with personal Google accounts                                            | Google's own servers, with an **External** app: up to 100 users until Google verifies the app                              |
| A Google Workspace organization                                                        | Google's own servers, with an **Internal** app                                                                             |
| A Workspace organization that needs Forms or Apps Script, or one server for everything | The [community server](#one-server-for-all-of-google-workspace), with Google's internal-use exception from 1 February 2027 |

How they compare:

|                                     | Google's own servers                                                                      | Community server                                                                                                |
| ----------------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Runs                                | At Google. One connector for each product                                                 | On your computer or your server. One connector for all products                                                 |
| Products                            | Gmail, Drive, Docs, Sheets, Slides, Calendar, Chat, Tasks, Contacts                       | The same, and Forms and Apps Script                                                                             |
| You need                            | A Google Cloud project and an OAuth client marked for AI agents                           | A Google Cloud project and an OAuth client; a server with TLS if several users share it                         |
| Approval of actions                 | Google asks before sensitive ones, and Cerea too                                          | Cerea only                                                                                                      |
| Cost at Google                      | None. [5,000 requests a day](#limits-and-cost) for each product; more only on a paid tier | None within the [limits of Google's APIs](https://developers.google.com/workspace/guides/quota-overview)        |
| Cerea version                       | Later than 0.97.0, which does not find their sign-in                                      | Any                                                                                                             |
| Google's terms from 1 February 2027 | Allowed                                                                                   | Only inside a Workspace organization that has the [internal-use exception](#googles-rules-from-1-february-2027) |

### Google's rules from 1 February 2027

Google's [AI tools terms](https://workspace.google.com/terms/ai-tools/) require tools that an AI model drives to reach Google Workspace through Google's own servers or its command-line tool. [They apply from 1 February 2027](https://developers.google.com/workspace/guides/quota-usage-tiers). The community server calls Google's APIs instead. Google does not name it: that the rule covers it is our reading.

The exception is for use inside one Google Workspace organization. [Google's conditions](https://developers.google.com/workspace/guides/quota-dashboard#turn-on-internal):

- A Workspace **super administrator** turns it on, in the Google Cloud console under **Google Workspace → Dashboard → Internal-use exception**.
- The Google Cloud project belongs to that organization.
- The project has only **Internal** OAuth clients or service accounts, and no **External** consent screen.
- Only that organization uses the project, and no third party reaches Google Workspace data through it.

A personal Google account cannot have the exception. Google calls 1 February 2027 the start of enforcement, but does not say how it will enforce the rule. Its [pricing page](https://developers.google.com/workspace/guides/quota-pricing) says only that such tools are held to the free limits. Without the exception, don't rely on the community server after that day: its use would be outside the terms, and Google can [end access](https://developers.google.com/terms) for that.

Google's own servers have rules too. The same terms forbid, for example, training models on the data, and keeping it after you disconnect the tool.

### Limits and cost

For Google's own servers, a Google Cloud project gets at no cost up to 5,000 requests a day for each product, shared by all its users (Google gives no figure for the People API). Some tools count as several requests: a mail search counts as 10. Beyond the limit, Google refuses requests until the next day and charges nothing. You pay only if you move the project to Google's **Scaled Tier**: from 1 April 2027, every successful request to the Gmail, Drive and Calendar servers is then billed, from the first one ([prices](https://developers.google.com/workspace/guides/quota-pricing)). With the internal-use exception, an organization can ask for higher limits without the Scaled Tier.

## Google's own servers

Google runs a remote MCP server for each Google Workspace product. In Cerea, each one is a [connector](connectors.md) that users sign in to with their own Google account.

| Product               | Server URL                                  | What it can do                                    |
| --------------------- | ------------------------------------------- | ------------------------------------------------- |
| Gmail                 | `https://gmailmcp.googleapis.com/mcp/v1`    | Search and read mail, write drafts, send, label   |
| Google Drive          | `https://drivemcp.googleapis.com/mcp/v1`    | Search, read, create, update and share files      |
| Google Docs           | `https://docsmcp.googleapis.com/mcp/v1`     | Read and edit documents                           |
| Google Sheets         | `https://sheetsmcp.googleapis.com/mcp/v1`   | Read and edit values and formulas                 |
| Google Slides         | `https://slidesmcp.googleapis.com/mcp/v1`   | Read and edit presentations                       |
| Google Calendar       | `https://calendarmcp.googleapis.com/mcp/v1` | Read, create, change and answer events            |
| Google Chat           | `https://chatmcp.googleapis.com/mcp/v1`     | Search and read messages, send them               |
| Google Tasks          | `https://tasksmcp.googleapis.com/mcp/v1`    | Read and change tasks                             |
| Contacts (People API) | `https://people.googleapis.com/mcp/v1`      | Look up contacts and the organization's directory |

Add only the ones you need: every connector gives the assistant more tools to choose from. Google also has servers for Classroom and for one search over Gmail, Drive, Calendar and Chat, which need its [Developer Preview Program](https://developers.google.com/workspace/preview).

!!! note "What was checked"

    The addresses, tools and sign-in details were checked against Google's servers and its [setup guide](https://developers.google.com/workspace/guides/configure-mcp-servers) on 24 December 2026. A sign-in with a real Google account was not tested.

## Before you start

- **A Google Cloud project** where you can enable APIs and create OAuth clients.
- **Your Cerea address**, for example `https://chat.example.com`. Google requires `https`, except for `localhost`.
- **The callback address.** Cerea has one for all connectors, `https://<your Cerea address>/chat/mcp/callback`, and the connector's form shows it ready to copy. It is built from `PUBLIC_ORIGIN` and the base path (`/chat` unless you changed `APP_BASE`).

## Set up Google

**Only for your own account?** Google's [personal setup page](https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=web&isAgent=true) does steps 1, 2 and 3 at once: choose **Web application**, add Cerea's callback address, keep **Use this client for an AI-powered agent** selected, and copy the client ID and secret. The client then works only for your account.

For several users:

### 1. Enable the APIs

Leave out the products you don't want, and replace `PROJECT_ID`:

```bash
gcloud services enable --project=PROJECT_ID \
  gmail.googleapis.com gmailmcp.googleapis.com \
  drive.googleapis.com drivemcp.googleapis.com \
  docs.googleapis.com docsmcp.googleapis.com \
  sheets.googleapis.com sheetsmcp.googleapis.com \
  slides.googleapis.com slidesmcp.googleapis.com \
  calendar-json.googleapis.com calendarmcp.googleapis.com \
  chat.googleapis.com chatmcp.googleapis.com \
  tasksmcp.googleapis.com \
  people.googleapis.com
```

Docs, Sheets and Slides also need the Drive API.

### 2. Set up the consent screen

In the Google Cloud console, open **Google Auth Platform**:

1. If it is not configured yet, choose **Get Started** and enter an app name, a support email and a contact address.
2. Under **Audience**, choose **Internal** if all users are in your Google Workspace organization. Otherwise choose **External** and add the users under **Test users**.
3. Under **Data Access**, choose **Add or Remove Scopes**, paste the [scopes](#scopes) of your products under **Manually add scopes**, then **Add to Table**, **Update** and **Save**.

An **External** app that Google has not verified shows a warning at sign-in and is limited to 100 users. While it is in testing, sign-ins also end after 7 days.

### 3. Create the OAuth client

Under **Google Auth Platform → Clients**, create a client:

1. **Application type:** **Web application**.
2. **Authorized redirect URIs:** Cerea's callback address, such as `https://chat.example.com/chat/mcp/callback`. One client and one address serve all the products.
3. Select **Use this client for an AI-powered agent**. Without it, Google's servers refuse every call with `invalid token`.
4. **Create**, then copy the **Client ID** and **Client secret**.

### 4. For Google Chat: a Chat app

Sending messages needs a Chat app in the same project, also after the personal setup; reading does not. Open **Google Chat API → Manage → Configuration**, enter a name (`Chat MCP`), an avatar URL and a description, turn off **Enable interactive features**, and save. This needs a Google Workspace account.

## Add the connectors in Cerea

Add each product by its URL, for yourself under **Resources → Connectors → Add connector**, or for everyone under **Administration → Connectors**. Users of a shared connector still sign in with their own account.

1. Enter a name and the server URL from the table above.
2. Choose **Sign in with my own app details (advanced)** and enter the client ID and secret. On an administrator's connector, these are under **Add app details** once it is added.
3. In **Scopes**, enter the product's [scopes](#scopes). Don't leave the field empty: Cerea then asks for everything the server offers, which for Gmail includes full access to the mailbox.
4. Save. Each user, administrators included, then chooses **Sign in** under **Resources → Connectors** and accepts Google's consent screen.

If you change the scopes later, every user has to sign in again.

These servers can't be set in `MCP_SERVERS`, which has no sign-in per user.

### Scopes

These allow reading and writing. To allow reading only, leave out `gmail.compose`, `drive.file`, `documents`, `spreadsheets`, `presentations`, `calendar.events`, `chat.messages.create` and `tasks`.

**Gmail**

```text
https://www.googleapis.com/auth/gmail.readonly
https://www.googleapis.com/auth/gmail.compose
```

**Drive**

```text
https://www.googleapis.com/auth/drive.readonly
https://www.googleapis.com/auth/drive.file
```

**Docs**

```text
https://www.googleapis.com/auth/drive.readonly
https://www.googleapis.com/auth/drive.file
https://www.googleapis.com/auth/documents.readonly
https://www.googleapis.com/auth/documents
```

**Sheets**

```text
https://www.googleapis.com/auth/drive.readonly
https://www.googleapis.com/auth/drive.file
https://www.googleapis.com/auth/spreadsheets.readonly
https://www.googleapis.com/auth/spreadsheets
```

**Slides**

```text
https://www.googleapis.com/auth/drive.readonly
https://www.googleapis.com/auth/drive.file
https://www.googleapis.com/auth/presentations.readonly
https://www.googleapis.com/auth/presentations
```

**Calendar**

```text
https://www.googleapis.com/auth/calendar.calendarlist.readonly
https://www.googleapis.com/auth/calendar.events.freebusy
https://www.googleapis.com/auth/calendar.events.readonly
https://www.googleapis.com/auth/calendar.events
```

**Chat**

```text
https://www.googleapis.com/auth/chat.spaces.readonly
https://www.googleapis.com/auth/chat.memberships.readonly
https://www.googleapis.com/auth/chat.messages.readonly
https://www.googleapis.com/auth/chat.messages.create
```

**Tasks**

```text
https://www.googleapis.com/auth/tasks.readonly
https://www.googleapis.com/auth/tasks
```

**People API**

```text
https://www.googleapis.com/auth/directory.readonly
https://www.googleapis.com/auth/userinfo.profile
https://www.googleapis.com/auth/contacts.readonly
```

For more of what a server can do, Google lists further scopes: for example `gmail.modify` to label mail or move it to the bin, and `chat.memberships` to change who is in a space.

## Google asks before some actions

Google's servers ask for approval themselves before sensitive actions, such as sending mail to others, sharing a file or moving something to the bin. The question appears in the chat, in addition to Cerea's own approval. An **Always allow** answer is saved by Google for 90 days; users can remove it in [Workspace Studio settings](https://studio.workspace.google.com/settings).

In a scheduled chat there is nobody to answer. For those, you can add the server with `/mcp/v1self` at the end instead of `/mcp/v1`: it leaves out the tools that always need an answer. The People API has no such address.

Google Workspace administrators can restrict what agents may do in their organization, and those rules win over a user's approval.

## Try it

| Server   | Prompt                                                                     |
| -------- | -------------------------------------------------------------------------- |
| Gmail    | "Find my latest email about the marketing plan."                           |
| Gmail    | "Draft an email to ariel@example.com saying I approve the marketing plan." |
| Drive    | "Find a file named Marketing Plan and summarize it."                       |
| Calendar | "When is my next meeting with Ariel?"                                      |
| Chat     | "Search recent Google Chat messages about the marketing plan."             |
| Tasks    | "Add a task to send Ariel the marketing plan by Friday."                   |
| People   | "According to my Google profile, what's my name?"                          |

Treat mail, documents and messages as untrusted: they can contain text written to mislead the assistant.

## Troubleshooting

| Symptom                                         | What to check                                                                                                                     |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Cerea says that no sign-in is needed            | Update Cerea, then use **Check** on the connector.                                                                                |
| `redirect_uri_mismatch`                         | The redirect URI in Google's client must be exactly the callback address shown in Cerea's form.                                   |
| Tools are listed, but calls say `invalid token` | Select **Use this client for an AI-powered agent** on the OAuth client. If an existing client doesn't offer it, create a new one. |
| **Sign in** is disabled                         | The connector has no client ID and secret yet.                                                                                    |
| Google shows an unverified app warning          | Expected for an **External** app that Google has not verified.                                                                    |
| The sign-in ends after 7 days                   | The app is **External** and in testing. Publish it, or use **Internal**.                                                          |
| The sign-in ends after an hour                  | Google issued no refresh token. Sign in again and accept the consent screen.                                                      |
| The Chat app can't be configured                | The project belongs to a personal Google account. Use a Google Workspace account, or only read messages.                          |

## One server for all of Google Workspace

[`taylorwilsdon/google_workspace_mcp`](https://github.com/taylorwilsdon/google_workspace_mcp) (MIT license, Python) is a community project, not Google's: one server with more than 120 tools for Gmail, Drive, Calendar, Docs, Sheets, Slides, Forms, Tasks, Contacts, Chat and Apps Script. It calls Google's APIs with your own OAuth client, set up as above with these differences: use the server's own callback address instead of Cerea's, leave **Use this client for an AI-powered agent** off, and enable the APIs that its [README](https://github.com/taylorwilsdon/google_workspace_mcp#readme) lists for your products. Tasks, Forms and Apps Script each need one that is not in the command above.

- **Fewer tools:** `--tool-tier core`, `extended` or `complete`; `--tools gmail drive calendar` for some products only; `--read-only`.
- **Check first whether you may use it:** see [Google's rules from 1 February 2027](#googles-rules-from-1-february-2027).

### On your own computer

Run it as a [local connector](local-connectors.md), so the credentials stay on your computer. Add `http://localhost:8000/oauth2callback` to the OAuth client's redirect URIs, then in galopin's `mcp.json`:

```json
{
	"mcpServers": {
		"google": {
			"command": "uvx",
			"args": ["workspace-mcp", "--tool-tier", "core"],
			"env": {
				"GOOGLE_OAUTH_CLIENT_ID": "${GOOGLE_OAUTH_CLIENT_ID}",
				"GOOGLE_OAUTH_CLIENT_SECRET": "${GOOGLE_OAUTH_CLIENT_SECRET}"
			},
			"description": "Google Workspace"
		}
	}
}
```

The first use opens Google's sign-in in the browser of that computer.

### Hosted, for several users

Run it behind TLS with `MCP_ENABLE_OAUTH21=true`, `WORKSPACE_EXTERNAL_URL` set to its public address, and `--transport streamable-http`. Add `https://<its address>/oauth2callback` to the OAuth client's redirect URIs, and the server's `/mcp` address in Cerea as a connector. Cerea registers itself, so no app details are needed; each user then signs in to Google.

!!! warning "Partly tested"

    We ran the hosted server and checked that it offers the sign-in and registration Cerea needs. A sign-in with a Google account, and the local setup, were not tested.
