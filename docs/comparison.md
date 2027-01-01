# How Cerea compares

This page backs up the comparison table in the [README](https://github.com/paoloviviani/Cerea#how-it-compares).
It says what each project does and does not do, links the source for each claim, and says where other
projects are ahead of Cerea and Pystino. It was checked on **18 December 2026** against Cerea 0.90.x and
Pystino 0.41.x.

It is one maintainer's reading of public sources, and it will go out of date. Several of these projects
release weekly. If something here is wrong, please [open an issue](https://github.com/paoloviviani/Cerea/issues).

## How to read it

- **Where the evidence comes from.** Claims about other projects rest on their release pages, licence
  files and official documentation, read on 18 December 2026. Where a claim rests on a vendor blog, an
  aggregator or a search summary, it is marked **(secondary)**. Where nothing could be found either way,
  the cell is "?" and the reason is given below.
- **Cerea and Pystino's own claims** are checked against this repository's documentation and code, and
  against Pystino's documentation. The survey behind the other projects' cells did not test Cerea or
  Pystino; this page links the page that describes each feature instead.
- **Enterprise-only and non-OSI.** "EE" means an enterprise or paid edition. "Not OSI" means a licence
  the Open Source Initiative has not approved. Both are stated as facts about the licence, not as
  judgements.
- **Key.** ✓ built in · ~ partial, add-on or paid tier · — not offered · ? not verified · ■ ours alone.
  "gw" means the project offers it as a gateway feature, not in a chat.

## The table

|                                                     | Open WebUI           | LibreChat | LobeHub         | Onyx     | n8n                   | LiteLLM  | Bifrost         | Coder     | **Cerea + Pystino**   |
| --------------------------------------------------- | -------------------- | --------- | --------------- | -------- | --------------------- | -------- | --------------- | --------- | --------------------- |
| Chat UI for end users                               | ✓                    | ✓         | ✓               | ✓        | ~                     | ~        | —               | ~         | **✓**                 |
| Agents with tools                                   | ✓                    | ✓         | ✓               | ✓        | ✓                     | —        | —               | ✓         | **✓**                 |
| MCP                                                 | ✓ ¹                  | ✓         | ✓ ²             | ✓        | ✓                     | ✓ gw     | ✓ gw            | ✓         | **✓ incl. your own**  |
| Knowledge bases / search                            | ✓                    | ✓         | ✓               | ✓        | ✓                     | —        | —               | —         | **✓**                 |
| Code execution                                      | ✓                    | ✓         | ✓               | ✓        | ✓                     | —        | —               | ✓         | **✓**                 |
| ■ Office files: create, edit, version               | —                    | —         | ~               | ~        | —                     | —        | —               | —         | **✓**                 |
| Coding agents on your own machines, from the chat   | ~                    | ~         | ✓               | —        | —                     | —        | —               | ~         | **✓**                 |
| Browser use in your own signed-in browser           | ?                    | —         | ~               | —        | —                     | —        | —               | —         | **✓**                 |
| Visual workflow builder                             | —                    | —         | —               | —        | ✓                     | —        | —               | —         | **—**                 |
| Budgets / rate limits per user or group             | —                    | ~         | ?               | ~        | —                     | ✓        | ✓               | ~         | **✓**                 |
| PII redaction before the model                      | ~                    | —         | ?               | ~        | ~                     | ✓        | ~               | ?         | **✓**                 |
| One sign-in across chat, gateway and agents         | —                    | ~         | —               | —        | —                     | ~        | ~               | ~         | **✓**                 |
| From your phone, tools running on your own computer | ~                    | ?         | ?               | —        | —                     | —        | —               | —         | **✓**                 |
| Scheduled and background agent tasks                | ✓                    | ~         | ✓               | ✓        | ✓                     | —        | —               | ?         | **✓**                 |
| Licence                                             | custom, not OSI + EE | MIT       | custom, not OSI | MIT + EE | source-available + EE | MIT + EE | Apache-2.0 + EE | AGPL + EE | **Apache-2.0, no EE** |

¹ Users can add their own MCP servers only through the Tether desktop app, which is free for personal,
non-commercial use and needs a paid Enterprise licence for commercial use or production use in an
organisation.

² Users can add their own remote MCP servers on the web and in the desktop app. Servers that run on
the user's own computer need the desktop app.

The two MCP cells with a note were checked again on 31 December 2026.

Two things the table cannot show:

- A "✓" in Cerea's column is what the documentation says Cerea does. It is not a statement that Cerea
  does it better. In several rows another project is ahead; see [where others are ahead](#where-others-are-ahead-of-cerea-and-pystino).
- "Cerea + Pystino" is two projects. Cerea runs without Pystino against any OpenAI-compatible endpoint,
  but then the gateway rows (budgets, redaction, one sign-in) do not apply. See [what needs Pystino](#what-needs-pystino).

## What changed in this edition

The previous edition (18 November 2026) was checked a month earlier. Since then:

- The columns Dify and Envoy AI Gateway were replaced by n8n and Bifrost, and LobeHub was added.
  n8n now has an end-user chat, scheduled agents and a PII guardrail node. Envoy AI Gateway was renamed
  Agent Router and moved to the Agentic AI Foundation in October 2026; Bifrost is the closer open-source
  peer to Pystino. Dify is still a visual builder with an enterprise tier for single sign-on; it left the table to keep it at
  nine columns.
- A row was added, **scheduled and background agent tasks**, because most of the projects now have
  some version of it.
- Two "ours alone" marks were removed: **browser use in your own signed-in browser** and **from your
  phone, tools running on your own computer**. Open WebUI, LobeHub and Cherry Studio now do parts of
  both. The mark on **Office files** stays, and see [Office files](#office-files) for what it does and
  does not claim.
- Fourteen cells changed in the columns that stayed, mostly because other projects shipped features.
  The per-project sections below describe each one.

## What each project does and does not do

Each section lists what the survey found, with the source. Cells marked "?" say why.

### Open WebUI

Version 0.14.2 (18 December 2026). Nine releases in six weeks, from 0.13.0 on 3 November
([releases](https://github.com/open-webui/open-webui/releases)).

- **Chat, agents, knowledge, code: yes.** See [features](https://docs.openwebui.com/features/),
  [tools](https://docs.openwebui.com/features/tools/), [knowledge](https://docs.openwebui.com/features/knowledge/),
  [web search](https://docs.openwebui.com/features/web-search/) and [Open Terminal](https://docs.openwebui.com/features/open-terminal/).
- **MCP: yes; users' own servers only through Tether.** An administrator adds Streamable HTTP servers and
  chooses which users or groups can use them; stdio servers go through mcpo. "Users can add MCP servers
  for themselves only through the Tether app, which runs them on their own computer"
  ([MCP](https://docs.openwebui.com/features/tools/mcp)). Tether is free for personal, non-commercial
  use; "commercial or organizational production use requires an Open WebUI Enterprise License"
  ([Tether](https://docs.openwebui.com/ecosystem/tether)). The MCP page names no charge for servers an
  administrator adds.
- **Coding agents on your own computer: partly.** Claude Code, Codex and Pi appear in the model picker
  "with voice calls and tool approvals" (0.13.1, 8 November), with folder workspaces, SSH and mid-run
  corrections since 0.13.5 ([releases](https://github.com/open-webui/open-webui/releases)). Use by an
  organisation needs an Enterprise licence ([enterprise page](https://docs.openwebui.com/enterprise/)).
  Admin-provisioned Terminals are Enterprise too.
- **Browser: unverified.** 0.13.0 added "desktop and browser tabs for computer-use", described as a
  shared Chrome session. Nothing found shows it is the user's own signed-in browser.
- **Phone: partly.** Tether links the user's computer, and 0.14.2 adds mobile-friendly diff review. The
  second part is inferred from release notes.
- **Scheduled and background tasks: yes.** [Automations](https://docs.openwebui.com/features/automations/),
  with change detection and webhooks in 0.14.0, and visible background sub-agents in 0.14.1.
- **Office files: no.** A PowerPoint preview (0.13.0) and version history for its own Notes (0.14.1),
  which are not Office files.
- **Visual builder: no.** Functions are code. **Budgets: no**, only token-spend analytics are
  documented. **PII: partly**, through admin-written filter functions, nothing built in.
- **One sign-in: no.** OIDC, LDAP and SCIM cover Open WebUI only ([sign-in docs](https://docs.openwebui.com/features/authentication-access/auth/sso)).
- **Licence: not OSI.** BSD-3 plus a branding clause that applies above 50 users per 30 days
  ([LICENSE](https://raw.githubusercontent.com/open-webui/open-webui/main/LICENSE)); Tether and
  Terminals for organisations need an Enterprise licence.

### LibreChat

Version 0.8.9 (17 November 2026).

- **Chat, agents (with subagents and skills), code, knowledge: yes** ([README](https://raw.githubusercontent.com/danny-avila/LibreChat/main/README.md)).
- **MCP: yes.** Users with permission add remote servers; authentication by key, OAuth or OIDC
  on-behalf-of; stdio servers are admin-only ([MCP docs](https://www.librechat.ai/docs/features/mcp)).
- **Office files: no.** 0.8.8 accepts PowerPoint templates and lets users download the original Office
  files, with no editing or versions ([0.8.8](https://www.librechat.ai/changelog/v0.8.8)).
- **Coding agents on your computer: partly.** "BYOM (bring-your-own-machine) coding in beta"
  ([releases](https://github.com/danny-avila/LibreChat/releases)).
- **Browser: no.** **Visual builder: no** (the agent builder is a form).
- **Budgets: partly.** A per-user credit balance ([balance docs](https://www.librechat.ai/pl/docs/configuration/librechat_yaml/object_structure/balance)),
  and 0.8.8 reserves credits for in-flight requests.
- **PII: no.** "Bounded PII text transformation groundwork"; matching messages are blocked, not redacted.
- **One sign-in: partly.** OIDC on-behalf-of to MCP servers, but no gateway.
- **Phone: unverified.** No source found either way.
- **Scheduled: partly.** Scheduled chats are beta and off by default; a background responses API came in
  0.8.9 ([releases](https://github.com/danny-avila/LibreChat/releases)).
- **Licence:** MIT ([LICENSE](https://raw.githubusercontent.com/danny-avila/LibreChat/main/LICENSE)).

### LobeHub

Version 2.3.9 (11 December 2026).

- **Chat, agents (agent groups), knowledge: yes.** **Scheduled: yes**, "agents can run on a schedule,
  including while you are away" ([docs](https://lobehub.com/docs/usage/start),
  [agent team](https://lobehub.com/docs/usage/agent/agent-team)).
- **MCP: yes, including users' own servers.** Users add remote HTTP servers in the settings. Servers that
  run on the user's computer (stdio), and addresses on it or on the local network, need the desktop app
  ([MCP marketplace](https://lobehub.com/docs/usage/community/mcp-market)). That page does not say
  whether a self-hosted server differs.
- **Code: yes**, through a cloud sandbox and execution devices. Whether the cloud sandbox is available
  self-hosted is not stated.
- **Coding agents on your computer: yes.** 2.3.9 runs shell code blocks in a local or selected device
  terminal, and shared devices need an exec grant ([releases](https://github.com/lobehub/lobehub/releases)).
- **Browser: partly.** "Browser pairing … fewer tools than desktop" ([feature status](https://lobehub.com/docs/usage/feature-status)).
- **Office files: partly.** Only "PPT/PDF prompt guidelines for the sandbox".
- **Budgets and PII: unverified.** Not covered for self-hosted use; a rate-limit card in 2.3.9 relates to
  its cloud plans.
- **Phone: unverified.** iOS and Android apps exist ([get LobeHub](https://lobehub.com/docs/usage/getting-started/get-lobehub)),
  but no source shows a phone driving a desktop device.
- **One sign-in: no.** **Visual builder: none documented.**
- **Licence: not OSI.** The LobeHub Community License is Apache-2.0 plus a commercial licence needed to
  distribute derivatives, and it lets the producer tighten terms
  ([LICENSE](https://raw.githubusercontent.com/lobehub/lobehub/main/LICENSE)).

### Onyx

Version 5.2.x, with a 6.0 beta.

- **Chat, agents, knowledge (agentic search), web search: yes** ([README](https://github.com/onyx-dot-app/onyx/blob/main/README.md)).
  **MCP: yes**, configured by the admin ([MCP admin](https://docs.onyx.app/admins/plugins/mcp.md)).
  **Code: yes**, on the server ([code interpreter](https://docs.onyx.app/overview/core_features/code_interpreter.md)).
- **Office files: partly.** Craft lists presentations, spreadsheets and documents as deliverables, and
  Markdown exports as .docx ([Craft](https://docs.onyx.app/overview/core_features/craft)).
- **Coding agents on your computer: no.** Craft runs opencode in a sandbox "isolated from your computer".
- **Browser: no.** **Visual builder: no.** **Phone: no** (a mobile client exists, without tools on the
  user's computer).
- **Budgets: partly, Enterprise only.** "Spending limits require an Enterprise plan"
  ([spending limits](https://docs.onyx.app/admins/advanced_configs/spending_limits.md)).
- **PII: partly, Enterprise only.** A query-processing hook runs before the text is sent to the model
  ([hook extensions](https://docs.onyx.app/admins/advanced_configs/hook_extensions.md)).
- **One sign-in: no.** OIDC and SAML are free ([pricing](https://www.onyx.app/pricing)), but there is no gateway.
- **Scheduled: yes.** [Craft scheduled tasks](https://docs.onyx.app/overview/core_features/craft_scheduled_tasks.md),
  and a background agent in the [6.0 beta](https://github.com/onyx-dot-app/onyx/releases/tag/v6.0.0-beta.2).
- **Licence:** MIT outside the `ee/` directory ([LICENSE](https://github.com/onyx-dot-app/onyx/blob/main/LICENSE)).

### n8n

Version 3.6.8 (stable).

- **Chat: partly.** Chat Hub is built in, but the chat-only user role is on paid tiers
  ([Chat Hub](https://docs.n8n.io/advanced-ai/chat-hub)).
- **Agents and scheduled runs: yes**, with sub-agents, schedules and approvals since 2.40
  ([release notes](https://docs.n8n.io/release-notes/)). Approval cards reach Slack (3.0), WhatsApp (3.4)
  and Teams (3.6).
- **MCP: yes** (client with tool approvals in 2.6, server in 2.29). **Knowledge: yes** (vector-store
  nodes; not re-verified in this pass). **Code: yes**, with a Code node; the sandboxed assistant is a
  Business or Enterprise feature.
- **Visual workflow builder: yes.** It is what n8n is.
- **Office files, coding agents on your computer, browser, phone: none found.**
- **Budgets: no.** Per-turn token and cost tracking in 3.4, with no enforcement found.
- **PII: partly.** The Guardrails node redacts input before the model, but only in workflows that include
  it ([Guardrails](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-langchain.guardrails/)).
- **One sign-in: no.** SAML and OIDC are paid ([SAML](https://docs.n8n.io/user-management/saml),
  [OIDC](https://docs.n8n.io/user-management/oidc)).
- **Licence: source-available.** Sustainable Use License, with `.ee` files under the n8n Enterprise
  License ([LICENSE](https://github.com/n8n-io/n8n/blob/master/LICENSE.md)).

### LiteLLM

Version 1.114.1 (stable), 1.115.0 release candidate.

- **Chat: partly.** "Gateway Chat" with a dashboard in 1.115.0rc1, a release candidate
  ([changelog](https://docs.litellm.ai/release_notes)).
- **MCP: yes, as a gateway feature**, in the open-source edition ([enterprise page](https://docs.litellm.ai/docs/enterprise)).
- **Budgets: yes.** Budgets, rate limits and virtual keys are open source; input and output token limits
  arrived in 1.113.0.
- **PII: yes.** Presidio masking is open source; several other guardrail integrations are Enterprise.
  It needs separate analyser and anonymiser services, and generic Presidio redaction is not reversible
  **(secondary)** ([requesty](https://www.requesty.ai/blog/llm-guardrails-pii-redaction-gateways)).
- **One sign-in: partly.** Identity-aware proxy sign-in (release candidate). Admin-UI single sign-on is free
  "for up to 5 users"; JWT authentication is Enterprise ([enterprise page](https://docs.litellm.ai/docs/enterprise)).
- **Everything else (agents, knowledge, code, Office, coding agents, browser, builder, phone,
  scheduled): not offered.**
- **Licence:** MIT plus a `litellm/enterprise/` directory ([LICENSE](https://github.com/BerriAI/litellm/blob/main/LICENSE)).
  Third parties cite a March 2026 PyPI supply-chain compromise (versions 1.82.7 and 1.82.8) **(secondary)**
  ([thefrontierwire](https://thefrontierwire.com/articles/litellm-alternatives/)).

### Bifrost

Transports 2.9.1. A gateway, with no end-user chat or agents found.

- **MCP: yes, as a gateway feature.** The repository describes itself as an "LLM, MCP and agent gateway",
  but its README's enterprise section also names "MCP gateway". That conflict is not resolved here
  ([GitHub](https://github.com/maximhq/bifrost)).
- **Budgets: yes.** Customer, team and virtual-key budgets, refusing with HTTP 402 `budget_exceeded`;
  budgets owned by individual users are Enterprise ([virtual keys](https://docs.getbifrost.ai/features/governance/virtual-keys)).
  A third-party reading says even hierarchical budgets are Enterprise, which conflicts with the vendor's
  own page **(secondary)**.
- **PII: partly.** Guardrails are listed as Enterprise.
- **One sign-in: partly, Enterprise.** Enterprise validates the user's identity-provider token and applies
  that user's budgets.
- **Licence:** Apache-2.0 repository, with Enterprise as a separate product ([GitHub](https://github.com/maximhq/bifrost)).

### Coder

Version 2.40 (1 December 2026). Chat is aimed at developers delegating work to agents
([Coder docs](https://coder.com/docs/ai-coder)).

- **Agents and code: yes**, in Coder workspaces. **MCP: yes** (bring-your-own servers and an MCP server).
- **Coding agents on your own machine: partly.** They run in Coder workspaces, not on the user's laptop.
- **Browser: no.** There is experimental computer use, but inside workspaces.
- **Budgets: partly.** AI spend budgets in 2.40; the AI gateway is not in the Community edition
  ([pricing](https://coder.com/pricing)).
- **PII: unverified.** Nothing found. **Scheduled: unverified.** Headless triggering by API on a premium
  tier, and no scheduler found.
- **One sign-in: partly**, not re-verified this time. **Phone: no.**
- **Licence: AGPL plus an enterprise edition (secondary).** The source for the licence is a review site,
  not Coder's own page.

## Where others are ahead of Cerea and Pystino

This is the list a reader choosing between these projects should read first.

- **Release pace.** Open WebUI shipped nine releases in six weeks, from 0.13.0 on 3 November to 0.14.2 on
  18 December ([releases](https://github.com/open-webui/open-webui/releases)). LiteLLM releases most days
  ([changelog](https://docs.litellm.ai/release_notes)). Cerea has one maintainer
  (see [limits](#cereas-own-limits)). The distance on any feature is measured in weeks.
- **Event, webhook and change-detection triggers.** Open WebUI automations can call a model only when a
  check sees a change, and take webhooks (0.14.0). Langflow added event triggers. Cerea's schedules are
  timetables only: every N hours, daily, weekdays, weekly or a cron expression
  ([scheduled actions](schedules.md)).
- **Approvals delivered where users already work.** n8n sends approval cards to Slack, WhatsApp and Teams;
  Dify routes human approvals by email, Slack, Teams and others; LibreChat has agent channels for Slack
  ([n8n](https://docs.n8n.io/release-notes/), [Dify](https://github.com/langgenius/dify/releases),
  [LibreChat](https://github.com/danny-avila/LibreChat/releases)). Cerea answers approvals in its own
  Needs-you bar and by web push to a phone or desktop, not in a chat tool or by email
  ([notifications](notifications.md)).
- **Realtime voice.** LiteLLM proxies `/v1/realtime` over WebSocket and WebRTC, and Bifrost proxies OpenAI
  and Azure realtime ([LiteLLM realtime](https://docs.litellm.ai/docs/realtime),
  [Bifrost realtime](https://docs.getbifrost.ai/api-reference/realtime/realtime-api-websocket.md)). Pystino
  offers streaming transcription only, and Cerea offers dictation, not a spoken conversation with the model
  ([chat](attachments.md#dictation)).
- **A2A.** Agent-to-agent endpoints are in Dify 1.21.0, LiteLLM and agentgateway. Cerea and Pystino have
  none. (Cerea's helpers and sessions that talk to each other work inside Cerea; see
  [sessions that talk to sessions](agent-delegation.md#sessions-that-talk-to-sessions).)
- **Visual workflow builders.** Dify, n8n, Langflow, Flowise and AnythingLLM have them. Cerea does not.
- **Shared canvases with live cursors.** Open WebUI 0.14.1. Cerea has no live co-editing between users.
- **Gateway features.** In open-source gateways, and not in Pystino as documented: speech-to-speech
  proxying; A2A endpoints; MCP gateway features such as per-tool authorisation rules and filtered tool
  lists (Agent Router); reconciliation of recorded spend against the provider's own invoices; direct LDAP
  group sync (Pystino takes groups from the sign-in claim and by SCIM); and multimodal pricing catalogues.
  Pystino does have a **Reconcile** action, but it rebuilds quota counters from its own ledger, not from
  provider bills ([accounting and quotas](https://paoloviviani.github.io/Pystino/quotas/)).
- **Larger user bases and more integrations.** Open WebUI is the most widely installed open-source chat
  UI. Most projects above have more connectors, languages and community plugins than Cerea.
- **Office AI inside the editor.** ONLYOFFICE 10.0 ships context-aware AI across its editors, as a
  separate install for the open-source editions **(secondary for the packaging)**, and Collabora Online
  26.04 has an optional assistant ([Collabora](https://www.collaboraonline.com/code-26-04-release-notes/)).
  Whether any of them writes tracked changes is unverified.
- **Foundation governance.** Goose, agentgateway and Agent Router sit under the Agentic AI Foundation.
  Cerea and Pystino are single-maintainer projects.

## Where Cerea and Pystino differ, and what is checked

These are the claims Cerea makes for itself. Each was checked against the documentation, and where
noted against the code, for the current release (0.90.x for Cerea, 0.41.x for Pystino).

### In Cerea

- **Chat, with sign-in by OIDC.** [Features](features.md).
- **Agents with tools, plans and helpers.** The assistant can keep a plan and hand work to helpers
  (sub-agents) ([chat](chat-tools.md#helpers)).
- **Connectors, including your own computer.** Remote MCP servers as connectors ([connectors](connectors.md)),
  and servers that run on the user's own paired computer ([local connectors](local-connectors.md)). Cerea
  also shows interactive pages that a connector ships, known as MCP Apps
  ([apps from connectors](connectors.md#apps-from-a-connector)). This is a correction of the survey,
  which listed MCP Apps among things Cerea lacks.
- **Skills.** Saved `SKILL.md` instructions the assistant loads when a task matches ([skills](skills.md)).
- **Knowledge bases and projects.** [Knowledge and projects](knowledge.md).
- **Code execution.** In the browser in a WebAssembly sandbox by default ([Python in the browser](pyodide.md)),
  or in a gVisor sandbox on the server when an operator turns it on ([server sandboxes](sandboxes.md)).
- **Office files.** The assistant creates and edits Word, Excel, PowerPoint and PDF files, saves each
  reply's changes as one new version and leaves the original alone, and makes Word edits as tracked changes
  when asked ([Office files](office.md)). With the optional Euro-Office service the files open for editing
  in the side pane ([Office editor](office-editor.md)). See [Office files](#office-files) below for the
  boundary of the claim.
- **Coding agents on your own computers.** The Agents panel drives coding agents on computers the user pairs,
  with Plan, Ask, Auto and Allow levels and approval cards ([agent computers](agent-machines.md)).
  Claude Code runs through galopin's ACP backend ([agent computers](agent-engines.md#claude-code-with-your-own-subscription)).
- **Approvals from a phone.** An approval appears in the Needs-you bar on every page, a phone included, and
  sends a web push notification ([agent computers](agent-machines.md), [notifications](notifications.md)).
- **Browser use.** The assistant does a task in a real browser on the user's computer and asks before
  anything that commits ([browser use](browser-use.md)). The boundary of this claim is under
  [browser use](#browser-use) below.
- **Scheduled tasks.** Users put a prompt on a timetable, either an answer in a chat or a prompt sent to a
  coding-agent session, with a limit per user (20 by default) and a run history
  ([scheduled actions](schedules.md), [scheduled chats](chat-admin.md#scheduled-chats)).
  Coding sessions can create schedules too.
- **Dictation.** Browser dictation, transcription through the gateway, and live dictation where the
  model supports it ([dictation](attachments.md#dictation)).

### In Pystino

These come from Pystino's own documentation, linked from each item.

- **Per-user spend, quotas and model access.** Each call carries the user's own token, so the ledger,
  quota rules and group access follow the user ([accounting and quotas](https://paoloviviani.github.io/Pystino/quotas/),
  [identity](https://paoloviviani.github.io/Pystino/identity/)).
- **Cost-cap refusal before the call.** For a cost cap, a request is refused when the headroom left is
  smaller than the least the request can cost, such as its prompt or a search's fixed price. The completion
  of a chat request is a reservation based on recent history, not a guarantee, so a cap can be passed by a
  bounded amount ([what a request reserves](https://paoloviviani.github.io/Pystino/quotas/#what-a-request-reserves-and-how-far-a-cap-can-be-passed)).
  The survey found no other open-source gateway that documents this check; that is an inference from
  their documentation, not a tested comparison.
- **Redaction before the model.** Administrators write policies and pipelines; rules can redact, anonymise
  with the real value restored in the answer, or refuse. Nothing is redacted until an administrator
  writes a policy ([redaction](https://paoloviviani.github.io/Pystino/redaction/)).
- **One sign-in.** The chat, the gateway console and the agents sign in through one identity provider
  ([identity](https://paoloviviani.github.io/Pystino/identity/)).
- **Chaining.** Another Pystino can be an upstream, and its cost is passed back
  ([Pystino as an upstream](https://paoloviviani.github.io/Pystino/routers/#pystino-as-an-upstream)).
- **Streaming transcription.** Live speech to text over the OpenAI Realtime transcription contract, for
  models whose provider has a live mode ([gateway](https://paoloviviani.github.io/Pystino/speech/#streaming-transcription-v1realtime)).
- **Licence.** Apache-2.0, with no paid tier, for Cerea (this repository's [LICENSE](https://github.com/paoloviviani/Cerea/blob/main/LICENSE))
  and Pystino.

### Office files

The ■ on "Office files: create, edit, version" claims one thing: in the projects surveyed, none lets a
chat assistant edit an existing Word, Excel or PowerPoint file and keep versions, with Word edits as
tracked changes. Others create Office files. AnythingLLM's agents create Word, Excel and PowerPoint
files ([1.20.0](https://github.com/Mintplex-Labs/anything-llm/releases/tag/v1.20.0)). Onyx Craft produces
documents and decks. Cherry Studio can extract ranges and paragraphs into new files
([2.1.0](https://github.com/CherryHQ/cherry-studio/releases/tag/v2.1.0)).

Limits of Cerea's side of it:

- The full editor needs the optional Euro-Office service, which the deploy kit can run or you can
  connect yourself. Without it the files show as a preview and the assistant edits them, and the download
  always works ([setting it up](office-editor-setup.md), [Office editor](office-editor.md)).
- Versions are saved copies you can go back to. The editor does not make one for every keystroke
  ([Office editor](office-editor.md)).
- Another user cannot open your file in the editor ([Office editor](office-editor.md)).
- Office suites are adding AI inside their editors (see above), which is a different approach, and may
  catch up.

### Browser use

The claim is **approvals for real effects in a browser on the user's computer**, with the user signed
in to the sites:

- With the [browser extension](browser-extension.md) it is the user's own Chrome or Edge, in one tab
  group. With the desktop app it is the app's own panel, where the user signs in once by hand
  ([browser use](browser-use.md#the-desktop-apps-panel)).
- The survey notes that Playwright MCP's extension mode attaches to the user's own signed-in Chrome
  ([Playwright MCP](https://playwright.dev/docs/getting-started-mcp)) and works under any chat that
  has local MCP, such as Open WebUI's Tether or LobeHub's desktop app. That does not ask per
  action; Cerea's cards for submits, purchases, links marked as downloads, uploads and forms sent to
  another site do
  ([browser use](browser-use.md#what-asks)). Other tools also ask before certain actions
  (for example the OpenBrowserAgent Chrome extension, [Chrome Web Store](https://chromewebstore.google.com/detail/openbrowseragent/agklnmanaindpkdlmjnkodiainbkmabn)),
  so "Cerea alone" is not claimed.

### What needs Pystino

Cerea alone runs against any OpenAI-compatible endpoint with one shared key. Without Pystino, per-user
spend, quotas and model access, redaction, web search through the gateway and live dictation do not apply
or depend on what your endpoint offers ([deploying](deploy.md), [features](features.md)).

## Cerea's own limits

Things Cerea does not do, or does only partly, as of 0.90.x.

- **No visual workflow builder.** Agents and schedules are set up by prompt and form, not on a canvas.
- **Office editing needs the optional Euro-Office service** for the full editor; without it files open as
  a preview ([Office editor](office-editor.md)).
- **No realtime voice conversation.** Dictation into the message box only. Live dictation needs a
  transcription model whose provider has a live mode; otherwise recording is transcribed as a file
  ([dictation](attachments.md#dictation)).
- **No event or webhook triggers.** Schedules fire on a timetable, at least 15 minutes apart.
- **Browser use needs the browser extension, the desktop app or a paired computer**
  ([browser use](browser-use.md)). The extension cannot upload or download into the chat.
- **Agents run only on computers the user pairs.** There is no Windows build of galopin; on Windows it
  runs inside WSL ([Coding agents: getting started](agent-machines.md)).
- **The desktop app is a preview, and unsigned on macOS.** It is not notarised and has no automatic
  updates; a new version is a new download, and the first open needs the steps in
  [agent computers](agent-machines.md#on-a-mac). Linux has packages; there is no Windows build.
- **Approvals do not go to Slack, Teams or email.** Only to the web app and by web push.
- **No A2A endpoints and no MCP gateway** are described in Pystino's documentation.
- **One maintainer.** Nearly all commits since September 2026 are by one person, with AI-assisted
  development under human direction ([AI use disclosure](https://github.com/paoloviviani/Cerea/blob/main/AI-DISCLOSURE.md)).
  There is no foundation and no company behind it.
- **A fork of huggingface/chat-ui.** Cerea retains upstream code ([NOTICE](https://github.com/paoloviviani/Cerea/blob/main/NOTICE)).
- **The comparison itself is not a benchmark.** No project was run side by side for this page.

## What could not be verified

- Open WebUI's browser tab: whether it is the user's own signed-in browser.
- LibreChat, LobeHub: whether a phone can drive tools on the user's computer.
- LobeHub: budgets and PII for self-hosted use, whether the cloud sandbox is available self-hosted, and
  whether users' own MCP servers work differently self-hosted.
- Coder: PII, a scheduler, and its licence (a review site, not Coder's page).
- Bifrost: whether MCP gateway and hierarchical budgets are open source (the vendor's pages and a
  third-party reading disagree).
- Whether Open WebUI still has an in-browser Python path in 0.14.
- Whether ONLYOFFICE's AI writes tracked changes. The only claim found is a weak post.
- Everything for projects outside the table that this page mentions, such as Dify, Langflow, Flowise,
  Cherry Studio, AnythingLLM, agentgateway and Agent Router: they are mentioned only where the sources
  were read, and no cells for them are given here.

## Corrections

Please [open an issue](https://github.com/paoloviviani/Cerea/issues) with a link to the source.
