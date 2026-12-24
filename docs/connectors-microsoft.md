# Microsoft 365 and Outlook connectors

!!! info "For administrators and users who add connectors"

    Ways to reach Microsoft mail, calendar, files and documentation from Cerea. How connectors work in general: [Connectors](connectors.md); servers on your own computer: [Local connectors](local-connectors.md).

You don't need Microsoft's own server, Work IQ, or its billing: the community servers below use Microsoft's Graph API with your own account, and Cerea works with them as before. Which one fits depends on the account:

| You have                                              | Use                                                                        | Needs                                                                                                                    |
| ----------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| A work or school account, and Microsoft's own service | [Work IQ](#work-iq-microsofts-own-server)                                  | A Global Administrator, once; Microsoft bills it by use                                                                  |
| A work or school account, without Work IQ             | [Softeria ms-365-mcp-server](#softeria-ms-365-mcp-server)                  | By default, an [administrator's approval](#work-and-school-accounts); hosted, also an app in Entra and a server with TLS |
| A personal account (Outlook.com, Hotmail, Live)       | [Softeria ms-365-mcp-server](#softeria-ms-365-mcp-server) on your computer | Nothing else                                                                                                             |
| A personal account, mail and calendar only            | [outlook-mcp](#personal-accounts-mpalermitioutlook-mcp) on your computer   | Your own app in Azure                                                                                                    |
| Any                                                   | [Microsoft Learn](#microsoft-learn-documentation), for documentation only  | Nothing                                                                                                                  |

!!! note "What was checked"

    The instructions follow each project's documentation as of 24 December 2026. We checked that Cerea finds the sign-in of Work IQ and of a hosted Softeria server. A sign-in with a real Microsoft account was not tested with any of them.

## Work IQ, Microsoft's own server

[Work IQ](https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/work-iq/mcp/overview) is one remote server for a work account's mail, calendar, files, chats, sites and people. Users see only what their own Microsoft 365 account can see.

**What it costs.** Use from Cerea is billed in Copilot Credits, also for users who have a Microsoft 365 Copilot licence. An administrator sets a budget for the users in the Microsoft 365 admin center.

**Reading only, by default.** The permission below covers reading and writing, but Microsoft's policy blocks creating, changing, deleting and sending until an administrator allows it, under **Agents → Tools → Work IQ MCP → Policy** in the [Microsoft 365 admin center](https://admin.microsoft.com). A change there applies to the whole organization and can take 24 hours.

### Set it up in Microsoft 365

A Global Administrator does this once:

1. [Enable Work IQ](https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/work-iq/enable-work-iq) for the organization, with a billing plan that covers the users.
2. In the [Entra admin center](https://entra.microsoft.com), under **App registrations → New registration**, register an app. Under **Supported account types**, choose accounts in any organization (multitenant): Work IQ sends users to Microsoft's sign-in page for all organizations, which refuses a single-tenant app. If the page offers to allow only certain tenants, allow only yours. As **Redirect URI**, choose **Web** and enter Cerea's callback address, `https://<your Cerea address>/chat/mcp/callback`. The connector's form in Cerea shows it.
3. Under **API permissions → Add a permission → APIs my organization uses**, search for `fdcc1f02-fc51-4226-8753-f668596af7f7` (Work IQ), and add the delegated permission **WorkIQAgent.Ask**. Then **Grant admin consent**.
4. Under **Certificates & secrets**, create a client secret and copy its **Value**. Note when it expires: sign-ins stop working then. To change the secret in Cerea, remove the connector and add it again.
5. Copy the **Application (client) ID** from the app's overview.

### Add it in Cerea

Under **Administration → Connectors** for everyone, or **Resources → Connectors** for yourself:

1. Enter the URL `https://workiq.svc.cloud.microsoft/mcp`.
2. Choose **Sign in with my own app details (advanced)** and enter the client ID and the secret. On an administrator's connector, these are under **Add app details** once it is added.
3. In **Scopes**, enter both of these. Without `offline_access`, users have to sign in again about every hour.

   ```text
   offline_access
   api://workiq.svc.cloud.microsoft/WorkIQAgent.Ask
   ```

4. Save. Each user then chooses **Sign in** under **Resources → Connectors** and uses their work account.

If something fails:

| Message                                             | What to check                                                                                                                                                                                                                   |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AADSTS50011`                                       | The redirect URI in Entra is not exactly Cerea's callback address.                                                                                                                                                              |
| `AADSTS50194`                                       | The app is registered for one organization only. Make it multitenant.                                                                                                                                                           |
| "Need admin approval"                               | Admin consent is missing: see step 3 above.                                                                                                                                                                                     |
| Signed in, but reading data is refused              | Add Microsoft's [`WorkIQ.Read`](https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/work-iq/permissions) permission in Entra, with consent, and `api://workiq.svc.cloud.microsoft/WorkIQ.Read` to **Scopes**. |
| Changes are refused although the policy allows them | The same with the permission `WorkIQ.Act`.                                                                                                                                                                                      |

!!! info "The separate mail, calendar and Teams servers"

    Microsoft also lists one server per application, at `https://agent365.svc.cloud.microsoft/agents/tenants/…`. It keeps them [for compatibility only](https://learn.microsoft.com/en-us/microsoft-agent-365/mcp-server-reference/mail) and advises against them for new projects.

## Softeria ms-365-mcp-server

[`Softeria/ms-365-mcp-server`](https://github.com/Softeria/ms-365-mcp-server) (MIT license, Node) is a community project with more than 300 tools for Outlook mail and calendar, OneDrive, Excel, OneNote, To Do, Planner and contacts. It also has tools for Teams, SharePoint and shared mailboxes, for [work and school accounts](#work-and-school-accounts) only.

- **Fewer tools:** `--preset mail,calendar,files` (`--list-presets` shows them all), or `--read-only`. It asks Microsoft only for the permissions of the tools you keep.
- **Files:** a file it returns is saved in the chat. See [Files a connector returns](connectors.md#files-a-connector-returns).

### On your own computer

Run it as a [local connector](local-connectors.md), so the sign-in stays on your computer. Sign in once, with the link and code it prints. Use the same options here as in `mcp.json` below, because they decide which permissions it asks for:

```sh
MS365_MCP_TENANT_ID=consumers npx -y @softeria/ms-365-mcp-server --preset mail,calendar,files --login
```

Then, in galopin's `mcp.json`:

```json
{
	"mcpServers": {
		"microsoft": {
			"command": "npx",
			"args": ["-y", "@softeria/ms-365-mcp-server", "--preset", "mail,calendar,files"],
			"env": { "MS365_MCP_TENANT_ID": "consumers" },
			"description": "Outlook mail, calendar and OneDrive"
		}
	}
}
```

`consumers` is for a personal account; without it, the sign-in ends after about an hour. For a work or school account, leave it out and read the next section.

### Work and school accounts

**Which tools.** Mail, calendar and OneDrive need no further options. With them, `--org-mode` adds only shared calendars, meeting rooms and sensitivity labels, for wider permissions. For Teams, SharePoint and shared mailboxes, use `--org-mode` with a preset that has them: `--preset teams`, or `--preset work` for all, which asks for more than 50 permissions, some of them for the whole organization. Print the exact list for your options before you ask for approval:

```sh
npx -y @softeria/ms-365-mcp-server --preset mail,calendar,files --list-permissions
```

With `--preset mail,calendar,files`, version 0.207.6 asks for:

| Options                  | Microsoft Graph permissions (delegated)                                                                                                        |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `--read-only`            | `Mail.Read`, `Calendars.Read`, `Files.Read`, `MailboxSettings.Read`, `User.Read`                                                               |
| None                     | `Mail.ReadWrite`, `Mail.Send`, `Calendars.ReadWrite`, `Files.ReadWrite`, `MailboxSettings.Read`, `MailboxSettings.ReadWrite`, `User.Read`      |
| `--org-mode --read-only` | The read-only ones, and `Calendars.Read.Shared`, `Place.Read.All`, `SensitivityLabel.Read`                                                     |
| `--org-mode`             | Those for reading and writing, and `Calendars.Read.Shared`, `Files.Read.All`, `Place.Read.All`, `Place.ReadWrite.All`, `SensitivityLabel.Read` |

`--allowed-scopes "User.Read Mail.Read"` narrows it further: the server then hides the tools that need anything else. The permissions are delegated, so users reach only what their own account can.

**Administrator approval.** With [Microsoft's default consent settings](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/manage-app-consent-policies), users cannot approve access to mail or calendars themselves, not even for reading. They see "Need admin approval", unless their organization has changed the settings. The clearest way is an app of your own, which an administrator registers in the [Entra admin center](https://entra.microsoft.com) under **App registrations → New registration**:

1. Choose accounts in this organization only (single tenant).
2. Under **API permissions**, add the Microsoft Graph **delegated** permissions that `--list-permissions` prints for your options, then **Grant admin consent**.
3. For the server on users' computers: under **Authentication**, turn on **Allow public client flows**. No redirect URI and no secret are needed. For a hosted server, see the next section.
4. Give users the **Application (client) ID** and the **Directory (tenant) ID**. They set them for the sign-in command and under `env` in `mcp.json`, with the same options in both places:

   ```sh
   MS365_MCP_CLIENT_ID=… MS365_MCP_TENANT_ID=… \
     npx -y @softeria/ms-365-mcp-server --preset mail,calendar,files --login
   ```

This sign-in uses a code typed in the browser. Your organization may block that kind of sign-in: Microsoft offers a [policy](https://learn.microsoft.com/en-us/entra/identity/conditional-access/managed-policies) for it. The hosted server does not use it.

### Hosted, for several users

One server can serve many users: each signs in with their own Microsoft account, and the server keeps no sign-ins. The project's [deployment guide](https://github.com/Softeria/ms-365-mcp-server/blob/main/docs/deployment.md) covers hosting. For Cerea:

1. **In Entra**, register an app with Cerea's callback address, `https://<your Cerea address>/chat/mcp/callback`, as its **Web** redirect URI. Use Cerea's address and not the server's, which has no callback of its own. Choose this organization only (single tenant), add the Microsoft Graph permissions that `--list-permissions` prints for your options, grant admin consent, and create a client secret.
2. **Run the server** behind TLS, with dynamic registration switched on. The server has it off by default, and Cerea needs it to register itself:

   ```sh
   docker run -p 3000:3000 \
     -e MS365_MCP_CLIENT_ID=… \
     -e MS365_MCP_CLIENT_SECRET=… \
     -e MS365_MCP_TENANT_ID=… \
     -e MS365_MCP_PUBLIC_URL=https://mcp.example.com \
     -e MS365_MCP_ALLOWED_REDIRECT_URIS=https://chat.example.com/chat/mcp/callback \
     ghcr.io/softeria/ms-365-mcp-server:latest \
     --http 3000 --preset mail,calendar,files --enable-dynamic-registration
   ```

3. **In Cerea**, add `https://mcp.example.com/mcp` as a connector and choose **Sign in**. It needs no app details.

`MS365_MCP_TENANT_ID` is your organization's tenant ID. To serve personal accounts instead, register the app for **Personal Microsoft accounts only**, set it to `consumers`.

## Personal accounts: mpalermiti/outlook-mcp

[`mpalermiti/outlook-mcp`](https://github.com/mpalermiti/outlook-mcp) (MIT license, Python) is an MCP server for **personal** Microsoft accounts (Outlook.com, Hotmail, Live). Work and school accounts are not supported. It is a good fit if you want mail, calendar, contacts and tasks and do not need files.

- **Install:** `uv tool install outlook-graph-mcp`.
- **Azure app:** you register your own app in Azure with **Supported account types: Personal Microsoft accounts only** and **Allow public client flows** set to Yes. No client secret is needed. Registering an app needs an Azure account, which is free but asks for a credit card. Put the client ID in `~/.outlook-mcp/config.json` (`"client_id"`).
- **Sign in:** `outlook-mcp auth` (device code). Delegated scopes: `Mail.ReadWrite`, `Mail.Send`, `Calendars.ReadWrite`, `Contacts.ReadWrite`, `Tasks.ReadWrite`, `MailboxSettings.Read`, `User.Read` and `offline_access`. Tokens go in the OS keyring.
- **Safety:** `"read_only": true` blocks the write tools, and `read_only_consent: true` asks Microsoft for read permissions only. One mailbox per process.

### In Cerea: a local connector

Run it through galopin over stdio, so the tokens stay on your computer (after `outlook-mcp auth`):

```json
{
	"mcpServers": {
		"outlook": {
			"command": "outlook-mcp",
			"description": "My Outlook.com mailbox and calendar"
		}
	}
}
```

### In Cerea: HTTP, for one user

With `OUTLOOK_MCP_TRANSPORT=streamable-http` it serves MCP at `/mcp` and requires a bearer token (`OUTLOOK_MCP_HTTP_TOKEN`, mandatory); it has no TLS of its own, so put it behind a TLS proxy. Add it as a connector with a **static token** (the bearer). Because it serves a single mailbox, a connector published to everyone would give everyone that one mailbox: use it only as your own connector.

## OneDrive with a work account: MrFixit96/onedrive-mcp-server

[`MrFixit96/onedrive-mcp-server`](https://github.com/MrFixit96/onedrive-mcp-server) (MIT license, Python) lists, searches, uploads, downloads and shares OneDrive files, and nothing else. Use it as a local connector for a work account: install it with `pip install git+https://github.com/MrFixit96/onedrive-mcp-server.git`, run `onedrive-mcp auth` once, and set `"command": "onedrive-mcp"` in galopin's `mcp.json`.

It signs in with the identity of a Microsoft Office app, by device code. Many organizations block or watch such sign-ins, so ask your IT department first. The [hosted Softeria server](#hosted-for-several-users) avoids this.

## Microsoft Learn documentation

Microsoft's documentation server, `https://learn.microsoft.com/api/mcp`, works without signing in. Add it under **Resources → Connectors** (or **Administration → Connectors** for everyone); Cerea finds that it needs no authentication.

## Credits

| Project                                                                           | Licence |
| --------------------------------------------------------------------------------- | ------- |
| [Softeria/ms-365-mcp-server](https://github.com/Softeria/ms-365-mcp-server)       | MIT     |
| [mpalermiti/outlook-mcp](https://github.com/mpalermiti/outlook-mcp)               | MIT     |
| [MrFixit96/onedrive-mcp-server](https://github.com/MrFixit96/onedrive-mcp-server) | MIT     |
