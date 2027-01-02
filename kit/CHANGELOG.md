# Changelog

All notable changes to this deployment kit are documented here. The
convention: newest first, one section per release, dated, with the pins it
shipped. Since the kit moved into the Cerea repository (see Unreleased), a
release is a Cerea tag `vX.Y.Z` and this file lives at `kit/CHANGELOG.md`.

## Unreleased

- **Coding-agent schedules can run on Allow, or on the session's own permission mode.** The editor offers **Plan**, **Ask**, **Auto**, **Allow** and, for an existing session, **The session's own**. After a run on an existing session, its permission mode and agent mode go back to what they were. Schedules you already have run as before. **API:** an agent target takes and answers an optional `step` (`allow` or `session`); a save without it does not keep Allow.
- **Claude Code is offered where a user has installed it.** An up-to-date galopin finds it and runs it on your gateway's models under the same permission rules, or, where models outside Pystino are allowed, on the user's own setup. galopin downloads the adapter that drives it from the npm registry (and Node from nodejs.org where the computer has none), every file checked against a hash. It never installs Claude Code or signs in to it. See [Claude Code](../docs/agent-engines.md#claude-code-with-your-own-subscription). Update galopin.
- **Files the assistant makes are kept for 90 days by default, instead of 30** (Word, Excel and PDF files, charts and other files from a run). This applies as soon as you update, also to files that are already there; files already deleted do not come back. A period set under **Administration → Storage** or in `CHAT_FILE_RETENTION_DAYS` stays as it is. **Check your disk or object storage:** with the default, these files can take up to three times the space over the next two months. A chat still holds at most 200 such files or 250 MB, versions included, so a chat that makes files every day, such as one with a schedule, can reach that sooner. To keep the old period, enter 30 there.
  **Before going back to v0.109.0,** save 90 days under **Administration → Storage**, or set `CHAT_FILE_RETENTION_DAYS=90`. Otherwise it deletes files older than 30 days as soon as it starts. **With several chat replicas,** stop all the old ones before you start the new ones, for the same reason.
- **Refresh models.** An agent's menu on the **Computers** page reads its model list again, without restarting galopin. Opening a session's model menu also does, when the list is over a minute old. Running turns go on. Update galopin.
- **`galopin service restart`** restarts the installed service on Linux and macOS, in place of `systemctl --user restart galopin`.
- **opencode: a turn from the terminal that starts and ends during a longer one in Cerea** now shows in Cerea without restarting galopin.
- **API:** `GET /api/v3/agents/engines/models` takes `refresh=true`, and a computer's `capabilities.modelRefresh` says whether its galopin can do it (revision 11).
- **The assistant is told not to run Python only to print a note.** Some models ran `print("next: ...")` between steps; notes and plans now belong in the reply.

## v0.109.0 — 2027-01-01

Pins: Cerea `0.109.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.53.0` (unchanged), other images unchanged.
**Agents' own providers, such as a Mistral plan, stop until an administrator turns on Administration → Agents → Allow models outside Pystino, also after an upgrade.** If your users rely on them, update galopin on their computers first, then turn it on. While it is on, an agent that galopin finds for the first time on a computer paired with **Force Pystino models** off starts on the user's own settings, and may then edit and run commands without asking. Agents found while it is off stay on Cerea's settings until the user changes them.
**To update from v0.108.0:** back up first, then `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.109.0` (or `git pull`), then `docker compose pull && docker compose up -d`. There is no new required setting and no database step. From an older version, read the notes of the versions in between too: v0.108.0 and v0.98.0 change Pystino's database.
**With several chat replicas,** stop all the old ones before you start the new ones.
**Users with Cerea open** reload the page once after the update.
**Update galopin** on every computer that runs coding agents, right after Cerea (the **Computers** page offers the update; with the desktop app, update the app). Restart running cloud environments. If the sandbox host is a separate machine, update it too. **Download the browser extension again** and replace its files.
**The first Python sandbox after an update** downloads its image (`cerea-sandbox-python`, about 220 MB) because `docker compose pull` does not fetch it. To avoid the wait, run `docker pull ghcr.io/paoloviviani/cerea-sandbox-python:0.109.0` after the update.
**Before going back to v0.108.0, put agents that run on the user's own settings back on Cerea's settings** (**Computers** page, **Use Cerea's settings**). **Allow models outside Pystino** must be on to see this, and turning it off is not enough: v0.108.0 has no page for it, and with the new galopin they would go on running commands without asking. Then put the v0.108.0 files back and run `docker compose pull && docker compose up -d`. There is no database step.

**Read these first. They change what users and administrators see:**
- **Old thresholds and policy texts apply again.** The threshold (50 to 99%, 85% by default) and a user's own policy text are back on the **Approval model** page, and values saved before v0.108.0 count again: users should check theirs. An own text now also decides access outside the project and commands that use secrets.
- **A project's own opencode setup loads** on computers already paired, as soon as galopin is upgraded. Code that came with a project can run when a session starts there. A computer that keeps opencode's own providers goes on ignoring it until it is paired again.
- **Deleting a session in Cerea deletes it on the computer,** also for the terminal. Sessions started in a terminal in a workspace's folder are now listed too.
- **Private keys and credential files show in the file browser,** unless a user hides them with **Hide files**.
- **A session started through the API without `engineId`** runs the computer's default agent, no longer always opencode.
- **The browser opens other sites without a card.** Administrators: check the list of sites it may not use (`CHAT_BROWSER_SITES_DENY`).
- **`galopin enroll` refuses the options that turned something off,** such as `--no-terminal`. Scripts that use them must call `galopin policy set` after enrolling.

**Known faults:** when a turn in the terminal starts and ends while a longer one runs in Cerea, in the same opencode session, Cerea shows the terminal's turn only after galopin restarts (nothing is lost). Changing an agent's setup twice within a second or two can answer that the computer is offline; try again.

- **The approval model's threshold and policy text are back,** on the same page as the model (**Resources → Approval model**). The default is 85% and the default policy. **Check yours after updating: values saved before v0.108.0 apply again,** so a user who had set a lower threshold or written a policy of their own gets it back. A user's own text replaces all of the default policy, and also decides access outside the project and commands that use secrets. The API accepts `threshold` and `instructions` again (revision 9 ignored them).
- **Check this before updating: a computer's own providers stop until you turn a switch on.** **Administration → Agents → Allow models outside Pystino** is new and off. While it is off, every computer uses your gateway's models only, also one paired with **Force Pystino models** off. If your users rely on their own providers or accounts, turn it on; their usage there has no Pystino quotas, privacy rules or costs. The **Computers** page says so on such a computer. Without a gateway nothing changes.
- **Terminal sessions show in Cerea.** An up-to-date galopin uses the user's own session store, so the sessions they started in a terminal in a workspace's folder are listed, and sessions started in Cerea show in the terminal. Deleting a session in Cerea deletes it on the computer for both.
- **An agent can run on the user's own settings** (with the switch on): its own models, account and rules, changed per agent on the **Computers** page. An agent found for the first time while the switch is on starts this way where **Force Pystino models** is off. It may edit and run commands without asking, and Plan is not offered for goose or Mistral Vibe then.
- **Add Cerea's tools** on the **Computers** page gives an agent started in a terminal the user's connectors.
- **goose on Cerea's settings hands work to a subagent with instructions only,** not with a recipe or agent file; on the user's own settings it can.
- **A session that may be open in a terminal** is not written to without asking; a schedule or a chat reports it instead. goose can ask this once right after galopin is upgraded. Mistral Vibe locks an open session, so it opens in one place at a time. On the user's own Vibe settings, a session that ran a shell command or a subagent in Cerea stays locked until galopin or Vibe restarts.
- **A workspace lists its recent sessions**, with **All sessions** for the rest; a working or waiting session is always listed.
- **API:** installed agents say `setup`, `canChangeSetup` and `tools`; `PUT /api/v3/agents/installed/setup` and `/tools` change them; sending, commands and compacting take `force` and can answer `open_elsewhere`; engines say whether they offer `plan`. `me.features.agentOwnModels` says whether models outside Pystino are allowed, and a computer's `policy.ownModelsPaired` whether it was paired to keep its own.
- **galopin: agents know what an artifact is.** Asked to send a file as an artifact, an agent could answer that it has no way to do so. Mistral Vibe told its model only the name of galopin's tools group; a small skill in galopin's own Vibe home, `cerea-tools`, now says what the tools do (show a file, ask you, other sessions, schedules, connectors, documents). For every engine, the tool that shows a file now says that this is how to send an artifact. Update galopin on computers that run coding agents.
- **Approval cards say only what was seen.** A command that mentions a name used for files with secrets, such as `.env`, and a network command or address no longer says it contains the file's content: the card says what it mentions and asks you to check whether it sends anything, and where. The **Internet** tag is now **Network**, as it also marks addresses on your own computer and network.
- **Your approval model gets accurate facts about such commands.** It is no longer told that they send something off the computer, or on agents that a target is not in your messages, and an address partly filled in by the shell is marked as partly unreadable.
- **A computer can run several coding agents.** An up-to-date galopin finds opencode, Mistral Vibe and goose on it and offers them all, through your gateway and under the same permission rules. The **Computers** page lists them under **Agents and profiles**, where a user can make one the default; a new session, a delegate profile, a schedule and the chat can each name one. A computer with an older galopin keeps its one agent. Containers and cloud environments keep opencode only.
- **Schedules and delegate profiles keep their agent.** Each stores the agent it was saved for, the computer's default being preselected, so changing the default moves none. Schedules made before keep the agent that was the default until then. A due run waits about a minute for an agent that is still starting; if its agent is not running, the run fails and says so, and three failures in a row switch the schedule off.
- **An up-to-date galopin uses a user's own goose or Mistral Vibe** when it has no pinned copy. It never updates or changes that install.
- **Pair a computer** starts on **Automatic**: the agents already on the computer, with opencode installed if there are none.
- **New session** also offers the computer's delegate profiles: choosing one sets the agent and the model.
- **API:** engines say their `engine` and which is the `default`, profiles may name an `engine`, schedules may name an `engineId`, and `GET /api/v3/agents/installed` and `PUT /api/v3/agents/installed` list a computer's agents and set the default. A session started without `engineId` now runs the computer's default agent; before, it asked for opencode.
- **Check this before updating galopin: a project's own opencode setup now loads.** When a session starts in a project, opencode loads the project's `opencode.json` and `.opencode` folder (commands, agents, plugins and connectors) and its `AGENTS.md`, so code that came with a project can run as soon as a session starts there. This applies to every computer already paired as soon as galopin is upgraded. The exception is a computer that keeps opencode's own providers: it goes on ignoring a project's setup until it is paired again. With **Force Pystino models** on, a project's settings still cannot send prompts anywhere else. There is no option to turn project setup off.
- **Fewer options when pairing a computer.** **Pair a computer** now offers what to install and configure (opencode, Mistral Vibe, goose, or nothing when opencode is already there) and, under **Advanced**, the billing group, **Force Pystino models**, workspace folders and hidden files.
- **Pairing turns features on.** A new pairing, and pairing again, allow terminals (8 at once), slash commands that run shell, agent tools and background subagents. Pairing again says which of them it turned on. An upgrade alone changes none of them, and `galopin policy set --no-terminal` and the other `--no-` options still turn one off.
- **`galopin enroll` refuses the options that turned something off** (`--no-terminal`, `--no-command-shell`, `--no-agent-tools`, `--no-background-subagents`, `--max-terminals` under 8, `--no-vibe-search`). Change your scripts: enroll first, then run `galopin policy set`. `--allow-project-config`, `--no-default-file-deny` and the other options that only allowed something are ignored with a note. `galopin policy set --no-project-config` is gone.
- **galopin in Docker:** a refused option in `GALOPIN_ENROLL_ARGS` stops the container. Remove it, and turn a feature off with `galopin policy set` on the container's volume, then restart ([docs](../docs/galopin.md)).
- **Secret files are no longer a setting.** The file browser hides only the files you name with **Hide files** (`--file-deny`), so private keys and credential files now show in it. The same holds for files an agent shows you, the change review and files you copy. Shared folders, the files a shown page brings with it, `@file` in slash commands and files an agent sends to be read or transcribed still refuse them.
- Update galopin on every computer that runs coding agents to get these changes. No new server setting.
- **The slide preview follows the organisation's slide defaults**, as exports already did.
- **The browser extension no longer signs users out when the browser takes back its access to an address** (site access set to **On click**). Its side panel now asks to **Allow access**. To get this, download the extension again and replace its files.
- **Signing out of the browser extension is more reliable**, and no longer waits for the sign-in service. The same new download holds the fix.
- **The browser extension's icon is white**, like the desktop app's.
- **The browser no longer asks before opening another site.** Links, addresses and new tabs open without a card in every approval mode and in scheduled chats, whatever the address holds. A form sent to another site, a link marked as a download, uploads, scripts and names like Pay or Delete still ask. A link that really submits a form now asks as one.
- **Administrators: check the list of sites the browser may not use** (`CHAT_BROWSER_SITES_DENY`, empty by default). It is now the only limit on which sites the assistant opens. A page could trick the assistant into carrying something from the chat to another site, and no card would stop that.

## v0.108.0 — 2026-12-31

Pins: Cerea `0.108.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.53.0`, other images unchanged.
**To update from v0.107.0:** back up first, then `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.108.0` (or `git pull`), then `docker compose pull && docker compose up -d`. There is no new required setting. Pystino 0.53.0 runs two migrations (`0102` changes data, `0103` adds one column) when it starts. From an older version, read the notes of the versions in between too: v0.98.0 changes Pystino's database.
**With several chat replicas,** stop all the old ones before you start the new ones.
**Users with Cerea open** reload the page once after the update.
**Update galopin** on every computer that runs coding agents, right after Cerea (the **Computers** page offers the update; with the desktop app, update the app). Restart running cloud environments. If the sandbox host is a separate machine, update it too.
**The first Python sandbox after an update** downloads its image (`cerea-sandbox-python`, about 220 MB) because `docker compose pull` does not fetch it. To avoid the wait, run `docker pull ghcr.io/paoloviviani/cerea-sandbox-python:0.108.0` after the update.
**Going back to v0.107.0 takes a step first**, because Pystino 0.53.0 changed its database. Nothing is lost, except the stored copies of API keys if you turned that option on: the keys keep working. Before you put the v0.107.0 files back:

```bash
cd ~/cerea/kit
docker compose stop gateway
docker compose run --rm migrate alembic -c apps/gateway/alembic.ini downgrade 0101
```

Then put the v0.107.0 files back and run `docker compose pull && docker compose up -d`. Without that step Pystino 0.52.0 does not start on the new database. If a user was shown an API key again, their **Activity** on the **Users** page (and `GET /api/admin/identity-events`) does not load on Pystino 0.52.0.

**Read these first. They change what users and administrators see:**
- **Auto has one policy,** and the choices stored per kind of action no longer count. Without an approval model, commands and secrets come to the user, harmless listings too. File tools can still open credential files with no card, as with the old defaults.
- **Edits to CI files run on Auto,** and writes into any `.git` folder ask. Agents reach the user's other computers with no card on Auto.
- **Everyone gets the administrator's document reader.** Users who had chosen another one, a local reader included, now use it: administrators should check where it runs.
- **Hidden values are stored with the answers for every user** (up to 500 per answer), and four settings are gone (how replies appear, paste text directly, showing hidden values, background access for schedules).
- **Web search follows each billing group's own choice:** check the table on the console's **Web search** page after the update (see below).
- **Computers need the new galopin.** **API revision 9:** `DELETE /api/v3/schedules/access` is gone.

- **The administrator sets the document reader.** Users can no longer pick among the administrator's readers. Users and knowledge bases that had chosen another reader, a local one included, now use the default, so check where the default reader runs and that it handles scans. No database step, and files already read stay as they are.
- **The default reader moved** from Administration → Knowledge to **Administration → Default reader**, under Models. Its value and `CHAT_OCR_MODEL` are unchanged, and it is there with knowledge off too.
- **An administrator's own models are never a default.** A `my/` model can no longer be chosen as the default reader or the default search model, since it works only for its owner. A default reader already set to one is ignored.
- **Read again.** In a knowledge base, a file that is ready can be read again with the default reader.
- **API:** `GET /api/v3/document-readers` no longer lists the administrator's readers. Settings and knowledge bases answer no `documentReaderId` for a stored administrator's reader, and a request naming one is accepted as the default.
- **galopin has two fixes.** Update galopin on computers that run coding agents.
- **Fewer settings under Settings → Chats.** **How replies appear**, **Paste text directly** and **Show hidden values in the turn details** are gone. Replies always appear smoothly, and a long paste is always attached as a file, also for users who had chosen otherwise. **Vibration** is now under **Settings → Appearance**.
- **Hidden values are now kept with each answer, for every user.** Where redaction hides values from the model, the turn details list them, and they are stored with the chat (up to 500 per answer, long ones shortened). Values from assistant instructions that you hide from users are left out. Values are still left out of Markdown and data exports. Administrators should know that this data is now stored for all users, not only those who had turned it on.
- **Users can no longer stop background access for schedules.** **Background access for schedules** is gone from Settings, and scheduled chats run without any switch. Users who had stopped it have the access back. Their schedules that were switched off then stay off until they turn them on. No action needed, and no database step.
- **The reviewer is now the approval model.** The model that judges agents' and tools' actions on **Auto** has this name everywhere, and its log is the **Approval model log**. **Never auto review requests** is now **Never use the approval model**. Only the names changed.
- **Auto has one policy, and no choices per kind of action.** Editing files, web search and pages, agents and other tools run. With an approval model, it decides commands, access outside the project and secrets; without one, commands come to the user, and access outside the project follows the secret rules: a file tool may read or edit any file, password and key files included, and the user is asked when a secret would leave the computer. A repeated action comes to the user either way. Choices users had made per kind of action are gone and stored ones no longer count; no database step.
- **What changes for users with an approval model.** Secrets used to come to the user and access outside the project followed the secret rules. Both now go to the approval model, which is then the only check on a secret leaving the computer.
- **What changes for users without one.** Commands come to them, harmless listings (`ls`) included, also for users who had set commands to run. If the approval model does not answer, commands and secrets come to the user; access outside the project by a file tool, with nothing secret in it, still runs by the secret rules. That needs an up-to-date galopin; with an older one it comes to the user.
- **The approval model has no settings of its own any more.** The acting threshold is fixed at 85% and a policy text a user had written is no longer used. The on/off switch is gone: choosing a model turns it on, **None** turns it off, and whoever had it off stays off. **Resources → For your agents → Approval model** holds the choice and says what Auto does.
- **Changes to CI files run on Auto** with the editing tools, like any other edit. Changes to `.git`, to the agent's own configuration and repeated actions still come to the user, and on **Ask** an edit of a CI file still asks. Administrators should know that whoever can change a CI file can run code in the pipeline, and that this now needs no approval on Auto. It needs an up-to-date galopin: an older one still asks.
- **Agents reaching the user's other computers** go ahead on Auto, with no approval, and the approval model no longer reads those messages. **Other computers** is now **Agent coordination permissions**; its switch is unchanged. On **Ask** each use still asks.
- **Fewer cards for some.** Users who had web, other tools, agents, edits or access outside the project set to **You** no longer get those cards. A threshold set stricter than 85% no longer counts. Without an approval model, credential files opened by the file tools follow the secret rules, as they did by default before.
- **More protected.** A write with the editing tools into the `.git` folder of any repository now asks on **Ask** and **Auto**, also in a safe directory such as `/tmp`, from a worktree into the main repository, or beside a path outside the project. Sessions on Auto in archived workspaces get the current rules too, and a session whose rules are out of date is brought up to date before a message is sent to it; if the rules cannot be updated, the message is not sent.
- **Update galopin** for the rules above: an older galopin does not apply all of them.
- **API revision 9.** `showRedactionValues` left the settings, and `DELETE /api/v3/schedules/access` is removed (so is `DELETE /api/v2/user/schedule-grant`). Older clients that still send the removed settings are ignored. Saving `threshold`, `instructions` or `perClass` on `/api/v3/agents/auto-approval` no longer has an effect, `enabled: false` clears the model, and choosing a model turns the approval model on.
- **Check this before and after updating: web search now follows each billing group's own choice.** Chats search with the backend of the user's billing group, set on the console's **Web search** page. A backend chosen in Cerea under **Administration** > **Web**, or in `WEB_SEARCH_MODEL`, is no longer used.
  - **Before updating** (the console is still the old one): open **Web search** and, under **Which backend each group searches through**, set a backend for every group that should search.
  - **After updating:** check the table **Who searches with what**. A group with exactly one granted backend and none chosen gets it by itself. A group with several and none chosen is **Off**.
  - A group that is **Off** has no web search in chats, including users with only a personal grant to a backend.
  - Remove `WEB_SEARCH_MODEL` from `.env` if it is set.
  - This needs Pystino 0.53.0, which this release pins.
- **Connectors are two pages in Resources.** **Remote connectors** and **Local connectors** (the computers and their connectors) each have their own page. Old links still work. A user without local connectors no longer sees that part, or a message about it.
- **Sign-ins to connectors come back to their page**, with the result shown, also when a sign-in to a remote connector fails.
- **New session has the terminal icon**, so it is not taken for a new chat.
- **The "Learn more" text under Resources → Models is gone.**
- **New, optional and off: users can see their own API keys again.** Set `GATEWAY_SHOW_API_KEYS='true'` in `.env` and run `docker compose up -d`. It only covers keys created afterwards, and it stores them encrypted. Read [Showing API keys again](https://paoloviviani.github.io/Pystino/deployment/#showing-api-keys-again) before you turn it on. Needs the Pystino version this release pins.

## v0.107.0 — 2026-12-30

Pins: Cerea `0.107.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.52.0`, other images unchanged.
**To update from v0.106.0:** back up first, then `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.107.0` (or `git pull`), then `docker compose pull && docker compose up -d`. There is no new required setting and no database step. From an older version, read the notes of the versions in between too: v0.98.0 changes Pystino's database.
**With several chat replicas,** stop all the old ones before you start the new ones.
**Users with Cerea open** reload the page once after the update.
**Update galopin** on every computer that runs coding agents, right after Cerea (the **Computers** page offers the update; with the desktop app, update the app). Restart running cloud environments. If the sandbox host is a separate machine, update it too.
**The first Python sandbox after an update** downloads its image (`cerea-sandbox-python`, about 220 MB) because `docker compose pull` does not fetch it. To avoid the wait, run `docker pull ghcr.io/paoloviviani/cerea-sandbox-python:0.107.0` after the update.
**Going back to v0.106.0** needs no database step: put the v0.106.0 files back and run `docker compose pull && docker compose up -d`.

- **Users can change their own password in the console (Pystino 0.52.0).** With the bundled sign-in, **Change password…** in the account menu asks for the current password and needs no mail server. It can also sign out the user's other browsers.
- **Fixed: "sign out everywhere else" did not last in the chat.** A browser whose chat sign-in had been ended this way, or by an account being disabled and enabled again, could be signed back in without a password by the sign-in provider. It is now asked for the password again. If the provider does not ask, the sign-in is refused until the user signs out of the provider.
- **Users can set quotas on their own providers and models (Pystino 0.52.0).** With the `byok` capability, **Add a quota** on **Overview** in the console also lists the user's own providers.
- **Costs a provider reports are charged in any currency, and OpenRouter requests are recorded (Pystino 0.52.0).** For a provider billed at its reported cost, the reported cost is converted and charged instead of the model's own price, and a cost quota counts the amount charged. OpenRouter requests were closed as abandoned, with a cost estimated from the prompt alone, because PostgreSQL refused the row. On such providers a cost quota may be reached sooner than before. This changes the costs recorded for new requests only.
- **Fixed: uneven padding in the dark theme.** Surfaces in the chat, the coding-agent panels, the settings, the navigation and overlays had inconsistent padding in the dark theme, and the hover highlight of a menu item could reach past the rounded corners of its menu. Thanks to Marco Santi.
- **Fixed: pairing a computer again with opencode kept its old engine.** The command from **Pair a computer** left the engine out when it was opencode, so a computer paired before with Mistral Vibe or goose went on starting that one. The command now always names the engine. The computer's other settings are still kept, and the dialog now says so; `galopin reset` returns its permissions and features to the defaults.
- **galopin: pairing again checks the options you choose together with those the computer already has.** Options that cannot be combined are now refused in that case too, before the sign-in, with the command that resolves it. A computer that already has both keeps opencode's own providers and ignores a project's own opencode setup, and galopin says so when it starts. Update galopin on your computers to get this.
- **Shorter text under Fetching a URL.** The **Web** admin page now says in one line what each part does, and mentions a leftover `FETCH_BACKEND` only when it is set in the environment, where you can remove it. No action needed on update.
- **Fixed: a schedule could run a coding agent on another model without saying so.** With Vibe and goose, when a run started a new session and the engine did not take the schedule's model, the run went on with the engine's own. Now the prompt is not sent, and the run is marked failed with the model and the reason; as with any failure, three in a row switch the schedule off. No galopin update needed.
- **Fixed: a schedule that reuses a Vibe session failed after galopin restarted.** When the schedule names a model, or was saved on Ask or Auto, each run failed until somebody opened the session, and three in a row switched the schedule off. galopin now opens the session first. Update galopin on computers with Vibe (with the Cerea app, update the app), and switch such a schedule on again if it is off.
- **Schedules of a coding agent have one choice: Plan, Ask or Auto.** The editor no longer offers `build` and `plan` as an agent mode beside it; only opencode agents of your own are still listed there. **Check your schedules after the update:** one saved with the agent mode `plan` (the default until now) runs on Plan, whatever permission mode was saved with it, so it no longer runs commands. Open it and choose Auto if it should. No new setting, no galopin update needed.

## v0.106.0 — 2026-12-29

Pins: Cerea `0.106.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.51.2`, other images unchanged.
**To update from v0.105.0:** back up first, then `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.106.0` (or `git pull`), then `docker compose pull && docker compose up -d`. There is no new required setting. From an older version, read the notes of the versions in between too: v0.98.0 changes Pystino's database.
**With several chat replicas,** stop all the old ones before you start the new ones.
**Users with Cerea open** reload the page once after the update.
**Update galopin** on every computer that runs coding agents, right after Cerea (the **Computers** page offers the update; with the desktop app, update the app): harmless commands on Auto and the Vibe changes need it. Restart running cloud environments. If the sandbox host is a separate machine, update it too.
**Going back to v0.105.0** needs no database step: put the v0.105.0 files back and run `docker compose pull && docker compose up -d`.

- **A workspace on the Computers page has its menu.** The ⋯ menu of the sidebar (New session, Rename, New worktree… for git repositories, Archive) is now on the Computers page too, where a workspace had only **+**. It shows when the computer answers, like **+**.
- **Fewer reviews of harmless commands on Auto.** With commands on **Reviewer**, listing names outside the project (`ls ~/notes/AGENTS.md`) and everyday commands such as `echo "exit: $?"`, `pwd`, `which`, `test -f`, `stat`, `sort` and `git branch` now run at once, without a card or the reviewer, also with a wildcard in a file name (`ls *.md`). A `.env` file, a credential store or the contents of a file outside the project still are not. With outside access on **You**, listings outside the project are judged as before. No new setting. Update galopin (with the desktop app, update the app).
- **A chat hears that its agent session ended in about 2 seconds, instead of 20 to 30.** The same goes for background tasks. While others of the chat's sessions or tasks still work, those that end within 20 seconds of each other are still told together. When the chat is replying, it is told as soon as that reply ends, after any message you have waiting; after a **Stop** it can take up to 15 seconds. No new setting and no action needed on update.
- **Agent sessions of a removed computer leave the chat's side panel.** They used to stay there marked "Computer removed", with nothing to remove them by. They now go by themselves, those of computers you removed earlier too; the cards in the chat's text stay. For apps on the API (revision 8): `GET /api/v3/computers?include=agents` lists the ids of the removed computers as `removedIds`. No action needed on update; the Mac app needs its next version.
- **Fixed: a question card that could not be closed.** When a reply ended with its question still open (stopped, failed, or cut off by a restart), the card stayed above the message box, also after a reload, and **Send** and **Skip** did nothing. It now closes with its reply, also in chats that already have one. An answer sent too late goes to the message box, to send as a message. Approval cards and questions of coding agents close the same way.
- **Fixed: a reply that went on without waiting for your answer.** When the assistant asked a question and for an approval at the same time, answering one made the reply go on without the other, which then could not be answered. It now waits for both, also when they are answered at the same moment, which could lose one of the answers.
- **Fixed: questions and approvals outlived their chat.** Deleting a chat now deletes what its replies asked and your answers. The daily clean-up removes those left behind by chats deleted earlier, with the state records of replies that were still running when their chat was deleted. No action needed on update.
- **Vibe lists the models your own Mistral plan has.** On a computer that keeps Vibe's own providers, galopin now asks Mistral which models your plan offers in Vibe, instead of always listing the same four. The list is read when galopin starts, every 30 minutes, and by `galopin models refresh` and `galopin launch vibe`. If you use a model that is no longer listed, choose another one. Update galopin (with the desktop app, update the app).
- **Vibe uses the other providers in your own Vibe config.** On a computer that keeps Vibe's own providers, the providers and models in your `~/.vibe/config.toml` now work in agent sessions and in `galopin launch vibe`, as opencode's already did. A provider's key must be in `~/.vibe/.env`, in the system keyring or printed by its `credential_command`. See [Other providers in your own Vibe config](../docs/agent-engines.md#other-providers-in-your-own-vibe-config). Update galopin.
- **Your own models in Vibe:** you can choose their thinking effort, an open session can switch to a model that was listed after it started, and `galopin launch vibe --model` accepts them. Update galopin.
- **A session a chat starts uses the computer's default profile.** The default under **Profiles** in a computer's **⋯** menu applied only when an agent handed work to another session. Now a chat that starts a session on that computer uses it too, with every engine and with your own providers' models, unless you ask for another model. Without a default profile, **Resources → New coding sessions → Model** decides, as before. If the computer does not offer the profile's model, nothing is started and the chat asks which to use. If Vibe or goose does not take the chosen model, the prompt is not sent and the chat says so; before, the session could run on another model. No galopin update needed.

## v0.105.0 — 2026-12-29

Pins: Cerea `0.105.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.51.2`, other images unchanged.
**To update from v0.104.0:** back up first, then `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.105.0` (or `git pull`), then `docker compose pull && docker compose up -d`. There is no new required setting. From an older version, read the notes of the versions in between too: v0.98.0 changes Pystino's database.
**With several chat replicas,** stop all the old ones before you start the new ones.
**Users with Cerea open** reload the page once after the update.
**Update galopin** on every computer that runs coding agents, right after Cerea: the **Computers** page offers the update, and with the Cerea app, update the app. Most of what follows needs it. Restart running cloud environments. If the sandbox host is a separate machine, update it too.
**Going back to v0.104.0** needs no database step: put the v0.104.0 files back and run `docker compose up -d`. Reload pages that are still open.

- **Fixed: no card for some files a coding agent showed you.** Since v0.95.0, a text or source file, slides, a Mermaid diagram or a React component that an agent showed stayed a plain tool row in the web page, with every engine. They get their card again, also in sessions you already have, once you reload the page.
- **An agent session has an Artifacts button, and Vibe's and goose's files get their card.** The button, beside **Files** and **Terminal**, lists the files the session showed, to open or download. With Mistral Vibe and goose, a shown file had no card at all; Vibe also no longer asks before showing one. Update galopin for the cards (with the desktop app, update the app).
- **A computer paired with the command from Pair a computer needs no Confirm.** The command carries a one-time code from your own sign-in: galopin has to start within 10 minutes of copying the command, and it works once, only for your account, so do not share it. It also stops working when you sign out, or remove or reject a computer. A computer enrolled another way, or after the code stopped working, still waits for **Confirm**. Update galopin for this (the command installs the current one). Apps that ship galopin can ask `POST /api/v3/computers/pairing-code` and pass the code in `GALOPIN_PAIR_CODE`.
- **A model's Max input tokens counts as its context limit.** When only **Max input tokens** was set on the model's page in Pystino, coding agents assumed 131,072 tokens, so Vibe summarised at 71,072 whatever the model could take, and chats had no known limit. Now the lower of **Context window** and **Max input tokens** applies, or the one that is set. A chat on such a model is now also summarised when it gets close to that limit. Restart galopin after the update, and after you change either field.
- **`galopin launch vibe` offers your own Mistral models.** On a computer paired with Vibe that keeps Vibe's own providers, Vibe started in a terminal now lists the models of your Mistral account next to the gateway's, each marked **(your Mistral account)**, and its web search is on unless you turned that off. They use the same Mistral sign-in as agent sessions and are billed to that account. Vibe still starts on the gateway's model. Update galopin (with the desktop app, update the app).
- **Your own Mistral plan works on a server.** On a Linux computer without a system keyring, Vibe's agent sessions and `galopin launch vibe` now use the Mistral sign-in that Vibe keeps in `~/.vibe`, in files only your user can open, and keep it across restarts. Sign in once with `galopin launch vibe -- --setup`, then restart galopin. Commands the agent runs as your user can read those files: see [Mistral sign-in on a server](../docs/agent-engines.md#mistral-sign-in-on-a-server).
- **Fixed: Mistral models offered without a sign-in.** On a computer that keeps Vibe's own providers, the models marked **(your Mistral account)** are listed only when Vibe has a Mistral sign-in there. Otherwise galopin's log, `galopin enroll` and `galopin launch vibe` say why and how to sign in. Update galopin.
- **More scheduled chats run at the same time.** Up to 100 scheduled chats, and chats picking up after a coding agent or a background task, now run at once in each chat server, instead of 4: past 4, a scheduled run was skipped. Many starting together share the model with everyone else, so spread large ones over the day if answers get slow: a run that waits too long for the model fails, and three failures in a row switch a schedule off. No new setting.
- **galopin no longer replaces the `claude`, `goose`, `opencode` and `vibe` commands.** `galopin setup TOOL --default` and the desktop app's switch **Use it through this computer's pairing by default** are gone; start a tool with `galopin launch TOOL`, the `TOOL-galopin` command or the app's **Launch**. If you used it, take the `galopin-shims` line out of your shell profile: until then it keeps working. To delete the files too, run `galopin setup TOOL --remove`, or press **Remove** next to the tool in the desktop app if you had switched it on there. `galopin setup goose --desktop --default` is unchanged.
- **You can always browse and edit the agent folders of your own computers from Cerea.** The options `--no-files` and `--no-file-write` are gone, as are the two boxes for them in the pairing dialog and the desktop app; the options are still accepted, so old commands run, and do nothing. **A computer where either was off opens its agent folders to you once its galopin is updated.** Computers paired before saving was on by default are opened too. That includes git commits from the Files panel, which run the repository's own hooks, also on a computer with terminals off. galopin's own files cannot be changed from Cerea. To keep a computer's folders out of Cerea, pair it with `--connectors-only`. Hidden files, terminals, shared folders and what agents may do are unchanged. A computer with an older galopin keeps its setting until it is updated. If you go back to an older galopin after the computer's settings were saved again, saving reads as off there: turn it on with `galopin policy set --allow-file-write`. Update galopin: you can start the update with Cerea's **Upgrade** button (with the desktop app, update the app).
- **Approval cards of Vibe and goose show the command and what it does.** A Vibe or goose command gets the same sentence and tags as an opencode one, with the folder it runs in and every file, variable or other field it carries; a deletion says so. Calls that run no command (page fetches, web searches, MCP tools, file edits) show their arguments too, and a page fetch is titled with its address. Needs the new galopin; asks from an older one look as before.
- **Models that see pictures are told to look at pictures that tools return.** A picture returned by a connector, such as one read from a shared folder, was stored in the chat but nothing told the model to look at it. Pictures read from a folder now keep the name of their file, so two read in one turn are two files. No galopin update needed.
- **The update notice on a computer with the Cerea app says that galopin is part of the app** and to update the app there. No action needed on update.

## v0.104.0 — 2026-12-28

Pins: Cerea `0.104.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.51.2`, other images unchanged.
**To update from v0.103.0:** back up first, then `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.104.0` (or `git pull`), then `docker compose pull && docker compose up -d`. There is no new setting, and no stored data is rewritten. From an older version, read the notes of the versions in between too: v0.98.0 changes Pystino's database.
**With several chat replicas,** stop all the old ones before you start the new ones.
**Users with Cerea open** reload the page once after the update.
**Update galopin** on every computer that shares folders, right after Cerea: the **Computers** page offers the update, and with the desktop app, update the app. Restart running cloud environments. If the sandbox host is a separate machine, update it too.
**Going back to v0.103.0** needs no database step: put the v0.103.0 files back and run `docker compose up -d`. Reload pages that are still open. Replaced files that galopin kept stay on the computer until their 30 days are up; the chat no longer offers **Undo** for them.

- **The chat can save any file into a folder you share.** In a folder with **Allow changes**, the assistant could only write text files of up to 1 MB. Now it can save the chat's files as they are, up to 30 MB: a Word document read from the folder, changed in the chat and saved back, a new spreadsheet, a picture. A file that was changed on your computer after the chat read or saved it is not replaced: the assistant is told to read it again. When the assistant replaces a file, the chat shows **Undo** under the change: your computer keeps the replaced file for 30 days (up to 1 GB in all, not for files over 50 MB), and puts it back if the file has not changed again since. Until the computer is updated it still saves only text of up to 1 MB, and the assistant says so. Update galopin (with the desktop app, update the app).
- **Undo has limits.** New files, moves and renames have no Undo, and there is no list of versions. galopin keeps its own files apart from the folders you share. A computer with an older galopin offers no Undo.
- **In a shared project, the assistant searches only your own past chats.** With **Search this project's past chats** on, each member's assistant now finds that member's chats only, also among chats already indexed. To share something from a chat, add it as a project note or file. The project's settings say so. No action needed on update.
- **Pystino 0.51.2** shows, after an API key is created, the addresses to give other coding agents, with a copy button. See [its notes](https://github.com/paoloviviani/Pystino/blob/main/CHANGELOG.md). No action needed on update.
- **Tools is a list with one page per screen,** like Settings, Resources and Administration: a list on the left of a wide window, one screen at a time on a phone, **Back to chat** on every screen. A schedule's page and its editor are one level below Schedules, and typed text in a schedule asks before it is lost. Old addresses keep working. No action needed on update.
- **Computers no longer says "Updated to X."** under each computer. The update button and its notices stay.

## v0.103.0 — 2026-12-27

Pins: Cerea `0.103.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.51.1`, other images unchanged.
**To update from v0.102.0:** back up first, then `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.103.0` (or `git pull`), then `docker compose pull && docker compose up -d`. There is no new setting, and no stored data is rewritten. From an older version, read the notes of the versions in between too: v0.98.0 changes Pystino's database.
**With several chat replicas,** stop all the old ones before you start the new ones.
**Users with Cerea open** reload the page once after the update.
**Before you update, tell users who run coding agents on more than one computer** that a call from one computer to another no longer always asks them: on **Allow** and, unless they change it, on **Auto**, it goes ahead without a card. See the first point below.
**Update galopin** on every computer that runs coding agents, right after Cerea: the **Computers** page offers the update. Restart running cloud environments. If the sandbox host is a separate machine, update it too.
**Pystino 0.51.1** fixes the sign-in of users created right after one another where the kit's own sign-in (Authelia) is used, and prices of image models without token rates. If such a user cannot sign in, run `docker compose restart authelia` once after the update. See [its notes](https://github.com/paoloviviani/Pystino/blob/main/CHANGELOG.md).
**Going back to v0.102.0** needs no database step: put the v0.102.0 files back and run `docker compose up -d`. Calls between computers then show a card each time again, also with the new galopin, and a message from another computer shows its technical first lines. Reload pages that are still open.

- **Agents that call your other computers follow the permissions you set.** Reading, messaging or starting a session on another computer showed a card every time. Now the step of the session that makes the call decides: **Plan** refuses, **Ask** shows a card, **Allow** goes ahead without one, and **Auto** follows your row for agents (coordination) under **Resources → What Auto may do**: it runs, goes to your reviewer, or comes to you. That row starts on **Runs**, so on Auto these calls go ahead without a card unless you change it. A message can reach a session that is on **Allow**, which may then act on it without asking you. A session started this way still begins on **Ask**. You still get a card until both computers run the new galopin, and when Cerea has no record that you chose the session's step: it was set on the computer itself, more than 90 days ago, or by a schedule saved before this version (save the schedule again; one whose prompt an agent or the assistant wrote always asks). To keep a card for each call, use **Ask**, or **Auto** with that row on **You**. To stop such calls, turn off **Let my agents talk to my other computers** under **Resources → Other computers**, or set `CODE_RELAYED_COORDINATION_ENABLED=false` for everybody. Update galopin.
- **Settings, Resources and Administration are easier to find your way in.** Each opens on a list that shows the current values, with one topic per screen; on a wide window the list stays on the left. **Back to chat** is on every screen. Switches and choices are saved as you make them, and **Saved** appears; only text you type waits for **Save**, and leaving with unsaved text asks first. **Settings → Application settings** is now split into **Appearance**, **Language and location**, **Chats**, **Connected apps** and **About this server**. Old links and bookmarks lead to the new screens. No action needed on update.
- **Administrators:** changes made with a switch or a choice now apply to everybody at once. Letting chat tools run without asking, and ending **Never expire** for produced files, ask you to confirm first. When two administrators work at the same time, one no longer overwrites what the other changed elsewhere on the screen. No action needed on update.
- **You can write while helpers work.** Your message sends the working helpers to the background, with what they have done so far, and the assistant answers you at once. Their results come to the chat when they finish. Before, the message waited until all of them were done, unless you pressed **Continue in background** on each; that button is gone. The message still waits when the helpers cannot move, because of the limit on running background tasks or because background access is off (their cards say why), and while a helper waits for your approval. No action needed on update.
- **Models, knowledge bases, connectors, skills, projects and schedules are plain lists.** Each item has its name, one short line, and a colour only for a problem. Click one to open it: its details and actions, such as **Set as default**, **Check**, **Run now** and **Delete**, are there now. Switches of connectors and schedules also work from the list. Deleting a custom model asks first. No action needed on update.
- **The list of connectors no longer empties when one refresh fails.** A skill whose text cannot be loaded can still be turned off or deleted. No action needed on update.

## v0.102.0 — 2026-12-27

Pins: Cerea `0.102.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.51.0`, other images unchanged.
**To update from v0.101.0:** back up first, then `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.102.0` (or `git pull`), then `docker compose pull && docker compose up -d`. There is no new required setting. At the first start, Cerea notes for each coding session which chat started it; chats and sessions are not changed. From an older version, read the notes of the versions in between too: v0.98.0 changes Pystino's database.
**With several chat replicas,** stop all the old ones before you start the new ones.
**Users with Cerea open** reload the page once after the update.
**Update galopin** on every computer that runs coding agents, right after Cerea: the **Computers** page offers the update. It also brings Mistral Vibe 3.2.9 where galopin installed Vibe. Restart running cloud environments. If the sandbox host is a separate machine, update it too.
**Pystino 0.51.0** screens more parts of a request, such as numbers in tool calls, documents and the text of tool results. A rule that blocks can refuse a conversation that passed before, and a Claude conversation with thinking that is open during the update can need a new chat. It also fixes tool calls of Mistral models that arrived broken when a privacy rule hid a value and restored it. If a decision model of yours runs on an OpenAI-compatible provider, it must now answer with only yes or no: run the console's test of it after the update, and replace one that fails, or the reviewer of coding agents asks the user each time. Granite Guardian works as before. See [its notes](https://github.com/paoloviviani/Pystino/blob/main/CHANGELOG.md).
**Going back to v0.101.0** needs no database step: put the v0.101.0 files back and run `docker compose up -d`. Redaction reads fewer parts of a request again, and deleting a chat leaves its sessions. Links between chats and sessions whose last message is more than 30 days old are forgotten at once, the others 30 days after it, and **Keep as its own session** has no effect. Updating a second time does not bring those links back: such a session, and one that a chat started in between, has a row of its own and is not deleted with the chat until the chat messages it again.
**Sessions still waiting to be deleted,** because their computer was off, show again in v0.101.0. When you update a second time they are deleted, also if they were used in between: tell your users before. Reload pages that are still open.

- **A chat owns the coding sessions it started.** Deleting a chat, several chats, a project with its chats or all chats now also deletes those sessions for good, with the ones they started on the same computer, unless the user ticks **Keep these sessions**. The dialog lists them, and says when another chat uses one too. On a computer that is offline they go when it is back; files on the computer stay. Archiving a chat hides its sessions in Cerea until it is unarchived, except one that works or needs the user. **Keep as its own session** separates one from its chat. Sessions the chat only messaged are not touched.
- **This also covers sessions started before the update,** also long ago. Sessions of chats that are already archived leave the lists after the update: unarchive the chat to see them.
- **Only the chat that started a session shows its state.** A chat that had once sent a message to a session was marked **Working** or **Needs you** whenever that session was. Now only the chat that started it is, and a session that a chat only messaged has its own row in the sidebar. No action needed on update.
- **A chat replies once per message to a session it did not start.** It replied again every time that session finished, also when the user was working there. A session the chat started still brings it back at every end, until another chat messages that session. Chats that messaged a session before the update can reply once more. No action needed on update.
- **Finished coding sessions fold under Completed.** In **In this chat**, a session with nothing left to do moves there, as helpers already did, and comes back when it works again. One that works, failed or needs the user stays in view. Code in the steps of a plan is shown as code. No action needed on update.
- **A coding session gets the answer of a session it messaged.** The answer comes back by itself, once per message; before, that happened only for a session it had started. It works between sessions on the same computer, and the approval card says so. Update galopin.
- **The reviewer of coding agents knows what the user allowed before.** On **Auto**, when the user already allowed the same command in a session, or the same but for version numbers, the reviewer is told, so a routine command shows fewer cards. For a command that deletes, stops, pushes or reaches another machine, only exactly the same one counts. For every command a user allows on a card, in any mode, Cerea keeps a fingerprint and the version numbers in it, never the command, for 90 days or until the session is deleted; nothing is kept for a command that names a file with secrets.
- **The reviewer reads more of a long session.** It gets up to 32,000 characters of the user's messages, before 8,000, and asks about older ones separately, up to ten checks for one action (when they need more, none of the older ones is checked, so a limit written long ago can be missed): one reviewed action can then cost up to about ten more small requests, which count against the user's quota. A decision model that refuses a long request no longer means a card each time. No action needed on update.
- **Coding sessions offer the levels of reasoning the model has.** Mistral Vibe and opencode offered low, medium and high for every model; now they offer what the gateway declares, for example low, high and max for Mistral 5 Nano. A model without a declared list keeps the three, and a session with a level its model does not have goes back to the model's default. With no level chosen, Vibe itself asks a model named `mistral-5-nano` for low: choose high or max for more. Update galopin.
- **Coding sessions in Mistral Vibe run Vibe 3.2.9** (was 3.1.3). Vibe can now read a web page itself: it asks you for each site, and the page is read from the computer. A level of reasoning you choose stays with its session. If a model call breaks off for a moment, Vibe tries again instead of failing the turn. For users who added their own Mistral plan: Vibe now also looks for the account sign-in that current versions of Vibe save, not only an API key, and a sign-in made after a key is used; [the steps](https://paoloviviani.github.io/Cerea/agent-engines/) are documented, for galopin from the command line only. Mistral no longer includes Medium 3.5 in its Free and Pro plans, so choose Large 4 on those. A command Vibe leaves running in the background still does not keep the session **Working**. Update galopin.
- **Plan works the same in every engine.** In Mistral Vibe and goose too, a session on Plan is read-only however it was started, and stays so after galopin restarts. Their sessions show one permission selector, with **Plan**, **Ask**, **Auto** and **Allow**. A turn that failed keeps its error on screen. Update galopin.
- **"Always allow" on a command remembers that exact command line,** in the session's folder, and now works in Vibe and goose, where the next one asked again. Approvals already saved keep working. Update galopin.
- **More of Mistral Vibe works as in opencode.** Undo and Retry list the files they will restore before the user confirms. The user's own skills are available, and a reopened session keeps its tools. On the user's own Mistral account, Mistral 5 Flash and Nano are offered too. `galopin engine install vibe` says plainly that Intel Macs are not supported. Update galopin.
- **"Allow free models" is gone; keeping an engine's own providers is enough.** When pairing a computer, **Keep opencode's own providers** (`--allow-opencode-provider`) now also covers opencode's free models, and offers the models of the user's own providers without a second option. Computers already paired with it list those models after the update, and Vibe can search the web where the user is signed in to Mistral; to turn that off: `galopin policy set --no-vibe-search`. Computers paired with only `--allow-free-models` keep opencode's free models until they are paired again; the option is still accepted in old commands, but does nothing. Update galopin.
- **A project's own opencode agent is found right after its folder is opened.** On a busy computer it could be reported as missing. Update galopin.
- **Updating galopin leaves a current opencode alone.** It installed opencode again at each update, and replaced one newer than the version Cerea pins. On a computer with Vibe, it now also removes old backups completely, without "Permission denied" messages. No action needed on update.
- **The Computers page offers the update of an older galopin,** as the list in the sidebar does. An online computer whose sessions could not be read no longer says that it is offline. No action needed on update.
- **A Mac with the Cerea app stays one computer.** `galopin enroll` in Terminal now adds coding agents to the app's entry instead of making a second one; you confirm them in Cerea as before. Sign in with the account the app uses, then open the app, and press **Start** or **Try Again** there if the Mac stays offline. A Mac already listed twice stays so. Update galopin on the Mac before you enroll.
- **Removing a computer says what stops working,** and tells you when the entry is the Cerea desktop app on that computer, which shows as offline while the app is closed. No action needed on update.
- **The browser asks less.** When a page has changed and the element the assistant wanted is gone, no approval card appears: the assistant looks at the page again. Clicking a text field, opening a list, changing tab and the minus of a passenger or guest counter no longer ask because of a word in their name. Paying, sending, deleting, posting, accepting, uploads and leaving for another site ask as before. The card's title is now in the user's language. No action needed on update.
- **The browser extension is easier to start with.** The address works without `/chat`, also in `galopin enroll`. After you connect the browser, the same tab signs you in to Cerea for the side panel. A newly connected browser has **Use in my chats** on from the start; one connected before keeps its switch as it was. If the switch is off, the assistant says so when you ask for something in the browser. To get this, download the extension again and replace its files.
- **The number of cloud environments a user may have is the one the sandbox host applies.** Cerea showed its own `SANDBOX_MACHINES_PER_USER`, 3 by default, even where the host allowed fewer. It now asks the host and uses that number, or `SANDBOX_MACHINES_MAX` where that is lower. Where the sandbox host is a separate machine, update it too: until then, Cerea keeps using its own setting. If you set a lower number only on Cerea's side, set it on the sandbox host as well: Cerea's own value no longer counts once the host answers.
- **Cloud environments start without code execution on every host.** Where the group of Docker's socket is not 999, `./configure --cloud-environments on` without `--sandbox local` left the sandbox proxy unable to reach Docker, and the chat did not start. If this happened to you, run `./configure --cloud-environments on` again, then `docker compose up -d --wait`; a `SANDBOX_DOCKER_GID` you set by hand is kept.
- **A picture pasted or dropped into a document no longer deletes text** that the user selects or types while it uploads, and it goes where the user put it. No action needed on update.
- **New chat sits beside the logo at the top of the sidebar,** so the list has room for about one more chat. The app's name is no longer written there; it stays in the browser tab and in the greeting of a new chat. No action needed on update.
- **Renaming a chat with a double click keeps every letter.** One typed just as the chat opened could get lost. No action needed on update.
- **For apps on the API** (revision 6). `GET /api/v3/agents/conversations` now names only the chat that started each session, for as long as the chat exists. `GET /api/v3/agents/started` lists the sessions that go with chats about to be deleted; `agents=delete` on the calls that delete chats and projects deletes them too, and can ask for a recent sign-in. Without it they are kept. `DELETE /api/v3/agents/conversations` keeps a session as its own. `POST /api/v3/agents/revert/preview` lists the files an undo would restore. A computer now says how galopin runs on it, as `runMode`. In the list of messages, a part that updates a deleted version of an artifact carries its whole text as `whole`. No action needed on update.

## v0.101.0 — 2026-12-26

Pins: Cerea `0.101.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.50.0`, other images unchanged.
**To update from v0.100.0:** back up first, then `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.101.0` (or `git pull`), then `docker compose pull && docker compose up -d`. There is no new required setting, and no stored data is rewritten. From an older version, read the notes of the versions in between too: v0.98.0 changes Pystino's database.
**With several chat replicas,** stop all the old ones before you start the new ones.
**Users with Cerea open** reload the page once after the update.
**Update galopin** on every computer that runs coding agents: unfold **Computers** in the sidebar with the arrow at its right end, where a computer with an older galopin offers the update. The update also moves an opencode that galopin installed to 2.6.0. One you installed yourself is left alone: update it to 2.6.0 the way you installed it. Restart running cloud environments. If the sandbox host is a separate machine, update it too.
**Pystino 0.50.0** has a second type for Italian VAT numbers, `IT_VAT_CODE_IN_CONTEXT`, which hides them only near a word such as "P.IVA" or "VAT". Existing policies do not change; see [its notes](https://github.com/paoloviviani/Pystino/blob/main/CHANGELOG.md).
**Going back to v0.100.0** needs no database step: put the v0.100.0 files back and run `docker compose up -d`. If a privacy policy, or a user's own policy, uses `IT_VAT_CODE_IN_CONTEXT`, change it back to `IT_VAT_CODE` first: v0.100.0's Pystino does not know the new type and would not hide those numbers. An extra check that a schedule has planned becomes one ordinary run at that time, without its note, or does not run if the schedule had reached **Stop after**. Reload pages that are still open.

- **The sidebar has a row for each part.** **All chats**, **Tools**, **Resources**, **Projects** and **Computers** are rows at the top, and the user menu stays at the foot. Click **Projects** or **Computers** to open its page, or the arrow at its right end to unfold the list in place; both are closed until you open them, and Cerea remembers what you choose. **New project** is on the Projects page; the "+" beside Projects is gone. Sidebar and menu text is a little smaller on a desktop, and unchanged on phones and touch tablets. No action needed on update.
- **Computers has a page of its own.** It shows what waits for you, then each computer with its workspaces and their latest sessions. It replaces **Agent sessions**. No action needed on update.
- **A coding session with commands still running counts as working.** A command an opencode agent leaves in the background now keeps the session **Working** until it ends, for up to 6 hours: the chat that started it is picked up only then, the "finished" notification and a scheduled run's end wait too, and the session shows the result. So does an agent turn whose subagents still work. Commands left running on purpose, such as a server, are only noted. Asking a chat to stop a session also ends its commands. **Update galopin** on computers: this needs opencode 2.6.0, see above, which also moves a command to the background by itself after 10 minutes; an older galopin keeps working as before.
- **Long chats keep working for more steps.** Every step sends the whole chat again, and all of it counted towards the limit of one message, so a very long chat stopped after a few steps. What is sent again now counts for a quarter, or a tenth when the provider reads it from its cache. One message can therefore cost more than before: at most about four times as much input where the provider has no cache. No action needed on update.
- **A chat can call a computer by its name.** When it names one that does not exist, it gets the list of the user's computers instead of an error, and no card is shown. The approval card shows the computer's name. No action needed on update.
- **Links not seen in the chat are marked.** When a reply holds a link whose address did not appear in anything the chat read or was given, a small mark follows it, with one line under the reply. A link without the mark is not thereby verified. Replies written before the update have no marks. `/api/v3` publishes the list as `unseenLinks` on a message. No action needed on update.
- **A file's card opens the file from anywhere on it.** The small Open and Download icons are gone from the card: click or tap it, and the file opens in the side panel, where Download is. A picture under a card still opens full screen. A file that cannot open in the panel, or was not saved, keeps Download on its card. No action needed on update.
- **Artifact versions follow the branch you are on.** After **Try again** or an edited question, saving a hand edit, downloading a document, making a Word file and sharing now use the same version numbers and content as the chat shows. No action needed on update.
- **Cancelling or editing a waiting message is safe on a poor connection.** If the answer is lost, the page asks again and the text comes back to the box. Apps get the same by giving `DELETE` on `/api/v3/.../waiting-messages/{messageId}` a `take`, and a message an app cancels while it is still on its way is not sent. No action needed on update.
- **Two display fixes.** The sign shown while a reply is being written is visible in dark mode, and on a phone the header of an older chat shows its title instead of "New Chat". No action needed on update.
- **Scheduled runs can check again later, or stop their schedule.** When what a run was asked to watch is not finished, it can plan one more run, 15 minutes to 30 days ahead, with a note for it, at most 20 in a row. When the job is done, it can switch its schedule off. Neither shows a card, unless a computer is set up to ask, and the prompt, the timetable and the permission mode stay as you set them. A chat schedule set to **Allow** can also create other schedules (where the chat's choice is **Auto**, the reviewer decides). For schedules of coding agents, update galopin on the computer; an older one keeps working, without the later check. With the updated one, a coding session on **Auto** that a schedule started creates another schedule as you set for **Agents** (Resources → Agents), where it always asked before; the runs of a schedule made that way still ask.
- **For apps on the API.** `GET /api/v3/me` gives `webPages`, the addresses of the administration pages and the console; agent sessions say what still runs in the background, and schedules say when they check again (`again`). No action needed on update.

## v0.100.0 — 2026-12-25

Pins: Cerea `0.100.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.49.0`, other images unchanged.
**To update from v0.99.0:** back up first, then `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.100.0` (or `git pull`), then `docker compose pull && docker compose up -d`. There is no new required setting, and no stored data is rewritten. From an older version, read the notes of the versions in between too: v0.98.0 changes Pystino's database.
**If you set `TASK_MODEL` to write chat titles,** set `TITLE_MODEL` in the same place, or choose a public model under Administration, Assistant. In the kit, both belong in `compose.override.yaml`: `.env` alone does not pass them to the chat.
**With several chat replicas,** stop all the old ones before you start the new ones.
**Users with Cerea open** reload the page once after the update.
**Update galopin** on computers where it had a browser of its own, see below. Cerea offers the update for the others too, but they also work with v0.98.0. Restart running cloud environments; browsers that agents downloaded there move to `~/.cache/ms-playwright`. If the sandbox host is a separate machine, update it too.
**If your own reverse proxy passes only listed paths,** check that all of `/chat/api/v3/` passes: it has new paths.
**Going back to v0.99.0** needs no database step: put the v0.99.0 files back and run `docker compose up -d`. A message still waiting for a reply to end is not sent by v0.99.0. Reload pages that are still open. On a computer that had a separate browser, put the older galopin back and run `galopin browser setup` and `galopin browser enable` again.

- **You can send while a reply is being written.** The message waits above the box and is sent with the page open or not; you can edit or cancel it, or use **Stop and send**. While the assistant works with tools it reads your message at the next step and carries on; otherwise the message goes when the reply ends. Apps get the same through `/api/v3`. No action needed on update.
- **galopin no longer runs a browser of its own.** `galopin browser setup` and `enable` now serve only the desktop app. When you update galopin on a computer that had a separate browser, that browser leaves the connectors when galopin starts; other connectors stay. Its sign-ins folder (`browser/playwright-profile`, or `browser/profile`, in galopin's configuration folder) remains until you delete it with `galopin browser disable --remove-profile`. Use the Cerea browser extension (**Resources**, **Connectors**) or the desktop app instead. A computer without a screen, Firefox and Safari have no browser use. Update galopin on computers that had a separate browser.
- **Chat titles are written by the chat's own model, unless you choose a public one.** Automatic titles could go to a model the user was not granted, and the chat kept its first words as its title. **`TASK_MODEL` no longer writes titles:** see above. A chosen title model or `TITLE_MODEL` that the gateway reports as not public is no longer used: make it public in the gateway, or choose another under Administration, Assistant.
- **Schedules made in a chat follow the chat's choice for asking.** On **Allow**, "remind me tomorrow at 9" creates the schedule at once; on **Auto**, the reviewer lets it through or shows the card; on **Ask**, each one shows a card. Until now every one showed a card. When a scheduled reply goes on after the user answers its card, a schedule it proposes still always shows one. No action needed on update.
- **"Regenerate title" bills the group the user chose.** It billed their default billing group instead. No action needed on update.
- **Escape in a menu of the message box no longer stops the reply.** While a reply was being written, Escape closed the menu beside Send, the model list or the attachment menu, and also stopped the reply. Now it only closes the menu. No action needed on update.
- **Quotas are shorter.** The agent session's context popup and **Settings → Usage** now say whose limit it is, such as "Everyone", with the figures beside it. The rule's own name shows only where two quotas would read the same. In `GET /chat/api/v3/usage`, `label` is shorter and shared budgets give their period in `period`. No action needed on update.

## v0.99.0 — 2026-12-25

Pins: Cerea `0.99.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.48.0`, other images unchanged.
**To update from v0.98.0:** back up first, then `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.99.0` (or `git pull`), then `docker compose pull && docker compose up -d`. There is no new required setting, and no stored data is rewritten; one database index is replaced at the first start. From an older version, read the notes of the versions in between too: v0.98.0 changes Pystino's database.
**With several chat replicas,** stop all the old ones before you start the new ones.
**Users with Cerea open** reload the page once after the update.
**galopin is unchanged since v0.98.0:** computers on that version need no update.
**Going back to v0.98.0** needs no database step: put the v0.98.0 files back and run `docker compose up -d`. Reload pages that are still open.
**If your own reverse proxy passes only listed paths,** add `/chat/api/v2/browser-extension/download` (without `/chat` at the root), and check that all of `/chat/api/v3/` passes: more pages of the web interface now use it.

- **A rail to jump around long chats.** From three questions up, a thin strip at the right edge of a chat has one mark for each message the user wrote. Pointing at a mark shows the question and the start of the answer, and a click goes there. It shows in a wide window with a mouse or trackpad, not on phones. No action needed on update.
- **Open windows now follow chats changed elsewhere.** The sidebar, the project folders in it and **All chats** show a chat that was created, renamed, moved, archived or deleted in another window or on another device, without a reload. An open project page still needs one. A chat deleted elsewhere while it is open stays on the screen, and sending in it says that it was deleted. This needs HTTPS with HTTP/2, which the kit's own proxy has: every signed-in window then holds one event connection to the server. Over HTTP/1.1 or a plain `http://` address, the lists change on a reload, or when you come back to the window, as before. No action needed on update.
- **Users download the browser extension from Cerea.** Under **Resources**, **Connectors**, the browser card now has **Download the extension** and install steps, in place of the galopin commands. The download matches the server's version. Browsers already set up with galopin keep working. An extension already installed needs no update for this release; later, download it again, replace the files and choose **Reload** on the browser's extensions page. A reverse proxy may need the new path, see above.
- **Agent sessions in the sidebar's list have their ⋯ menu.** Schedule, Permissions, Rename, Archive and Delete work there as under Computers, on phone and desktop. No action needed on update.
- **Finished helpers fold under Completed.** In **In this chat**, helpers and background tasks that are done sit in a section that is closed until clicked. Those that failed, were stopped or need the user stay in view. No action needed on update.
- **More of the web interface uses the public API.** Projects, knowledge bases, memory, skills, tools, public links, usage, a chat's files and artifacts now use the same `/chat/api/v3` calls as native apps, whose revision is now 3. It should look the same. New is a limit: a user can have three files transcribed or read in the Tools pages at the same time, and the next one is refused until one ends. The routes used before stay for pages open during the update and go in a later release. No other action needed on update.
- **Add note in a knowledge base keeps the base open.** The note was saved, but the page jumped to the models. No action needed on update.

## v0.98.0 — 2026-12-24

Pins: Cerea `0.98.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.48.0`, other images unchanged.
**To update from v0.97.0, v0.96.0 or v0.95:** back up first, then `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.98.0` (or `git pull`), then `docker compose pull && docker compose up -d`. There is no new required setting. Pystino's database changes in one small step, and the chat's data is not rewritten. From v0.96.0 or older, read the notes of the versions in between too.
**With several chat replicas,** stop all the old ones before you start the new ones.
**Users with Cerea open** reload the page once after the update.
**Update galopin** on every computer that runs coding agents: several fixes below need it. Open **Computers** in the sidebar: it offers the update. Restart running cloud environments. If the sandbox host is a separate machine, update it too.
**If you run your own reverse proxy,** it must pass all of `/chat/api/v3/`, WebSocket connections included; see [Your own reverse proxy](https://github.com/paoloviviani/Cerea/blob/v0.98.0/docs/deploy.md#your-own-reverse-proxy).
**From v0.94.1 or older,** follow the kit README, [Upgrading to the release that moves to the gateway's user ids](https://github.com/paoloviviani/Cerea/blob/v0.98.0/kit/README.md#upgrading-to-the-release-that-moves-to-the-gateways-user-ids).
**Going back to v0.97.0** needs no database restore, but some steps before you change the version, because Pystino 0.47.0 does not start on the new database. First delete speech models, their aliases and Kokoro providers in the console; users' own ones, listed under *Private providers*, can only be deleted by their owners. Prices per million characters are lost. Then, in the kit's folder, with this release still in place:

```bash
docker compose stop chat gateway
docker compose run --rm migrate alembic -c apps/gateway/alembic.ini downgrade 0100
```

The second command refuses, changing nothing, while something is left that Pystino 0.47.0 cannot read, and says what: run `docker compose start gateway chat`, delete it, and repeat both commands. Then put the v0.97.0 files back and run `docker compose up -d`. Reload pages that are still open. On v0.97.0, reviewer instructions longer than 2,000 characters still work, but those settings cannot be saved until the text is shortened.

- **The sidebar is one list.** The Chats | Recent | Agents switch is gone: chats and agent sessions are listed together by date, your computers are under **Computers**, **New chat** also offers a new session, and a chat whose agent waits for you says **Needs you**. No action needed on update.
- **On Auto, the reviewer now takes into account what the user asked for.** With the default policy, actions the user asked for in their own messages should come to them less often. This applies only when Cerea could read everything the user wrote in that session, typed in Cerea; otherwise the stricter text used until now applies. It is still a model's judgement. **Users who lowered "Allow at or above" should set it back to 0.85**, because lower values let more risky actions through with the new text. Agent sessions created before this update, on agents other than OpenCode, keep the stricter text. Policies that users wrote themselves do not change, and may now be 4,000 characters long. No other action needed on update.
- **Live updates between tabs need HTTP/2.** If your own reverse proxy serves browsers over HTTP/1.1, or users open a plain `http://` address, the page asks for changes every few seconds instead. For live updates, serve HTTPS with HTTP/2.
- **A cloud environment started before this update may no longer stop by itself when idle** while one of its sessions waits for the user. Restart running cloud environments after the update.
- **Helpers follow the chat's approval setting when they read pages.** On Auto, a helper skips a page the reviewing model does not allow, without a card. No action needed on update.
- **Fewer of the first characters typed in a terminal that has just opened are lost.** No action needed on update.
- **A coding computer's terminal reports the exit code of its shell,** and a session deleted on the computer is said to be gone instead of showing an error. Update galopin on computers that run coding agents.
- **Preview: native apps can work with documents, projects and the rest.** `/chat/api/v3` now also covers projects, knowledge bases, memory, skills, the text, transcript and speech tools, public links, usage, artifacts, apps shown in a chat, and the files of a chat: previews, edits, exports and new versions. An app may save a new version of a file; the assistant is told, and saving waits while a reply is running. No action needed on update.
- **A computer with coding agents is confirmed only in the web interface.** An app cannot confirm one for the user. Computers waiting for confirmation are also shown on the Agents page. Computers that only offer connectors are unchanged. No action needed on update.
- **"Delete older versions" always keeps the current version of a file,** also when the user went back to an earlier one or typed in the editor while the assistant was saving. No action needed on update.
- **A skill archive that is too large is refused with the reason.** `SKILL.md`, like every other file in it, may have up to 2 MB. No action needed on update.
- **The assistant can put pictures in native documents.** Asked for a picture in a document, it can place one that is already in the chat: attached, generated, made by code or fetched. Word and PDF exports keep it, within the same limits as before (20 pictures and 20 MB per document). No action needed on update.
- **Some JPEG pictures no longer make a Word file fail.** A JPEG written without the usual header, as some cameras and programs do, stopped the whole document. A picture that Word cannot take is now named in the message. No action needed on update.
- **The assistant can fetch pictures.** Given the address of a picture (PNG, JPEG, GIF, WebP or AVIF, up to 10 MB), it saves it as a file of the chat, which it can put in a Word, PowerPoint or Excel document. A page it reads now also lists the addresses of its main pictures. It gets the main pictures of a page it read in the chat without asking for approval; other addresses ask as before, and blocked addresses stay blocked. No action needed on update.
- **Fewer approval cards for web pages.** The assistant no longer asks to read on in a page it already read in the chat, to open a result of an earlier search in the same chat, or to open an address you wrote without `https://`. Results and pages from before the update ask once more. No action needed on update.
- **The approval card for a web page or a picture says what it is for.** It names the site, shows the whole address and says why it asks, instead of "Use web_fetch". No action needed on update.
- **Scheduled runs and turns the chat starts by itself can no longer delete coding-agent sessions or helpers**, also after you approve something in them. Ask in the chat, or delete the session under Computers. No action needed on update.
- **Preview: native apps can work with coding agents.** `/chat/api/v3` now also covers workspaces, git, files, sessions and their live transcript, approvals, agent settings, terminals, schedules and cloud environments. The web interface uses it for all of these too, so your own reverse proxy must pass all of `/chat/api/v3/` in any case (drop `/chat` if the chat is served at the root). Apps and the web interface now open terminals over a new WebSocket address, `/chat/api/v3/terminals/connect`: allow WebSocket upgrades there. Until you do, the web interface still opens terminals at the old address, for this release only. With the kit's proxy, no action is needed.
- **A chat you had open no longer stays marked as unread.** When a chat carried on by itself, after a coding agent or a background task ended or on a schedule, the mark could come back after you had seen the answer. No action needed on update.
- **Users stay signed in when the identity provider or the database cannot be reached for a moment.** Only a refusal by the provider ends a sign-in. A browser whose sign-in has run out meanwhile gets a page that says so, with status 503, instead of being signed out. A user who is not signed in sees a page with a way to try again, not an error page, when Cerea has not been able to reach the provider since it started. No action needed on update.
- **A coding agent's turn cut short by a restart of the agent is reported as failed, not as finished.** Notices, scheduled runs and agents waiting for a delegate say so. Needs galopin from this release on the computer.
- **Users can ask the chat to tidy its helpers.** Asked to clean up its helpers or sub chats, the assistant can now archive, restore or delete the chat's helpers and background tasks, with no confirmation card; a delete cannot be undone. An open transcript then says that it was deleted. The assistant is also told to ask first, instead of deleting a coding-agent session, when the request could mean something else (an instruction to the model, not a check). No action needed on update.
- **In Auto mode, reading a coding agent's temporary files no longer always asks you.** A command or file in the temporary folder galopin gives the agent, and a plain search for the word `galopin` (such as `pgrep -af galopin`), were taken for the agent's own configuration. They now follow your Auto settings. No action needed on update.
- **Tools has a Speech page.** Users turn text into an audio file, with a choice of voice and speed, and play or download it. It needs a speech model, new in Pystino 0.48.0, granted to the user's group: add one in the console, for example from a Kokoro server or Eden AI. Optional settings: `CHAT_SPEECH_MODEL` (the default model), `GATEWAY_SPEECH__MAX_INPUT_CHARACTERS` (10,000) and `GATEWAY_SPEECH__TIMEOUT_SECONDS` (300). No action needed on update.
- **Pystino 0.48.0** also lets a chat held on one model of an alias go on to the alias's first choice when the held model's quota is used up, and its opencode setup script installs opencode 2.5.1. See [Pystino's notes](https://github.com/paoloviviani/Pystino/blob/v0.48.0/CHANGELOG.md).
- **A file a coding agent showed no longer says "Generating…" for ever.** Files not opened yet show their kind. An opened file says "Reading the file…" while it loads, and says so when it could not be read. No action needed on update.
- **A coding session's transcript stays whole after a dropped connection.** No action needed on update.
- **A terminal that cannot connect now says so,** and tries again less and less often instead of every second. No action needed on update.
- **`galopin launch opencode` leaves no background service behind.** Update galopin on computers that use it.
- **galopin: staging a folder is refused, with a message, when that would stage files hidden on that computer** (keys, credential files and what `--file-deny` names); stage its other files one by one. Update galopin on computers that run coding agents.
- **Error notices with a long word or path fit the screen of a phone.** No action needed on update.
- **With an alias of several models, a chat stays with the provider that answered it.** It moves when that provider fails, or after a pause in the chat (30 to 60 minutes by default). Replies can then be quicker and cost less, because the provider's prompt cache is kept. After an administrator puts a new model first, chats in use do not move at once, unless the alias had only one model before. Coding sessions in Mistral Vibe do the same with Pystino 0.48.0, which this release brings. No action needed on update.
- **On a phone, the scroll arrows no longer cover the buttons of a coding agent's request in a chat.** No action needed on update.
- **Stop also closes the approval a coding session was waiting for.** The session kept saying **Needs you**, with a card that no longer did anything. Update galopin on computers that run coding agents.
- **goose: a session started after deleting the newest one works.** Update galopin on computers that run goose. No other action needed on update.
- **When a coding session is deleted, a session waiting for it is told, and the chat that started it is no longer woken.** Update galopin on computers that run coding agents.
- **goose offers your models as soon as galopin starts,** not only after a first session. Update galopin on computers that run goose. No other action needed on update.
- **A new goose session no longer hangs on rare occasions.** goose could stop answering when its first session was created right after it started, until galopin was restarted. Update galopin on computers that run goose. No other action needed on update.
- **Every open file can be closed on a phone.** In the Files pane of a coding session, the list of open files was partly hidden by the bar above the file, so a file opened alone could not be closed. No action needed on update.
- **No more error page when a browser returns from the sign-in twice.** Some browsers send the return from the identity provider two times, and the second one showed "500" although the user was signed in. The user now goes on to the app, or signs in again if needed. If signing in again fails too, the page says so. No action needed on update.
- **A coding session shows its model the first time it is opened.** After an update, or after a pause, the first session opened on a computer could show no model until the user opened another one and came back. Update galopin on computers that run coding agents to fix the cause; until then the page asks the computer again by itself, and the model can take a few seconds to appear.
- **opencode's agents and tools follow the session's permission mode.** opencode's own automations are off in galopin's sessions: Cerea's schedules do that job. Update galopin on computers that run opencode.
- **Users can sign in to Google's own Workspace servers and to servers that use Microsoft Entra ID directly, such as Microsoft's Work IQ.** Google's servers now list their tools without an account, so Cerea took them for servers that need no sign-in; and Cerea refused every server that signs users in with Microsoft Entra ID, such as Work IQ. After the update, use **Check** on such a connector you had already added. The community servers for Microsoft 365 and Google Workspace were not affected, and connectors to them need no change. The [Google](https://github.com/paoloviviani/Cerea/blob/v0.98.0/docs/connectors-google-workspace.md) and [Microsoft](https://github.com/paoloviviani/Cerea/blob/v0.98.0/docs/connectors-microsoft.md) instructions are rewritten: a Google OAuth client now needs **Use this client for an AI-powered agent**.

## v0.97.0 — 2026-12-23

Pins: Cerea `0.97.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.47.0`, other images unchanged.
**To update from v0.96.0 or v0.95:** back up first, then `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.97.0` (or `git pull`), then `docker compose pull && docker compose up -d`. There is no new required setting. Pystino's database changes in one small step, and the chat's data is not rewritten: the chat creates new collections by itself, and at the first start it builds an index over all chats in the background, which makes the database's disk busy for a while on a large installation.
**With several chat replicas,** stop all the old ones before you start the new ones.
**Update galopin** on computers that run goose, Mistral Vibe or another agent added by command, or deleting a session there cannot be confirmed. Other computers can wait, although the Agents panel offers the update for every computer. If the sandbox host is a separate machine, update it too.
**If you run your own reverse proxy,** it must now pass `/chat/api/v3/`; see [Your own reverse proxy](https://github.com/paoloviviani/Cerea/blob/v0.97.0/docs/deploy.md#your-own-reverse-proxy).
**From v0.94.1 or older,** follow the kit README, [Upgrading to the release that moves to the gateway's user ids](https://github.com/paoloviviani/Cerea/blob/v0.97.0/kit/README.md#upgrading-to-the-release-that-moves-to-the-gateways-user-ids), and read the [notes of v0.95.0](https://github.com/paoloviviani/Cerea/blob/v0.97.0/kit/CHANGELOG.md#v0950--2026-12-22): the chat's database is rewritten once, at the first start, and only a backup can undo it.

- **Long chats are summarized for the model before its context window is full.** When a chat fills 80% of the model's context window, or a little earlier if the reply needs the room, its oldest messages are replaced, for the model only, by a summary the same model writes. Users still see every message, and can open the summary with **Show summary** in the answer where it was made. The summary costs extra model calls, included in that answer's cost but not in its token figures, and can lose detail. If it fails, the chat goes on as before. It applies to models whose context window size is known, not to coding agents or background tasks. There is no off switch; administrators can choose 30 to 90% under Administration, Assistant, **Long chats**. Without the administration screen, set `CHAT_COMPACTION_PERCENT` for the chat in `compose.override.yaml`. No action needed on update.
- **Long chats open faster.** The chat first draws the newest messages, at least 40, and older ones as the user scrolls up. In a test, a chat of 400 messages opened in about 0.5 seconds instead of more than 3. Ctrl+F and Cmd+F draw more messages first; the browser menu's Find, printing and "select all" see only what is drawn. No action needed on update.
- **Preview: an API for native apps.** `/chat/api/v3` lets an app work with a user's chats, replies, approvals, files, models, settings, connectors and computers. It does not cover coding-agent sessions or schedules yet, and can only list projects. It is a preview: it may change in ways that break apps, and such changes will be listed in these notes. Its description is served at `/chat/api/v3/openapi.json`. An app signs in through the user's browser, where the user must press **Allow** each time an app is connected. It then acts as that user, on their computers too, but never as an administrator. Users see and remove their apps under Settings, **Connected apps**; signing out of the web interface does not remove them, and an app unused for 30 days is signed out. There is no switch to turn the API off. With the kit's own proxy and sign-in, no action is needed on update. Otherwise set `PUBLIC_ORIGIN` to the address users open, and where each user's own gateway token is used (the default in the kit), apps also need `CHAT_SECRET_KEY` and an identity provider that gives refresh tokens.
- **If you run your own reverse proxy, check that it passes `/chat/api/v3/`.** The web interface now uses this path for chats, attachments, settings, connectors and computers. Allow `GET`, `HEAD`, `POST`, `PUT`, `PATCH` and `DELETE`, request bodies of at least 30 MB, and answers that stream without buffering. Set `PUBLIC_ORIGIN` to the address users open, or pass the original `Host` header: writes from any other address are refused. For native apps, also pass `/chat/app-sign-in`, `/chat/mcp/signed-in` and the `Authorization` and `Last-Event-ID` headers. Drop `/chat` if the chat is served at the root. With the kit's own proxy, no action is needed.
- **Messages are no longer lost or doubled when the connection drops or two are sent at once.** A message whose answer from the server was lost is sent again without appearing twice. Messages sent at the same moment from two tabs no longer overwrite each other, and a rename, rating or deletion made during a reply is kept. A second message sent while one waits goes back to the message box with its files. A message takes at most 500 files, and file names over 255 characters are shortened. No action needed on update.
- **Stop now ends only the replies of its own chat, and works as soon as a message is sent.** Stopping also closes a waiting request to approve a browser action, also after the page was reloaded. A late click on a closed request says that it is no longer waiting for an answer. A web page that was already loading in the user's browser still finishes loading. No action needed on update.
- **Approvals in the browser extension's side panel are easier to answer.** A new request is scrolled into view above the message box, unless the user is reading elsewhere. **Cancel** on the browser's debugging bar closes the waiting request, and the assistant is told that the user stopped it. The panel's sign-in text now fits sign-in pages that ask for a code, show one, or do neither, and the address `[::1]` is refused with a hint to use `localhost`. For these last two, users replace the extension's folder with the one from this release and press **Reload** on the extensions page. No other action needed on update.
- **At most two notices show at once,** and errors come first. No action needed on update.
- **A reply that waited for an answer, a timer or a code run now goes on with the user's time zone and own models.** If it cannot go on, the chat says why and what to do, such as signing in again or choosing another model. No action needed on update.
- **An app shown in a chat no longer reloads when the reply ends.** An interactive app from a connector lost what the user had done in it. Opening the details of its tool leaves the app where it is. No action needed on update.
- **Turning pages right after Edit, Save or Stop editing in a long PDF is no longer undone.** The viewer went back to the earlier place once all pages had loaded. The notice after a save now says "Saved as a new version."; it could name another number than the one shown. No action needed on update.
- **Switching "Asking before acting" back to "Ask each time" is now saved.** It stayed on "Always allow". Users who tried it before the update must choose **Ask each time** again under Settings. A setting that cannot be saved also no longer holds back the others. No action needed from operators.
- **Check on a connector you sign in to now also lists its tools again.** It only tested the connection before. When a field of a connector is refused, the message names the field. No action needed on update.
- **Users can stop using a computer for agents and keep its connectors.** In the Agents panel, **Stop using for agents** in the computer's menu stops its sessions and terminals and switches its schedules off; if the computer is offline, its sessions stop when it next connects. Its sessions are not deleted. **Use for agents**, on its card under Resources, Connectors, turns agents on again; schedules stay off until the user switches them on. It is offered to users who may use local connectors. No action needed on update.
- **Any computer can be removed under Resources, Connectors.** **Remove computer** is now there also for computers that run coding agents, and has the same name in the Agents panel. Cloud environments are still deleted in the Agents panel. Each card says when the computer was added. Removing a computer also asks the identity provider to end its sign-in, even when the computer is off, and tries again for up to 30 days if the provider does not answer. For this, Cerea stores each computer's last sign-in token, encrypted with `CHAT_SECRET_KEY`, which the kit always sets; without that key it can ask only for a connected computer. What the request ends depends on the provider, so for a computer that is lost or off, end its sign-in there too. No action needed on update.
- **On Auto, the user's own choices now decide about secrets and `.env` files.** The **secrets** row under Resources, Agents starts on **You**, and then these requests come to the user, as before. On **Reviewer**, the reviewer now answers those about credential stores, `.env` files and secrets leaving the computer, unless the action's own row is on **You**. It is then the only check, and its model's provider receives the command as written, with any secret typed into it. While outside access is on **Secret rules**, where it starts, a secret seen leaving still always comes to the user. **Users who had set the secrets row to Reviewer should check that this is what they want**, and those who wrote their own instructions for the reviewer should check what they say about secrets. Updating galopin is optional: with an older one and Secret rules, a command that opens a credential store comes to the user whenever it needs an answer.
- **The documentation is shorter and has one page per task.** Coding agents, cloud environments, chat and the browser have new pages, and old links lead to the new places. No action needed on update.
- **Many requests at the same moment no longer fail** (Pystino 0.47.0). From about 60 chat requests arriving together, some failed with an error after 30 seconds, because each kept a database connection while it waited for the model. A Pystino without a chat can now also delete users who have signed in. See [Pystino's notes](https://github.com/paoloviviani/Pystino/blob/v0.47.0/CHANGELOG.md).
- **A coding session is said to be deleted only when the computer's engine confirmed it.** On computers running goose, Mistral Vibe or another agent added by command, a delete that failed, or that the engine could not do, was reported as done, and the session could come back. Vibe sessions are now really deleted. An agent that cannot delete sessions, or refuses, says so and the session stays. Update galopin on those computers: until then the Agents page and the chat say the delete could not be confirmed, and remove nothing at that point; copies of files the session showed can still be removed after 7 days if the computer no longer lists it. No other action needed on update.
- **Archiving a coding-agent session on the Agents page now also removes what was kept for it,** its attached files and review marks, as Delete does. No action needed on update.
- **Deleting or stopping a coding session no longer mistakes it for gone, or for still there.** A session already deleted on the computer is now recognised as gone, and one the computer has lost track of is looked for again before anything is deleted; when that cannot be checked, nothing is deleted. No action needed on update.
- **Archiving a coding-agent session now says that it deletes it.** The confirmation said the transcript was archived, but the session was, and still is, deleted for good, as with Delete. Files on the computer are untouched. No action needed on update.
- **Users can tell the chat to stop or delete a coding session.** Stop works on sessions that chat started or prompted, with their subagents, and declines what they were waiting to have answered. Delete works only on sessions that chat started, and not on one another chat has prompted since: it asks no approval and removes the session and its transcript for good, leaving files on the computer. A session still working is stopped first; the chat says stopped or deleted only when that is confirmed. Other sessions are stopped or deleted on the Agents page. No action needed on update.
- **A computer that had the user's default model for new coding sessions was said not to have it.** Computers running opencode were affected: the chat reported the default as not available and used the computer's own, and the new session and schedule forms did not preselect it. No action needed on update.
- **The chat no longer starts a coding session on another model than the user's default.** When the computer does not offer the default model, nothing is started and the chat asks which of the computer's models to use; in a scheduled chat, where there is nobody to ask, its answer says that nothing was started and names the models. A computer reads its model list again when galopin restarts. No action needed on update.
- **A model that cannot use tools no longer claims it did.** When a chat's model lost its tools, for example after its alias was pointed at another model, it could say it had retried a coding session or that one failed to start. It is now told it has no tools and says so. No action needed on update.
- **A misspelled connector name no longer stops the assistant.** It is shown the closest names and can try again. No action needed on update.
- **A cloud environment that failed to start no longer uses up a user's limit unseen.** When a create failed half-way, or a delete reached a sandbox host that had just restarted, the host could keep the environment while Cerea no longer listed it, and users were told they had reached their limit. Such environments are now removed. When the host still refuses a create that Cerea has room for, the message says whether it holds leftovers or has a lower `SANDBOX_MACHINES_PER_USER`, and the chat's log names the leftovers. Ones left by an earlier version are not removed by themselves. Where the sandbox host is a separate machine, update it too. No other action needed on update.
- **An empty workspace in the Agents panel now offers "Create session" under its name**, where the session will appear. Starting a session from a workspace's row also no longer uses the open computer when the workspace is on another one. No action needed on update.
- **The notice about the limit of cloud environments no longer stays in the Agents panel.** It appears for a few seconds when a user at the limit presses the button, and so does the reason when a create, start, stop or delete fails. The notice to sign in again shows when the user has a cloud environment or tries to create one. No action needed on update.
- **A new cloud environment no longer shows as "Stopped after 60 minutes idle" while it is being created.** Its card appeared twice, once as stopped with a Start button and once as "Creating". It is now one card that shows the progress. An environment that ended by itself (a crash, or a restart of its host) now says "Stopped", without blaming the idle timer; where the sandbox host is a separate machine, this needs it updated too. No other action needed on update.
- **Users can archive and delete helpers and background tasks.** Finished ones have a **⋯** menu in the **In this chat** panel. Archived ones move under **Archived** in the same panel and can be brought back. Deleting asks first and removes the stored transcript; the messages in the chat stay as they are, with any result the assistant already read or reported. No configuration to change.
- **Labels in the "In this chat" panel no longer spill out of their tile.** The Italian labels of helpers and background tasks, and the English one of schedules, were too long and are now shorter words. No action needed on update.
- **Sub-agents and background tasks now recover from two kinds of bad model reply, as the chat does.** A tool call cut off by the output limit is asked for again, and a call written as text instead of made is asked for once more. No action needed on update.
- **A helper (sub-agent) reads at most 20 web pages in all.** Reading a page's structure, offered where a headless browser runs, now counts towards the same 20. It had a separate count of 20 in v0.96.0. No action needed on update.
- **A long tool phase now stops before the model's context window is full.** A chain of large tool results could fill it, and the reply then failed with the provider's error. The assistant now stops using tools and answers with what it has, shortening large results if needed, and users can write "continue". If the provider refuses that answer too, the reply still fails with its error. This applies to models whose context window size is known. No action needed on update.
- **A tool result cut in the middle of an emoji no longer fails the reply.** Some providers refused the whole request. No action needed on update.
- **Messages in the PDF pane no longer move the page while the user is editing it.** At the first stroke, a line about unsaved changes pushed the page down under the pen. They now take no space from the page, and a newer version of the file, or anything that opens by itself, no longer replaces a PDF being edited. On a computer, the bar that says an agent is waiting for the user floats over the chat until editing ends, instead of pushing the page down. No action needed on update.
- **An attached PDF opened while the answer is being written can be edited once the answer ends.** In v0.96.0 it had no **Edit** button until it was opened again, and on a phone it closed by itself. No action needed on update.
- **Smaller fixes to editing PDFs.** Signature and Image work right after a save, a cancelled signature leaves no "Unsaved changes" behind, and a new image or signature is not placed exactly on top of another. No action needed on update.
- **In a narrow window, the scroll arrows no longer sit on an approval card's buttons.** They are hidden while a waiting card's buttons are on screen. No action needed on update.
- **Resources, Agents no longer draws an empty block above the computers' connectors** when a user has no other connectors. No action needed on update.
- **The model's name is no longer cut short in a narrow chat on a computer.** Beside an open file, room was held for buttons that were not there. No action needed on update.
- **The bottom of a file no longer names its type twice.** It said "PDF PDF" and "HTML Html". No action needed on update.
- **A helper's card no longer shows a table as rows of `|` marks in its preview.** The table is left out of the two-line preview and shown when the card is opened. No action needed on update.
- **A send refused because a computer's sign-in expired now says to run `galopin auth login` there.** Enrolling again is only needed if that is refused. No action needed on update.
- **Deleting or merging an account now always removes its cloud environments, also when cloud environments are switched off or their manager does not answer at that moment.** In those last cases they are removed once the manager can be reached. No action needed on update.
- **Several texts now say what really happens.** Chat schedules stay on when background access stops working, and each run is skipped until the user signs in again. The warning for a scheduled agent run on Ask names the **Auto** button. A scheduled chat knows that it can use Python in a server sandbox, and the skills tips say that skills can run Python and install some extra packages. A knowledge base on an older search model is still searched; reindexing moves it to the current one. **Allow**, when starting a session, runs everything, credential files included, except what galopin and the computer's owner refuse; calls to the user's other computers still ask. No action needed on update.
- **Tapping the notice for a skipped or failed scheduled chat now opens the chat schedules.** It opened the list of agent schedules. No action needed on update.
- **Upgrading galopin now names the right npm package for an opencode you installed yourself.** The note suggested `opencode-ai`, which is opencode 1 and which galopin does not start; it is `@opencode/cli`. No action needed on update, unless you followed that note: then install `@opencode/cli` at the version the upgrade names.
- **`./configure --set` now warns when nothing reads the variable.** It wrote it and said nothing, and the setting had no effect. The value is still written and the command still succeeds; the warning shows how to pass it to the chat in `compose.override.yaml`. No action needed on update.
- **The chat now stops by itself when it is told to.** It used to stay up until Docker ended it by force after 10 seconds, or without end where nothing did, and logged database errors meanwhile. Updates and restarts are a few seconds quicker. No action needed on update.
- **A coding session started from the chat now begins in the mode the chat chose.** It ran the plan agent where the computer's engine has one, as opencode does, which does not change files, while the chat said Ask, Auto or Allow. On **Plan**, a session refuses commands without asking. The chat starts an agent by name only on computers running opencode, and only one the computer offers. No action needed on update.
- **Approvals of a chat's coding sessions are answered on the session's own card.** The large card above the message box is gone: one thin line says which session needs the user, and its **Answer** button opens the session in the side panel. Sessions from elsewhere stay in the bar at the top. No action needed on update.
- **Users can follow and write to a coding session inside the chat.** **Follow here** on a session's card opens it in the side panel, live, with its approvals and a message box. Files, changes and the terminal stay on the Agents page. No action needed on update.
- **Steps read in plain words.** "Used tool `read`" is now "Read cart.py", and a command shows as "Ran a command" with the command itself. The tool's own name shows when a step is opened. Tools of connectors, and steps of chats from before this version, keep the earlier text. No action needed on update.
- **The Agents page opens on a list of sessions:** those waiting for the user, those working and the recent ones, with **New session**. An open session now shows its own name at the top. No action needed on update.
- **Smaller fixes to wording.** A session waiting for the user no longer says "Still working", Transcription and Document extraction say when their service cannot be reached instead of "not set up", and empty Projects and Schedules pages show one **New** button. No action needed on update.
- **Approval cards say what a shell command does instead of quoting it.** The title is now a sentence worked out from the command, such as "Read .env in the virtual machine sandbox", and the command itself is under **Show details**. A command Cerea cannot describe in full is titled "Run a command that Cerea can't describe". Cards can also carry **Changes files** or **Internet**, and **Always allow** then asks for a second click. No action needed on update.
- **Add a workspace leads to the folders a computer allows.** Where galopin is limited to certain folders, the folder field now lists them, suggests the folders on the way to them, and names them when another folder is refused. Suggesting the folders on the way, and naming them in the refusal, need the new galopin on that computer. No other action needed on update.
- **Going back to v0.96.0** needs no database restore, but one step before you change the version, because Pystino 0.46.1 does not start on the new database. In the kit's folder, with this release still in place:

  ```bash
  docker compose stop chat gateway
  docker compose run --rm migrate alembic -c apps/gateway/alembic.ini downgrade 0099
  ```

  Then put the v0.96.0 files back and run `docker compose up -d`. Reload pages that are still open. On v0.96.0, apps signed in through the API cannot connect, archived helpers show again in the list, computers switched off for agents wait to be confirmed again, and the log shows one harmless error about an index of `localConnectorOauth`.

## v0.96.0 — 2026-12-22

Pins: Cerea `0.96.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.46.1`, other images unchanged.
**To update from v0.95.1 or v0.95.0:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.96.0` (or `git pull`), then `docker compose pull && docker compose up -d`. The document service must be updated together with the chat, which these commands do. There is no new setting, and the database is not rewritten. Nothing needs changing with the kit's own proxy and sign-in; if you run your own reverse proxy or identity provider, read the notes below on saving PDFs and on the browser extension. The chat creates one new collection by itself. Galopin and the desktop app have not changed, so computers need no update.
**From v0.94.1 or older,** follow the kit README, [Upgrading to the release that moves to the gateway's user ids](https://github.com/paoloviviani/Cerea/blob/v0.96.0/kit/README.md#upgrading-to-the-release-that-moves-to-the-gateways-user-ids), and read the [notes of v0.95.0](https://github.com/paoloviviani/Cerea/blob/v0.96.0/kit/CHANGELOG.md#v0950--2026-12-22): the chat's database is rewritten once, at the first start, and only a backup can undo it.
**With several chat replicas,** update them all together: a background task started on v0.96.0 fails if a v0.95 replica continues it.

- **Mark up and fill in a PDF in the chat.** In their own chats, users can press **Edit** on the newest version of a PDF, whether they attached it or the assistant made it. They can highlight, write on the page, draw, add an image, a comment or a picture of their signature, and type in form fields. **Save** makes a new version of the file and keeps the earlier ones. The assistant is told about the edit and can read the notes, which needs the `documents` service (on with the chat). Digitally signed and encrypted PDFs, older versions, shared chats and previews of Office files stay read-only. Nothing is saved until the user presses **Save**, and a signature is not remembered for the next file. Editing does not change text already in the PDF, and covering text does not redact it. It was tested in Chromium only, not in Firefox or Safari. See [Editing a PDF yourself](https://github.com/paoloviviani/Cerea/blob/v0.96.0/docs/office.md#editing-a-pdf-yourself).
- **What saving a PDF needs from the server.** A saved PDF may be up to 50 MB, and counts towards the chat's existing limits for saved files. If your own reverse proxy limits the size of uploads, allow a little more than that (51 MB) on `/chat/conversation/<id>/pdf-edit` (without `/chat` if the chat is served at the root). The chat checks each PDF in a separate process that is stopped at 512 MB of memory or 10 seconds, with at most two at once, so leave up to 1 GB for them if you limit the chat container's memory. The kit sets no such limit.
- **Helpers (sub-agents) can work longer.** A helper now stops after 100 tool calls or 30 minutes (it was 25 rounds or eight minutes) and has no limit on tokens (it was 400,000), so one can cost considerably more than before. The gateway's quotas still apply. Each may read 20 web pages of its own, apart from the message's 20; the tool that reads a page's structure, offered where a headless browser runs, has a separate count of 20. The time a helper works does not count against `CHAT_TURN_MAX_MINUTES`, so a message with helpers can run much longer than that setting, even for hours when several work one after the other. Background tasks, including ones started before this update, use the same limits. No configuration to change.
- **Pages that failed are not fetched again.** In one message, or in one helper's run, the assistant's page reader does not retry a page that failed for good (not found, refused, too large). After a timeout or a busy server it gets one more try.
- **See what a helper (sub-agent) did.** Every `delegate` or `research` call now has a transcript in the side pane: what it was asked, what it wrote, each tool call with its arguments and result, and why one failed or was refused. It opens from the card (**Open transcript**) and from a new **Helpers** list in **In this chat**, while the helper works and after it has ended. A background task's side view shows the same. Sub-agents from before this update show their steps and answer only. No action needed on update.
- **Transcripts are stored in the chat's database**, in the new collection `subAgentTranscripts`, with up to about one million characters per helper, so the database and its backups grow accordingly. They are kept as long as the chat, deleted with it, and included in the user's data export (`sub-agents.json`). They hold tool results. Passwords, tokens and keys are removed by known patterns, which can miss one. Only the chat's owner can open a transcript in Cerea.
- **Stop also ends a helper that carried on after you approved a call.** It used to go on, the model then answered anyway, and messages sent after Stop could be lost. The same goes for any answer that resumed on the server after an approval, a wait or a code run.
- **A helper keeps the connector tools it loaded** when it pauses for an approval or moves to the background. It used to lose them, and could use up all its steps loading the connector again.
- **Browser extension for Chrome and Edge.** Users can let the assistant work in the browser they already use, signed in as themselves, in one tab group called Cerea, with Cerea's chat in the browser's side panel. It is loaded by hand from the release's `extension/` folder, and works only where browser use and local connectors are both turned on. Not in this version: uploading files to a website and bringing downloads into the chat. It was tested in Chromium on Linux only, not on Windows, on macOS or in Edge. Cerea runs one browser engine for each browser in use (at most 20 per server and 3 per user, each with up to 256 MB of heap, so up to about 5 GB in all), and the chat container's temporary folder must allow executing files. There is no separate switch: where both are on, users who may use local connectors can connect a browser after the update. It signs in with galopin's client, by the device flow only: no redirect URI to add, but that client must allow the device flow and refresh tokens, and it does not work with `OIDC_MACHINE_FLOW=loopback`. If your own reverse proxy lets only some paths through, add `/chat/api/v2/browser-extension/config` and, with WebSocket upgrades, `/chat/api/v2/code/browser` (without `/chat` if the chat is served at the root). It must not add `X-Frame-Options` or a framing policy of its own, or the side panel cannot show the chat. See the [guide](https://github.com/paoloviviani/Cerea/blob/v0.96.0/docs/browser-extension.md).
- **No more boxes over the background.** With Glow, Bold or Starlight on, answers sit directly on the background instead of on a solid block, in chats and agent sessions, and so does the search on the Chats page. Most focused text fields and dropdowns now colour their border instead of drawing an outline that was cut off at the edges.
- **No stray thinking block under an answer** (Pystino 0.46.1). When the privacy pipeline had replaced something in a message, the last few characters of the model's reasoning arrived after the answer and showed as a second, tiny thinking block. They now come before the answer. No text was lost before.
- **A user's own quota can cover a whole provider** (Pystino 0.46.1), not only a model. Administrators could already set such quotas.
- **"Response ready" notices no longer cover Send and Stop.** In windows less than 1728 pixels wide, they show at the top right, under the header, instead of at the bottom.
- **Known problems,** to be fixed in the next release:
  - An attached PDF opened while the answer is still being written cannot be edited. Close it and open it again once the answer has finished. On a phone it closes by itself at that point.
  - If a page is reloaded while an approval card waits and the answer is then stopped, the card keeps its buttons. The same happens after **Cancel** on the debugging bar. Pressing **Allow** there runs nothing.
  - In the browser extension's side panel, scroll down when it says that a request is waiting for you: **Allow** and **Deny** can be hidden behind the message box.
- **Internal:** the chat's answers and its helpers now run on one shared loop, with no intended change for users.
- **Going back to v0.95.1** needs no database restore. Background tasks started on v0.96.0 cannot be continued there. The browser extension does not work there: browsers connected through it stay in the list as offline. If a chat is deleted while v0.95.1 runs, its helper transcripts stay in the database until v0.96.0 or later runs again and its daily clean-up removes them.

## v0.95.1 — 2026-12-22

Pins: Cerea `0.95.1` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.46.0`, other images unchanged.
**To update from v0.95.0:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.95.1` (or `git pull`), then `docker compose pull && docker compose up -d`. No configuration changes needed, and the database is not rewritten again.
**From v0.94.1 or older,** follow the kit README, [Upgrading to the release that moves to the gateway's user ids](https://github.com/paoloviviani/Cerea/blob/v0.95.1/kit/README.md#upgrading-to-the-release-that-moves-to-the-gateways-user-ids), and read the notes of v0.95.0: the chat's database is rewritten at the first start, and only a backup can undo it.
**If you run v0.95.0, update:** sign-in answered HTTP 500 with an identity provider that does not decode the client id and secret, such as GitLab.

- **Sign-in works again with GitLab and other providers that take the client id and secret as they are.** v0.95.0 escaped the characters `- _ . ! ~ * ' ( )` in the `Authorization: Basic` header, and GitLab then refused the client ("invalid client"). They are sent as in v0.94.1 again, for sign-in, token refresh and token revocation. This undoes the change that the v0.95.0 notes describe under "Sign-in library upgraded".

## v0.95.0 — 2026-12-22

Pins: Cerea `0.95.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.46.0`; Postgres, Valkey and MongoDB keep their versions and are now pinned by digest.
**To update:** follow the kit README, [Upgrading to the release that moves to the gateway's user ids](https://github.com/paoloviviani/Cerea/blob/v0.95.0/kit/README.md#upgrading-to-the-release-that-moves-to-the-gateways-user-ids), not the usual short commands: stop the chat, back up, then upgrade. Then update galopin on each agent machine (re-run the install line) and install the new desktop app. Most installs need no configuration change; the notes below on your own reverse proxy, a saved Auto policy, client ids and secrets with special characters, and password reset by email say when one does.

- **⚠️ WARNING: this release rewrites the chat's database at its first start. Stop the chat, back up, then upgrade.** The chat now files each user's data under the gateway's id for that user. Do it in this order: `docker compose stop chat` (every replica, on every host: **no rolling upgrade**), back up (`docker compose exec backup cerea-backup now`, then fetch its files as the README says, because the next backup of the day replaces it; or by hand, **the S3 bucket included** where the chat's files are in S3), then upgrade. **There is no downgrade:** going back means restoring the backup into empty databases (the README has the commands) and running the old release, and losing what was written since. It takes about **25 minutes per 100,000 conversations**; until it ends, a user whose accounts were merged may see only part of their data. It has finished when `docker compose logs chat | grep person_key` shows `person_key_rekey_done` and the migration record says `state: "done"`. The steps and the check are in the kit README, [Upgrading to the release that moves to the gateway's user ids](https://github.com/paoloviviani/Cerea/blob/v0.95.0/kit/README.md#upgrading-to-the-release-that-moves-to-the-gateways-user-ids). A deployment with the `generic` preset has no gateway, so nothing is rewritten.
- **Files your agents show work like the chat's own.** Diagrams, React pages, code and slides open in the panel, and a page brings the files next to it. Opening a file keeps a copy in Cerea with its versions, so it opens when the computer is off. You can share a link to a copy, and edit a Markdown or CSV file and save it back to the computer while it is online. Needs an updated galopin.
- **The Auto reviewer knows what you asked for.** When Auto reviews a tool call, it now also reads your own messages and where an outside address came from, in chats and in agent sessions on your computers. A review now uses up to about 5,000 input tokens, against about 300 before, counted on the user's own quota. A policy text that an administrator saved stays as it was: compare it with the new default, or press **Reset to default** to take that.
- **New PDF viewer.** Select and copy text, search, zoom, use the contents list and the links, with no 60-page limit.
- **Fewer browser approval cards.** Some cards offer "Allow again in this task" (never for payments or uploads), and a plain Cancel or Apply asks only when it could submit a form. A download or commit link that leads to another site now needs both sites on the administrator's allow list, so some deployments may see a new card there.
- **Agents on your computers reach connectors over HTTPS.** An updated galopin calls them at `/chat/api/v2/runs/` on the chat's address, and moves files at `/chat/api/v2/transfer/`. If your own reverse proxy lets only some paths through, add both, with POST, HEAD, PATCH and Range requests (without `/chat` if the chat is served at the root). An older galopin keeps working as before.
- **Connector sign-in is stricter.** The provider's token address must be HTTPS and its answer must name a `token_type`. Redirects are followed only within the same address. If a connector that worked can no longer sign in, check these first.
- **Connecting an account from the desktop app completes.** The sign-in may finish in your normal browser, as long as you are signed in to Cerea there as the same user.
- **Starlight**, a moving background pattern, in Settings → Appearance. It stays still when your system asks for reduced motion.
- **Expanded thinking looks different from the answer**: italic, muted, with a line on its left.
- **Fixes:** a chat woken by a background task no longer shows an empty answer; project cards have their outline again; a table keeps its "locked" note while the assistant is writing to it; after Mistral 5 Nano refuses Medium thinking once, Cerea remembers its levels and Retry works.
- **Pystino 0.46.0:** Eden AI decision models accept `s3://` and `gs://` in the text, and metered responses carry the id of their usage row. See its changelog.
- **A computer run by the Cerea desktop app is labelled "Desktop app" in the Agents panel**, not "terminal", and **How it runs…** says to quit the app or press Stop in it. Installed desktop apps get this with the server update.
- **Desktop app: choosing opencode on a computer paired with goose or Mistral Vibe now switches it.** Before, the computer silently kept the old engine. The Pair options now start on the engine the computer already uses. Needs the new app.
- **Desktop app: pressing Start while the connection was about to restart no longer runs galopin twice.** Before, a second copy could stay running after Stop. Needs the new app.
- **Desktop app: pairing with goose or Mistral Vibe now installs it.** Before, the app paired the computer and showed coding agents as on while the engine was missing, so nothing could start. It now installs the pinned release before pairing, showing that it does, with **Stop** to cancel (Vibe needs [uv](https://docs.astral.sh/uv/) on the computer), installs it for computers already paired that way when it next connects, and says when it is missing. **Coding tools** also finds tools installed in `~/.local/bin`, Homebrew, `/usr/local/bin` and `~/.claude/local`, which an app opened from the Dock did not see. New command: `galopin engine install goose|vibe`. No action needed on update beyond installing the new app.
- **Short share links open the shared file again.** A short link on the app's own address (`/s/…`) opened the sign-in page, or a "not found" page for a signed-in visitor, instead of the shared file (since 0.55.0). Links on the share subdomain were not affected. No action needed on update.
- **The Postgres, Valkey and MongoDB images are pinned by digest.** The defaults in `compose.yaml` (`POSTGRES_IMAGE`, `VALKEY_IMAGE`, `MONGO_IMAGE`) now name the tag and its `@sha256:` digest, as `RUSTFS_IMAGE` already did, so a moved tag cannot change what `docker compose pull` fetches. The tags are the same (`pg18`, `8-alpine`, `8.0.38`), and a `.env` that sets one of these keeps what it names. `./configure` still writes the bare `mongo:8.0.38`. Pystino's gateway-only `deploy/` (generated from this kit) takes the same digests, so its `release.env` no longer has them pinned by `pystino release-pin`. `tools/pin --show` prints the config-rev digest computed from `caddy/` and `authelia/` rather than the label stored in `compose.yaml`; `--check` still reports a stale label.
- **`tools/gen-pystino-deploy`: Pystino keeps its look, and its example stays quiet.** In Pystino's generated tree the Authelia sign-in page is Authelia's own again (no Cerea logo, favicon, theme or brand stylesheet route), the 404 page carries Pystino's mark, `.env.example` sets `GATEWAY_REDACTION__ENGINE='noop'` (its profiles do not run redaction) and has no `dev/build.sh` references, and `tools/pin`'s docstring no longer names the chat's `--cerea` pin or `./configure`.
- **Sign-in library upgraded (openid-client 6).** Sign-in, token refresh and sign-out behave as before: the issuer's trailing slash is still ignored when comparing, a client with no secret still signs in, and a token response without an ID token is still refused at sign-in. One difference: the client id and secret sent to the identity provider's token endpoint in the `Authorization: Basic` header are now URL-encoded as RFC 6749 asks, which also escapes the characters `- _ . ! ~ * ' ( )`. An identity provider that does not URL-decode Basic credentials may therefore refuse a client id (or secret) containing one of those characters; if sign-in fails after the update with an "invalid client" error, check the client id for them. No action needed otherwise.
- **Password reset by email needs the reset secret too.** The bundled Authelia turns on self-service password reset (and its SMTP notifier) only when both `SMTP_HOST` and `AUTHELIA_RESET_PASSWORD_JWT_SECRET` are set. An older `.env` with `SMTP_HOST` and no secret used to leave Authelia refusing to start; it now keeps administrator-issued one-time passwords until the secret is added (`./configure` always writes it). The Authelia container is recreated once by the next `docker compose up -d`.
- **Eight more settings you can put in `.env`.** Four decide what a new group of users may do, as the default each new group gets: `ACCESS_LOCAL_CONNECTORS` (users' own connector computers, `on`), `ACCESS_BYOK` (users bring their own provider key, `off`), `ACCESS_BYOK_PRIVATE_NETWORKS` (whether those providers may point at addresses on your private network, `false`) and `ACCESS_CONSOLE` (use of the web console, `on`). Four tune the gateway: `GATEWAY_REDACTION__TIMEOUT_SECONDS` (how long to wait for redaction, 30), and `GATEWAY_TRANSCRIPTION__MAX_UPLOAD_BYTES`, `GATEWAY_TRANSCRIPTION__TIMEOUT_SECONDS` and `GATEWAY_TRANSCRIPTION__ALLOWED_UNDER_REDACTION` (speech-to-text upload size, wait, and whether users under a redaction rule may transcribe audio, which redaction cannot screen). Each is explained in `.env.example`, and the defaults are what the gateway already did, so nothing changes unless you set one. No action needed on update.
- **Web fetch uses the browser whenever one is deployed; `FETCH_BACKEND` is gone.** A page is read with a plain request first. When `PLAYWRIGHT_WS_ENDPOINT` is set (the `fetch` profile), pages that request cannot read (empty, blocked, a consent notice or a JavaScript shell) are read in the headless browser, and so are URLs a user pastes or attaches; if the browser is down, the plain result comes back at once. Without a renderer, every page is read directly. **Behaviour change:** a deployment that runs the renderer but set `FETCH_BACKEND=direct` (or left it unset) now uses it for those pages. `FETCH_BACKEND=pystino`, which refused every fetch, is gone too. `./configure` and the presets no longer write the key, and `--no-fetch` clears `PLAYWRIGHT_WS_ENDPOINT` when it points at the bundled browser. A `.env` that still sets `FETCH_BACKEND` keeps working: the chat ignores it and logs one warning at boot. Administration → Fetching now only shows whether the browser is set up and answering. No action needed on update.
- **Valkey now runs with the chat too (ADR 0160, step 1).** The `valkey` service is in the `chat` profile as well as `gateway`, so the `satellite` and `generic` presets get one more small container (no published port). The chat reads `CHAT_VALKEY_URL`, which the kit sets itself to `redis://valkey:6379/1` (database 1; the gateway keeps database 0): there is no `./configure` question and nothing to put in `.env`. The chat uses it as a doorbell, so a stop, a new turn event and the live feed reach a reader at once instead of at the next poll; MongoDB stays the record, and with Valkey down the chat polls as before. Still one chat replica. No action needed on update.
- **A connectors computer no longer needs your approval.** A computer enrolled with `galopin enroll --connectors-only` appears under Resources → Connectors as soon as `galopin run` connects: there is no Approve step any more, and the enrol command says so. It can offer MCP servers and nothing else; it still cannot run coding agents, terminals, files or schedules. A computer that was waiting for approval is paired the next time it connects. A computer paired this way from the command line starts with its shared folders and browser connectors off in the chat until you turn them on, because nobody has looked at it yet; the desktop app's own computer keeps them on. Computers with coding agents keep their Confirm in Agents, and a connectors computer that later gains coding agents asks for one. No action needed on update.
- **galopin: "Keep opencode's own providers" now also applies to Mistral Vibe.** On a Vibe computer, `galopin enroll --engine vibe --allow-opencode-provider` (the Pair dialog's **Keep Vibe's own providers**, shown with the Mistral Vibe engine) keeps Vibe's built-in Mistral provider next to the gateway's and lists its two models, Mistral Large 4 and Mistral Medium 3.5. It works the way the opencode option does: independent of **Allow free models** (tick both for the models to show in Cerea), and there is no galopin sign-in. The user signs in with Vibe itself (`vibe --setup`); the key comes from the system keyring only (galopin passes on neither `MISTRAL_API_KEY` nor `~/.vibe/.env`, so the key is never in the environment of the commands the agent runs; a command can still ask an unlocked keyring for it, and Bash asks by default), so a computer with no system keyring, such as some headless Linux, cannot use it. After signing in, restart `galopin run`: Vibe keeps a missing, rotated or signed-out key until it restarts. Like opencode's, the option is read on every enroll: a re-enroll without it turns it off. Usage is billed to the user's own Mistral account and not tracked by this deployment; it is for personal use under Mistral's terms, so the account is not shared. On opencode nothing changes. **Also, on every Vibe computer:** Vibe's `web_search` tool, which spends on Mistral whenever Vibe finds a Mistral key in its keyring, is now off unless this option and **Allow free models** are both on (a fix: that spend bypassed the gateway).

## v0.94.1 — 2026-12-20

Pins: Cerea `0.94.1` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.45.1`, other images unchanged.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.94.1` (or `git pull`), then `docker compose pull && docker compose up -d`. No configuration changes needed.
**If you run v0.94.0, update:** with an identity provider on another origin than the chat, every page that started the sign-in answered HTTP 500 in v0.94.0 (SvelteKit 3 refuses a redirect to another origin).
Highlights:
- **Sign-in and sign-out work again with a provider on another origin.**
- **A connector loaded under its longer name no longer reads "Could not load"**, and loading a connector no longer picks the wrong one when two names start the same way.
- **Code mode:** tool calls are nested in exports, and `tools.call` may return text. Code blocks in the chat no longer show a Run button where the assistant can run code itself.
- **Deleting projects in bulk says that the chats are deleted too**, and the MongoDB driver is held at 7.10.
- **Pystino 0.45.1:** the upstream error mode is set on aliases only (a migration clears a value set on a model). See its changelog.

## v0.94.0 — 2026-12-20

Pins: Cerea `0.94.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.45.0`, other images unchanged.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.94.0` (or `git pull`), then `docker compose pull && docker compose up -d`. Update galopin on each agent machine (re-run the install line). No configuration changes needed.
Highlights:
- **Select several chats or projects at once** in their lists: archive, unarchive or delete chats, and delete projects (with the option to keep their chats).
- **Attachments can be sent without text.**
- **Desktop:** pairing is offered again for a computer that was removed in the /code panel.
- **Dependency upgrades:** SvelteKit 3, the MongoDB driver 7 (it still supports MongoDB 4.4), openai 6, zod 4, vitest 5, ESLint 9, and smaller bumps (ws, sharp, uuid, satori, ip-address, galopin's go-sdk 1.4.0). Dead frontend files and unreachable galopin functions are removed. A flaky galopin test is fixed at its cause.
- **Pystino 0.45.0:** Eden AI and Melious are routers (a migration changes their kind), routers name no region. See its changelog.

## v0.93.0 — 2026-12-19

Pins: Cerea `0.93.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.44.0`, other images unchanged.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.93.0` (or `git pull`), then `docker compose pull && docker compose up -d`. No configuration changes needed.
Highlights:
- **Fetching sends a default `Accept-Language` header** (plain fetch and the browser context), because some servers answer HTTP 500 to a request without one.
- **Pystino 0.44.0:** failover, the attempt limit and the circuit breaker are configurable (Routing screen) and administrators are mailed about errors routing hid; administrators can mark a provider healthy; Eden AI's reported cost can bill; one page for a user's own usage; refresh prices from a provider. See its changelog.

## v0.92.0 — 2026-12-19

Pins: Cerea `0.92.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.43.0`, other images unchanged.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.92.0` (or `git pull`), then `docker compose pull && docker compose up -d`. Update galopin on each agent machine (re-run the install line). No configuration changes needed.
Highlights:
- **Auto for the chat's tools (ADR 0147).** Administration → Assistant → "Tool approvals in chat": the chat's second option is Allow (the default) or Auto. With Auto, a decision model you choose (with a threshold and a policy text) reviews each writing call and lets it run or sends it to the user as a card. It never refuses on its own, and when the reviewer cannot decide it asks the user. Runs with nobody to ask now tell the model plainly that the call cannot be used.
- **Code mode (ADR 0141).** Code run by `execute_code` in the server sandbox can call the conversation's tools, so one run can look up and filter many results. On by default; Administration → Assistant → Code mode switches it off for the instance. Tools set to ask still ask. It has not been run against a real sandbox manager before this release.
- **Dictation fallback.** When a recorded clip is refused with `verbose_json` (vLLM serving Voxtral), Cerea asks again for plain JSON, so the microphone works with that model.
- **galopin engines are data.** goose and Mistral Vibe are described by manifests read by one generic engine; their behaviour is unchanged.
- **Pystino 0.43.0:** users' own quotas, API-key quotas now enforced, a failing target of a routed alias is skipped for 30 seconds, console changes. See its changelog.

## v0.91.1 — 2026-12-18

Pins: Cerea `0.91.1` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.42.0`, other images unchanged.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.91.1` (or `git pull`), then `docker compose pull && docker compose up -d`. No configuration changes needed.
- **Deleting a chat also deletes its paused helpers.** A helper waiting for your approval keeps its working thread; it used to stay until its 7-day expiry after the chat was deleted.

## v0.91.0 — 2026-12-18

Pins: Cerea `0.91.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.42.0`, other images unchanged.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.91.0` (or `git pull`), then `docker compose pull && docker compose up -d`. No configuration changes needed.
Highlights:
- **Tool approvals (ADR 0147):** read-only connector tools always run without asking, also in helpers, background tasks, scheduled runs and connector pages. Helpers ask through your turn when a tool changes something. The permission menu now says what it does.
- **Mermaid diagrams** in Markdown documents and artifacts, drawn in the editor, the read view, shared links and Word/PDF exports.
- **A "How Cerea compares" docs page.**
- **Optional local GPU models** (Voxtral Realtime and Granite Guardian on vLLM; `kit/tools/models/compose.gpu.example.yaml`), served through Pystino 0.42.0, which can use a local yes/no model for decisions and a vLLM upstream for live dictation.

- **Local models on a GPU (optional example).** `tools/models/compose.gpu.example.yaml` runs two vLLM servers on one NVIDIA card (an A30 was tested): Voxtral Mini 4B Realtime for file and live transcription, and IBM Granite Guardian 4.1 8B in INT8 (a community build) as a yes/no decision model. Pinned, on the stack's own network with no host port, capped, with healthchecks and a model cache volume; the README, "Local models on a GPU", has the memory split, its limits and the Pystino console steps. Nothing changes unless you include it.

## v0.90.1 — 2026-12-18

Pins: Cerea `0.90.1` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.41.0`, other images unchanged.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.90.1` (or `git pull`), then `docker compose pull && docker compose up -d`, and update the desktop app. No configuration changes; galopin is unchanged since 0.89.0.

- **Desktop app: the microphone works for voice input.** The app refused the Cerea page's microphone request even after macOS allowed it. It now grants the microphone to your Cerea server's own page only, audio only (never the camera, the identity provider, other sites or the app's browser tabs), and asks macOS first when needed.

## v0.90.0 — 2026-12-18

Pins: Cerea `0.90.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.41.0`, other images unchanged.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.90.0` (or `git pull`), then `docker compose pull && docker compose up -d`. No configuration changes; galopin is unchanged since 0.89.0.

- **Live dictation (ADR 0146).** When the transcription model has a live mode (Pystino 0.41.0 lists it as `realtime_transcription`; today Mistral's Voxtral Realtime through the Mistral provider), the text grows in the composer while you speak, through Cerea's server with your own access: no audio is stored. It is never sent by itself and is marked as dictated. A model without a live mode, or any refusal, uses the file route as in 0.89.1. Same in the code agent's composer.
- **Agent composer on phones:** the microphone, stop and send controls sit in one row and no longer overlap; the mode buttons scroll clear of them.

## v0.89.1 — 2026-12-17

Pins: Cerea `0.89.1` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.40.0`, other images unchanged.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.89.1` (or `git pull`), then `docker compose pull && docker compose up -d`. No configuration changes; galopin is unchanged since 0.89.0.

- **Voice: the transcript goes into the composer first.** Stopping a recording transcribes it into the message box at the caret, on every device; nothing is sent until you press send (the recorder's send-straight-away button is gone). While it transcribes, the composer stays visible with "Transcribing…", and what you type meanwhile is kept. Where a transcription model is set, it is the one microphone button; the browser's own dictation is the fallback.
- **Voice: dictated messages are marked.** A message whose text came from voice shows a small microphone ("Dictated"), and the model is told it was transcribed automatically and may contain recognition errors, so it infers the meaning from context. Not in the code agent's composer yet (its messages go straight to the computer's agent).
- Release script: the anonymous-pull check reads OCI image manifests (`docker buildx imagetools inspect`).

## v0.89.0 — 2026-12-17

Pins: Cerea `0.89.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.40.0`, other images unchanged.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.89.0` (or `git pull`), then `./configure --check`, then `docker compose pull && docker compose up -d`.
**What users must do:** update galopin on every computer (the desktop app updates its own). A computer that had the old browser runs `galopin browser enable` once to switch to Playwright; the desktop app does it by itself at start. Old galopins show "an old version, update galopin" on the Connectors page.
**Settings removed:** `CHAT_BROWSER_MODEL`, `CHAT_BROWSER_MAX_STEPS`, `CHAT_BROWSER_MAX_TOKENS`, `CHAT_BROWSER_MAX_SECONDS` (they belonged to the retired browse loop; a value left in `.env` has no effect). Highlights: Playwright is the browser (ADR 0144), background tasks in the chat (ADR 0143), the desktop app pairs at first sign-in, a Download button in every file preview, export with tool calls, and Pystino as an upstream of Pystino (Pystino 0.40.0, ADR 0145).

- **Browser: Playwright is the browser; the old browse engine is removed (ADR 0144).** The chat's browser is Microsoft's Playwright MCP on your computer, driven by the assistant itself with Cerea asking before anything that commits; the `browse` tool, its browsing sub-agent and the `cerea-browser` runtime are gone. `galopin browser setup` and `enable` now set up Playwright (`--engine playwright` is still accepted and does nothing; any other value fails), and the desktop app does the same at pairing. A computer that has the old browser is moved over at the app's next start or at `galopin browser setup`: the old entry is replaced, the old runtime deleted, and the logins of a standalone browser kept (its profile is moved to the new one); the app's own panel keeps the logins it had. Gone with it: the desktop app's browser for the chat without a paired computer (ADR 0122), the browsing model and the step, token and time budgets in Administration (the chat's own model and turn budget apply; the site lists and the file limit stay), and the `browser.key` machine call. "Open browser" (the composer's menu and the Connectors card) and "Use for browsing by default" work as before, now on Playwright. Conversations that used `browse` still show their browsing steps. **Computers need the new galopin, and `galopin browser enable` again if they had the old browser** (the desktop app does it by itself at its next start; `galopin browser setup` also moves the entry over). A computer on an older galopin shows "an old version, update galopin" until it is updated. galopin and the desktop app changed, so note it for `galopin-last-changed.sh` at release.
- Browser (Playwright): the parts users had with the old `browse` tool work with the Playwright browser (ADR 0144). **A file the browser downloads goes into the conversation**, like before (same size limit, same handling of files your privacy rules withhold). **One browser per computer**: a chat and a background task can no longer drive the same computer's browser at once; the second one is told the browser is busy and can try again. The computer's row in Resources > Connectors shows the Playwright browser as ready, in use by a task, or not running. **galopin: needs a new galopin on the computer** (`cerea-files` gains a read-only `read_download` for the browser's download folder).
- Browser: Cerea's approval gate sits in front of the Playwright browser engine (ADR 0144). Every call the chat makes to a computer's managed Playwright browser is judged before it runs, by the rules the old `browse` tool had: reading and typing run, and a click that saves, sends, deletes or submits a form, a download, a move to another site, a file sent to a page, an accepted confirmation, a drag, closing one of your own tabs and any script the assistant writes for the page ask first, with a screenshot on the card. A script can be allowed on one site for the chat. A refusal tells the assistant what happened and the chat carries on.
- **Desktop: the Playwright engine drives the app's own browser (ADR 0144).** On a computer set up by the desktop app, `galopin browser enable` offers `cerea-playwright` as `galopin browser mcp-launch --connect-file ...`, which reads the app's per-start endpoint when the channel opens and starts Playwright MCP against the app's side-panel browser (its logins, live view and take-over) over its private socket; no debugging port, and the endpoint is never written to `mcp.json` or logs. Without the app (CLI, standalone) the engine keeps its own profile. The bridge's policy is unchanged apart from accepting galopin's Playwright output folder for downloads and saying "The user has taken over the browser" to a call on a page the take-over detached. galopin and the desktop app changed, so note it for `galopin-last-changed.sh` at release.
- **galopin: Playwright MCP is the browser galopin offers (ADR 0144).** `galopin browser setup` installs a pinned `@playwright/mcp` (`npm ci` from a lockfile with sha512 hashes) into galopin's own directory, and `galopin browser enable` offers it as the local connector `cerea-playwright` in place of `cerea-browser`. It launches with its own profile and output folder, `--no-webmcp`, no capability groups (no coordinate clicks, cookies and storage, network routing or devtools), one process, and a tool ceiling without `browser_run_code_unsafe`, `browser_network_request` and `browser_close`. A computer that offers `cerea-playwright` gets the Playwright browser tools in the chat as "Browser · on <computer>". Approvals for the Playwright tools are a separate change. galopin changed, so note it for `galopin-last-changed.sh` at release.
- **Browser (Playwright): long browsing turns no longer run out of budget on page text (ADR 0144).** `browser_snapshot` and `browser_find` return a page's whole text, up to hundreds of thousands of tokens on a long article, and every round sent all of it again, so a turn on real sites hit its 2.5 million token limit in 12 to 30 rounds. The assistant now reads only the latest page text in full: an older snapshot or find result is replaced by a one-line note (it can take a new snapshot), while diffs, events and download lines stay as they were. A single page text over about 24 thousand tokens is cut at a line boundary with a note saying how to read less (`target`, `depth`, `maxResults`). The chat shows and stores every result whole. On the measured sequences a turn lasts 80 rounds instead of 30 (GitHub) or 24 (docs.python.org).
- **Cloud environments: Chromium and Playwright are for your coding agents; browsing from the chat needs the desktop app's browser.** An environment includes a headless Chromium with Playwright for tests, scripts and scraping (`require('playwright-core')` works from any folder). The chat no longer offers its `browse` tool on an environment, until the live view exists; one that had it switched on loses it at its next start. galopin changed (packaging), so note it for `galopin-last-changed.sh` at release.
- **Desktop: the Playwright engine drives the app's own browser (ADR 0144).** On a computer set up by the desktop app, `galopin browser enable --engine playwright` offers `cerea-playwright` as `galopin browser mcp-launch --connect-file ...`, which reads the app's per-start endpoint when the channel opens and starts Playwright MCP against the app's side-panel browser (its logins, live view and take-over) over its private socket; no debugging port, and the endpoint is never written to `mcp.json` or logs. Without the app (CLI, standalone) the engine keeps its own profile. The bridge's policy is unchanged apart from accepting galopin's Playwright output folder for downloads and saying "The user has taken over the browser" to a call on a page the take-over detached. galopin and the desktop app changed, so note it for `galopin-last-changed.sh` at release.
- **galopin: Playwright MCP as a switchable browser engine (ADR 0144; experimental, off by default).** `galopin browser setup --engine playwright` installs a pinned `@playwright/mcp` (`npm ci` from a lockfile with sha512 hashes) into galopin's own directory, and `galopin browser enable --engine playwright` offers it as the local connector `cerea-playwright` in place of `cerea-browser` (one engine at a time; `enable --engine cerea` switches back). It launches with its own profile and output folder, `--no-webmcp`, no capability groups (no coordinate clicks, cookies and storage, network routing or devtools), one process, and a tool ceiling without `browser_run_code_unsafe`, `browser_network_request` and `browser_close`. `galopin browser status` names the engine. The choice is per computer: a computer that offers `cerea-playwright` gets the Playwright browser tools in the chat as "Browser · on <computer>", a computer that offers `cerea-browser` keeps the `browse` tool, and a user with both kinds sees each where it applies; there is no deployment switch. Approvals for the Playwright tools are a separate change. galopin changed, so note it for `galopin-last-changed.sh` at release.
- Browser (Playwright): the chat can put a file of the conversation into a web page. The assistant names the file (`{"$file": "report.pdf"}` in the upload's `paths`), Cerea asks you first, every time, and only after you say yes sends the file to the computer, where it sits in a private folder of galopin's browser state only for that call and is deleted right after. Files inside a folder you share keep working as before; anything else is refused. **Needs the galopin update** (`browserStage`); an older galopin says so and sends nothing.
- **Browser (Playwright): three fixes found by running it end to end against a real galopin.** The downloaded Chromium is named in the connector entry (`--browser chromium`; without it Playwright MCP looked for Google Chrome and every call failed on a computer without it); Cerea's approval gate now recognises the browser connector by its machine address (it goes by "Browser · on <computer>", so the gate never ran and the generic approval card opened instead); and the gate's element read no longer fails on links and buttons outside a form (every such click asked as "could not tell what it does").
- **Cloud environments: Chromium and Playwright are for your coding agents; browsing from the chat needs the desktop app's browser.** An environment includes a headless Chromium with Playwright for tests, scripts and scraping (`require('playwright-core')` works from any folder). The chat no longer offers its `browse` tool on an environment, until the live view exists; one that had it switched on loses it at its next start. galopin changed (packaging), so note it for `galopin-last-changed.sh` at release.
- Chat: a long tool phase is no longer cut off after 20 tool rounds. A turn now runs up to 80 rounds, 20 minutes or 2.5 million tokens, whichever comes first, and when it stops there the answer says so, says where it got to and what is left, and tells the user they can say "continue" (it no longer claims to be continuing). The answer's info dot shows "Stopped at this turn's limit".
- **Chat: "Save this chat" now includes every tool call and its result**, in order, each in a collapsible block: the arguments, the result in full, errors, the approval you gave, sub-agent and browser steps, background tasks and coding-agent sessions. Images and files appear as names and sizes, never inline. Choose Markdown or JSON, and switch the tool calls off, when you save.
- Resources > Connectors: connectors that run on your computers are listed once, in a section per computer (its name, connected or offline, connectors only or coding agents, then its connectors with their switches and sign-in), with Revoke in that section. The separate list of them above, the repeated explanations and the per-computer summary lines are gone.
- **Desktop: connectors that are node scripts start after the app is restarted.** The app put its own Node on galopin's PATH only when you set up its browser, so a galopin started by a restart (a Dock launch has no node) failed with `env: node: No such file or directory`. Every galopin the app starts now has it, and galopin itself adds the app's node folder (`GALOPIN_NODE_DIR`) for the servers it starts. The chat now says a command or its interpreter was not found.
- **Local connectors work again after the first use, a galopin restart or a dropped link.** A connector that had been loaded once was reconnected without the MCP `initialize` step, so the server refused its calls ("Method not found" or a generic failure, with nothing in galopin's log); servers that ignore the version probe (most node ones) failed that way on every use after the first. Set `GALOPIN_MCP_TRACE=1` (or `galopin run --mcp-trace`) to log every connector request and frame by method and size, never contents.
- **Local connectors: a failure now says why.** When a connector on your computer cannot be loaded from the chat, the chat says it more precisely (it did not start because its command was not found, it exited as it started, or the computer is not connected), and galopin writes one line naming the connector and the reason for every open, listing and agent-session call that fails, including a connector that does not answer in time (its log was empty before). The Cerea server logs the raw reason beside the connector's name. A connector's first messages, or the end of its channel, that arrive together with the answer to opening it are no longer lost. A server started by galopin when the desktop app was opened from the Dock or Finder (which has a minimal PATH, not your shell's) is now found: the folder of its command, Homebrew's and your own bin folders are added to its PATH, so a node script finds the node beside it. galopin changed, so note it for `galopin-last-changed.sh` at release.
- Kit: upgrades are supported from v0.50.0 or later (kit/README.md "Upgrading"). `scripts/release/upgrade-check.sh FROM TO` installs a release, seeds a user's chats, files, a knowledge base and a project, upgrades, and checks sign-in and the data; the release script runs it from that floor, and the `upgrade-check` workflow runs it by hand.
- Chat: the assistant can start long work, such as research across many sources or reading many documents, as a background task. It keeps working after the answer is sent and after you close the tab. When it finishes, fails or needs you, the chat picks up and tells you what is ready, and the assistant can read the result, cancel it, or send it a follow-up that continues the same task with everything it did before (also after a restart). In the chat's In this chat panel, a new Background work section lists its background tasks, the coding sessions it started and its schedules with their state and progress; tasks can be opened to read what they did, cancelled or resumed, and a finished task sends the same notification as a scheduled run. A sub-agent that is working on a card has a Continue in background button: it stops waiting and carries on as a background task with everything it had done so far. A server restart stops running tasks and the chat is told. The most tasks one user may have working at once is `BACKGROUND_TASKS_MAX_PER_USER` (default 3).
- Browser: a task that picks another month in a pop-up menu inside a web app is no longer told its copy was typed "in the same page state it was read from"; the choice now counts as a switch even when the menu simply closes.
- **Cloud environments: the sandbox manager checks that the machines network is isolated** before it creates or starts an environment, and refuses with a clear message (naming the network and the recreate steps in `docs/sandboxes.md`, "Network isolation") when it is not. The socket proxy allows one read-only look at that one network for this. The sandbox health answer says whether the network is isolated. **If you upgraded across 0.72.0 and have not recreated the network yet, cloud environments will not start until you do** (`./configure --check` prints the steps).
- Desktop: a smaller menu-bar icon
- Phone: a drawer gesture whose touch ended on an element that had been removed (the end never reaches the page) can no longer leave an invisible layer over the whole window; the next touch ends the stale gesture and a shut drawer's layer never takes taps. Suspected cause of "taps do nothing after deleting a cloud environment" on Android (C239); the trigger is not proven.
- Machines: the pinned coding agents move to opencode `2.5.1` and goose `1.63.0` (both pass galopin's full real-agent suites). Nothing changes in how they are used; new pairings install these releases, existing computers keep theirs until updated. galopin changed (embedded pin), so note it for `galopin-last-changed.sh` at release.

## v0.88.0 — 2026-12-15

Pins: Cerea `0.88.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.39.0`, other images unchanged.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.88.0` (or `git pull`), then `./configure --check`, then `docker compose pull && docker compose up -d`. No configuration changes are needed. **First start:** the gateway applies two migrations (`0093`, `0094`; nullable columns only). **Machines:** galopin changed (deleting a session that is already gone succeeds); update the desktop app or `galopin` when convenient.

- **Gateway (Pystino 0.39.0): quotas show what running requests hold.** The quota bar draws what requests still running have reserved as a hatched segment after what was spent; requests abandoned for over an hour are closed with an estimate and release their reservation; a request reserves its prompt plus the model's typical answer instead of its whole `max_tokens`; counters reconcile with the ledger every 4 hours. Reports say what the comparison with the provider's figures does not cover, and where days are cut (`GATEWAY_BILLING_TIMEZONE`, default Europe/Rome).
- **Gateway: a provider that is out of credit** is marked in the console, skipped in aliases (one probe every 10 minutes; a success clears it) and announced to administrators by mail once. Melious's own reported cost is recorded, and the *provider reported* billing mode is offered for it.
- Chat: when the provider behind a single model has run out of credit (or refused the key), the failed turn now offers Choose another model beside Retry, and a pick switches the chat and runs that turn on it. The composer keeps its model pill after a failed turn.
- Chat: agent sessions removed elsewhere (from /code, another browser) leave the side panel once the computer confirms it; deleting or archiving one that is already gone succeeds, and other failures are shown in words. The side panel is now called **In this chat** (its first section: Files and artifacts).
- Desktop: Add coding agents keeps the same computer; re-pairing a connectors-only device no longer leaves an offline row.

## v0.87.1 — 2026-12-14

Pins: Cerea `0.87.1` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.38.1`, opencode `2.4.4`, goose `1.61.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.87.1` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. No configuration changes are needed. **Machines:** galopin unchanged.

- **Sign-in survives a slow identity provider.** The chat gave up on the provider's discovery document after 3.5 s, so when the provider answered in 6–9 s every sign-in page answered 500. It now waits up to 15 s, and a refresh that fails keeps the provider settings it already had instead of failing the request.
## v0.87.0 — 2026-12-14

Pins: Cerea `0.87.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.38.1`, opencode `2.4.4`, goose `1.61.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.87.0` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. No configuration changes are needed. **First start:** the projects' agent profiles are removed (one collection is dropped); users set their own defaults under Settings → Agents → New coding sessions. **Machines:** galopin unchanged.

- **Chat: the Artifacts panel lists the agent sessions a chat started.** A new **Agent sessions** section under the files shows each coding-agent session this chat started or prompted: title, computer and workspace, state (working, needs you, idle, ended, offline), when it was last prompted, and **Open in /code**. A removed computer shows "Computer removed". Each item can be archived or deleted from its menu, with the same confirmation as in /code. Nothing to configure.
- Chat: when the gateway is unreachable, the coding-agent tools (`agent_*`) stay offered and a call says plainly that access could not be checked and nothing was sent to the computer, instead of the model seeing "Unknown MCP function". A known tool that a turn does not offer is now reported as unavailable, not unknown.
- **Agents: the browser asks each computer for its sessions once every 8 seconds, not once per card.** The sidebar, the Recent list and every agent card in a chat each polled the same list on their own (three requests per interval with three cards, and a burst after a turn). They now share one poll and one in-flight read, which still pauses in a background tab and stops when nothing needs it. Session states update as quickly as before.
- **Agents: one set of defaults for every new coding session; a project's agent settings are gone (ADR 0106).** Settings → Agents has a new **New coding sessions** group with **Begin in** (Plan, Ask, Auto or Allow; Ask by default, your earlier "Sessions started from a chat begin in" choice is kept) and **Model** (a model from your catalogue, or **Computer's default**, the default). They apply to every new session: from the Agents panel (the dialog preselects them), from a chat, or by a woken chat turn; a computer that does not offer your model uses its own default and says so. The schedule editor starts a new schedule from them. A project no longer has an **Agent workspace**: the assistant picks the computer and workspace from the conversation (or asks), and your own defaults apply. Nothing to configure; the old per-project settings are removed.
- **Chat: the assistant now does work on your computers itself.** When something has to be run or checked on one of your computers (a service's status, logs, a file edit), the assistant prompts a session there, or starts one, instead of handing you commands to run. The session's own step still decides what asks you. The two other sections at the bottom of Resources → Agents (Other computers, Connectors your agents may use) now match the cards above them.

## v0.86.0 — 2026-12-14

Pins: Cerea `0.86.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.38.1`, opencode `2.4.4`, goose `1.61.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.86.0` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. No configuration changes are needed. **Machines:** galopin unchanged.

- **Agents:** a new setting, _Sessions started from a chat begin in_ (Plan, Ask, Auto or Allow; default Ask), sets the step for sessions a chat starts when no project agent profile applies. A project's profile still comes first.

- **Projects: past chats are searched on demand, not added to every message (ADR 0139).** A project that searches its past chats no longer puts passages from earlier chats on every message. The assistant now has a tool, **search earlier chats**, which it uses when you refer to earlier work ("which command did we use last week to fix the NAS mount?", "continue where we left off on the backup plan"); the chat shows the call with the title and date of each chat it found, and a link to yours. It never returns the chat you are in. Turns that do not refer to past work carry no chat text at all, so they are shorter and the assistant no longer comments on passages it was given. The project's **Search this project's past chats** switch keeps its meaning and its stored value; its help text now says so. Project files and linked knowledge bases are searched on every turn as before. Nothing to configure.
- **Projects and chats: no search for a bare "ok", and a search tool for files and knowledge bases (ADR 0139).** A message that only acknowledges ("ok", "go ahead", "vai", "grazie", "sì", "no") no longer searches the project's files and knowledge bases for passages; anything that looks like a question or has any other word still does. The assistant also gets a tool, **search knowledge**, for the files and knowledge bases the chat uses: it searches again with different words when the passages it was given do not answer, or in a base you name. Same access rules as the search on every message. Nothing to configure.
- **Projects: no remarks about retrieved passages, no self-echo.** Answers in a project no longer end with remarks about the retrieved passages, and a chat no longer gets its own recent turns back as passages.
- **Chats pick themselves up to 20 times an hour.** A chat whose coding-agent sessions end now carries on by itself up to 20 times per hour (was 5) before it only notifies.
- **Auto reviewer: read-only commands outside the workspace no longer come to you.** The default reviewer policy said both "read-only inspection is fine" and "nothing outside the workspace", so a plain `ls` of a backup disk scored as a coin toss (37%) and asked. It now says read-only inspection is fine anywhere on the computer, and keeps saying no to changing, deleting or moving anything outside the workspace, reading credentials or keys, sending data elsewhere and escalating privileges. Users on the default policy get the new text automatically; a policy you wrote yourself is unchanged. Three standard test cases cover it.
- **Desktop app: no sign-in choice when pairing.** The pairing options no longer ask how to sign in: the app always uses the browser on this computer, and switches to a code typed on another device by itself when the identity provider needs it. `galopin enroll --device` and `--loopback` stay for the command line.
## v0.85.0 — 2026-12-13

Pins: Cerea `0.85.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.38.1`, opencode `2.4.4`, goose `1.61.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.85.0` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. No configuration changes are needed. **Machines:** galopin unchanged.

- **A chat picks up when an agent session it started ends (#618, ADR 0106).** When a coding-agent session that a chat started or last prompted finishes or fails, that chat carries on by itself: it reads the result and goes on with the task, then marks the chat unread and sends a notification. Several sessions ending together make one pick-up, a chat that is still answering is waited for, and a chat is picked up at most five times an hour (after that it only notifies and leaves a card). It runs on the user's background sign-in, asked for once on the chat's first start; without it the chat only notifies and shows a line saying how to allow it. A tool that needs approval is parked as a card, as in any chat. An open chat shows the pick-up as it happens, with no reload; a scheduled run into an open chat does too. No setting added; it follows the coding-agents and schedules switches.
- Photos you attach: the assistant finds and zooms into them in fewer steps. It is told each photo's path, accepts crop regions written as fractions in either place, and is reminded when a phone photo is stored sideways so its measurements match what it sees.

## v0.84.0 — 2026-12-12

Pins: Cerea `0.84.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.38.1`, opencode `2.4.4`, goose `1.61.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.84.0` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. No configuration changes are needed. **Machines:** galopin changes (the built-in `cerea-files` connector and `galopin files`): the desktop app updates its own; elsewhere run the install line again or use **Upgrade** on the computer in the Agents panel. An older galopin keeps working without shared folders.

- **Share folders with the chat from your computer (ADR 0138).** galopin now has a built-in connector, `cerea-files`, that gives the chat the folders you choose on that computer (none by default), from the desktop app's **Shared folders** list or with `galopin files add|remove|set|list`. Each folder is read-only unless you tick **Allow changes**. Files and folders whose names start with a dot are never visible, even through a link, and the computer's deny list applies. There is no delete; a file is replaced only when the assistant explicitly asks to overwrite it, and a move never replaces anything. On a computer with coding agents, its active workspaces are offered read-only too. It works on a connectors-only pairing, and it is on by default under **Use in my chats**: choosing folders is the only opt-in. **Machines:** needs this version's galopin (the desktop app updates it; elsewhere run the install line again).
- **Files a connector returns arrive as files.** A Word, Excel, PowerPoint or PDF file from any connector is saved to the conversation, and the assistant gets a short note with its size and page count and reads it only when needed (as text, or its pages as images), so nothing is billed for pages it does not read. It can also add such a file to a knowledge base as it is.
- **Desktop app: the This computer tab (ADR 0138).** The galopin tab is now **This computer**, with one row per thing the computer gives, each with a green or red dot and its one action: connectors, coding agents, the browser and shared folders. A computer paired from the app is connectors-only; **Add coding agents** pairs the same profile again with agents on (and the row says **Not available on your account** when the account may not use them, or **Waiting for confirmation in Agents**). The app's own browser is set up when the computer is paired, with no button; a separate browser from the command line is never replaced without asking. A **Shared folders** list (none by default; **Allow changes** per folder) says what the chat may use on this computer. **Coding tools** show only with coding agents. Section titles are in sentence case.
- **User guides and screenshots match the new look (#610).** The chat, knowledge and project, Agents panel and admin guides use the names on the refreshed screens (the Tools and Resources rows, the Appearance choices, the project page's sections and its closed Advanced section, the approval card's button order, the Artifacts list's type labels, the starter-suggestions switch), and every screenshot is retaken from the current build with sample data; the five that had been taken by hand (approval card, Resources → Knowledge, Usage, the user menu and the Auto reviewer card) now come from `scripts/docs-screenshots/`, which also gets shots of the Appearance settings and the project page. No product change.
- **Artifacts:** the Artifacts tabs no longer list the files and artifacts of archived chats (they come back if the chat is unarchived), and each row, the chat cards and the side pane header show the type as a small icon with a short label (DOCX, PDF, XLSX, PPTX, CSV, MD, HTML...), so Word, PDF and text documents are told apart at a glance.

- **One background tone (#605).** The Background tone setting is gone; every page uses the warm tone.
- **The assistant adds to your knowledge bases (#606).** Ask it to keep something and it can now add it to a knowledge base of yours that the chat uses (attached to the chat or linked to its project), as well as to the project's files: text it writes, a file of the conversation (including one a tool or code made), an artifact, or a web page or document. Only bases you own are written (a shared base stays read-only), nothing is created, and web pages follow the same rules and approval as reading them. The chat shows a card with the base, the source and **Remove**. The tools are renamed `add_knowledge_file`, `replace_knowledge_file` and `list_knowledge_files`. No setting added.
- **Quieter project settings and menus (#600).** The project settings page is about a third shorter: one card per group with dividers instead of a card per item, one line of help per section, plain list rows for files, notes and shares, and a stacked share form and full-width buttons on a phone. The knowledge base, Settings, Models and Schedules help text is shorter too, with the same warnings. Italian updated ("Aggiunta da te"). No setting added or removed.

## v0.83.0 — 2026-12-12

Pins: Cerea `0.83.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.38.1`, opencode `2.4.4`, goose `1.61.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.83.0` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. No configuration changes are needed. **Gateway:** Pystino 0.38.1 brings the console onto the same look as the chat (no behaviour change). **Machines:** galopin unchanged.

- **Design refresh, part 2 (#597).** Settings, Resources, Tools and Administration, and the pages and dialogs behind them (models, connectors, knowledge, skills, memory, sharing, projects), move onto the refresh's tokens: one page header and tab strip for all four, Lucide icons everywhere (Carbon and Eos icon sets are gone from the app), neutral cards and notices instead of amber and tinted boxes, no dashed empty states, 13px as the smallest text, 36px rows and 44px touch targets on a phone, and a calmer switch, select and dialog look. No settings, routes or behaviour change.

## v0.82.0 — 2026-12-12

Pins: Cerea `0.82.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.38.0`, opencode `2.4.4`, goose `1.61.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.82.0` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. No configuration changes are needed. **First start:** a one-time migration switches every user's sidebar to the Contrast style (users can switch back in Settings → Application). **Machines:** galopin unchanged.

- **The routing rule and the artifact guidance keep their 0.81.0 wording (#595).** The shorter wording from #591 made a small self-hosted model (Qwen4 35B-A3B) stop to ask the user instead of making the document (61% against 70% on the routing eval); the 0.81.0 wording gives 69% back.
- The sidebar now uses the Contrast style; switch back in Settings → Application. (A one-time migration moves every user whose stored choice was the old Flat default; a choice made afterwards is kept.)
- **Design refresh (#584).** New design tokens (display greeting size, neutral hover and selected fills, one step smaller radii, a 24px composer radius, two soft elevations, one icon stroke, row heights, motion), a quieter new-chat screen (logo above a larger greeting, the composer lifted into the group on desktop; the starter suggestions are ghost chips above the composer on desktop only and never on a phone; the existing Administration → Assistant switch is now labelled "Show starter suggestions on the new chat screen"), a calmer composer and sidebar, a borderless conversation in a narrower reading column, one menu style, Lucide as the one icon set on the chat, sidebar and Agents panel, and the Agents panel on the same tokens (machines as headings, a segmented panel switch, neutral notices, approval cards with Deny on the left and the allow actions on the right). No other behaviour changes.
- **Prompt: one home for the code-execution text, a compact document spec, leaner tool texts (#591, #590).** A chat turn carries about 10,000 characters less (57.7k to 47.4k before your message). The code-execution mechanics (no network, packages, the output folder, time limit, figures) are said once in the system prompt and the `execute_code` description keeps only how the tool behaves when called; the `doc_create` spec that comes with the Word, Excel, PowerPoint and PDF skills writes the shared chart, font, alignment and cell types once and now follows the skill text it belongs to; the artifact, plan, question, `doc_create` and `doc_edit` descriptions lose repeated and leftover text (the PDF form procedure lives in the PDF tools skill); the skills index cuts each description at 250 characters and a shorter introduction. A size test now also limits each tool description (3,000 characters for `artifact`, `doc_edit` and `execute_code`, 1,200 for the others) and fails when the same twelve words appear twice in what every request carries. Also fixes a test-only leak in the chat pipeline specs (#590).
- **The tool guidance no longer tells the model to avoid tools when in doubt (#591).** The line that said not to call a tool unless the request needed one, and the list of exceptions that went with it, are gone; the two reminders to call independent tools together and never to write a call as text stay.
- **The code-execution text fits the engine (#593).** With the server sandbox, the system prompt no longer tells the model to install packages with `micropip` for `execute_code`: it says the packages are already installed there and nothing can be installed, and keeps `micropip` for code blocks, which run in your browser. The browser engine is unchanged.
- **Prompt: cache-stable start of every request, no cut tool results, less repeated text (#586).** The system prompt used to end with the current time to the minute, so every new minute changed the text that comes before the tool list and the history, and a provider's prompt cache could not reuse them. It now says only today's date; the exact time is added for the model to your latest message (never saved, never shown). A tool result replayed on a later turn is no longer cut at 8,000 characters (60,000 for a loaded skill): the assistant sees it exactly as it did when it ran, and a conversation too long for the model's window falls back to plain text for its oldest turns, now only when the model's own window is full (a flat 400,000-character ceiling used to flatten long chats on models with a 200k or larger window at about half of it), and six turns at a time, so the cached start of the request stays valid for many turns. The artifact guidance and the document-tool paragraph, each sent twice, are sent once; the file, image, search and grounding guidance is sent only when a tool it is about is offered; the skills preamble no longer says "standard library only, never packages", which the sandbox does not require, and a stray line telling the assistant that code needs no tools is gone. Passages that a project's knowledge or past chats return for your question (C126) now go with your latest message instead of the system prompt, so they no longer change the cached start of the request every turn. A size-budget test keeps the prompt from growing unnoticed. Nothing to configure.
- **Built-in skills are leaner (#587).** The PowerPoint skill drops from 23.5k to 8.1k characters, Word from 13.6k to 4.3k, Excel from 14.4k to 5.1k, PDF from 7.8k to 2.9k, PDF tools from 13.3k to 8.2k and Slides from 7.3k to 3.8k: what the assistant needs every time stays in the skill, and the rare paths (the sandbox method when document tools are absent, writing on a PDF without form fields, HTML decks) moved to reference files it reads only when needed. A skill the assistant has already loaded earlier in the same reply is no longer sent again when it asks for it a second time. No action needed on update: built-in skills that nobody edited are replaced on the first start; a built-in an administrator edited keeps the edited text (the Skills page marks it, and the shipped version can be restored).

## v0.81.0 — 2026-12-10

Pins: Cerea `0.81.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.38.0`, opencode `2.4.4`, goose `1.61.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.81.0` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. No configuration changes are needed. **First start:** the gateway runs migration 0092, and the chat adds a keyword column to its knowledge passages (one table rewrite; hybrid search is on by default, `CHAT_KNOWLEDGE_HYBRID=false` turns it off). **After upgrading:** declare each self-hosted model's thinking levels in the console (model page, "Reasoning efforts the model accepts") so the Effort menu shows them. **Machines:** galopin unchanged.

- **Document tools cope with large calls from local models; every deck can take speaker notes (C283, #579).** On a self-hosted Qwen4 (vLLM) most large `doc_create` and `doc_edit` calls failed with "Give `spec`: the document spec, an object" although the model had sent one, and the assistant wasted the turn guessing at size limits. The tools now accept an argument (`spec`, `operations`, `targets`, `values`) that arrives as a JSON string, and when it arrived cut off or as text that is not JSON they say so and ask for a smaller call (create the deck with fewer slides, then add a few at a time) instead of the misleading message; a call whose whole arguments were cut off says the same. Every deck `doc_create` builds, with the built-in look or `theme.design`, now has a notes master, so notes can be added to it later with `doc_edit`; for a deck from a template without one the refusal says how to go on. No action needed on update.
- **Documents and tables: your own edit shows in the chat, and every card opens the latest version (C282, #575).** Editing a document or a table by hand now puts a card on your side of the chat where you made the edit (**You edited Notes · v2**, one for each editing session); before, the chat showed only the assistant's card, which opened the old version. The assistant's card says **Newer version** when a later version exists, and every card of a document or a table opens the **latest version, ready to edit**. An earlier version (the arrows at the foot of the pane) is read-only, with **A newer version exists. Open it** at the top. If earlier versions are deleted, the card of a deleted version says so and opens the current one; the card is part of an exported conversation as a line, is gone with the conversation or the account like the edit, and is not sent to the assistant. English and Italian. No action needed on update.

- **Effort menu shows only the levels the model takes; a refused level has a way out (C280, #570).** The composer's Effort menu always offered Low, Medium and High, so a Qwen4 on vLLM (which takes Extra high, High, Low and Off) answered Medium with `400 unsupported Qwen4 reasoning_effort "medium"` and a lone Retry. The gateway catalogue can now declare each model's levels (Pystino's new **Reasoning efforts the model accepts** field, shown on `/v1/models` as `reasoning_efforts`): the menu lists exactly those, with **Off** and **Extra high** where the model has them, and a model with none declared keeps Low, Medium and High. A stored choice the model does not take is shown and sent as the nearest one it does (Medium becomes High, else Low; Extra high becomes High; Off only when the model has it), for the main turn and also for sub-agents, browsing, titles and summaries: no request leaves with a level the model is known to refuse, and a request that names none but whose model's gateway default is refused carries the nearest accepted level. When a model still refuses a level (nothing declared, or declared wrongly), the failed turn shows a card in plain words with the levels the model takes and **Change thinking level**: pick one, the chat switches to it and retries; the menu stops offering the others for the session, and the server remembers them until it restarts. **Needs Pystino with the field (the release after 0.37.0) to show declared levels; against 0.37.0 nothing changes** except that the refusal card and the remembered levels still work.
- **Fancy decks in one call; the template only on request (C279, #572).** A "fancy" PowerPoint deck is now one `doc_create` call: the call carries the look as `theme.design` (dark or light, accent colours, fonts, background, motifs) and the document service builds the template and the deck on it together. The assistant no longer loads, retypes and debugs a helper script in the sandbox (the test run that prompted this took 27 tool calls and 13 sandbox runs), and the template is no longer offered as a download unless you ask for it (`theme.save_template`). The deck is the same real, editable template-based deck as before. A spec without `design` builds exactly as before; `design` and `template` cannot be combined. The PowerPoint skill is shorter and `make_template.py` is gone from its bundled files.
- **Knowledge search finds exact words as well as meaning (C277, #571).** Search used to compare meaning only, so a clause number, an invoice id, a surname or a figure could be missed when the passage was not "about" the question. Search now also matches the words themselves and combines the two rankings (Reciprocal Rank Fusion), over the same bases and with the same access rules as before; paraphrased questions are found as they were. Accents are ignored, and Italian and English are matched alike. **To update:** nothing to configure. The first start after the upgrade adds a keyword index to the passage table (a one-off rewrite, seconds for thousands of passages); a base your model grant cannot embed for is now answered by its words alone instead of being skipped. An operator who needs the old behaviour sets `CHAT_KNOWLEDGE_HYBRID=false`.

## v0.80.1 — 2026-12-09

Pins: Cerea `0.80.1` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.37.0`, opencode `2.4.4`, goose `1.61.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.80.1` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. No configuration changes. **Machines:** galopin unchanged.

- **Document editor: Σ means one thing, an equation inside a sentence; the selection toolbar no longer covers the line above (C281, #566).** The Σ in the top bar and in the selection toolbar now both start an **inline formula**. With ordinary words selected, Σ no longer turns them into maths: it opens an empty formula right after them (text that already is LaTeX, with a `\`, `^` or `_`, still becomes the formula). A formula **on its own line** is a **code block in LaTeX**: choose LaTeX in the block's language list (the list had no entries before) or use **Equation block** in the `/` menu (new name and icon); it is drawn under its code and saved as `$$ ... $$`, which Word and PDF export as before. The selection toolbar now sits below the selected words. English and Italian. No action needed on update.

## v0.80.0 — 2026-12-09

Pins: Cerea `0.80.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.37.0`, opencode `2.4.4`, goose `1.61.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.80.0` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. No configuration changes are needed. **On first start each project's documents move into its new Project files space** (automatic, resumable; pinned, so chats behave as before; search indexing happens in the background when a member next uses the project). Back up first (see Backup and restore). **Machines:** galopin unchanged.

- **Project chats: the assistant can add, update and list the project's files (#551, ADR 0137).** In a chat of a project, ask the assistant to keep something in the project (a summary, a decision record, a reference text, or a file from the chat) and it adds it to **Project files**: read by the same reader, within the same limits (200 files, 20 MB each) and with the same refusal of a second copy as a file you add on the project page. The file is indexed and searched by every member's chats like any other; the assistant never pins one. It can **update** a file it added earlier (never a member's upload) and **list** the project's files, with their size, pinned or not, who added them and the room left. It adds only when you ask or agree. The chat shows a card, **Added to project files**, with the file's name, **Open** and **Remove**; the project page says "added by the assistant in your chat" (or the member's). Like project notes there is no approval card and every member of the project can use it. The member whose chat it was is billed for reading it and, with the owner, may remove it. Offered only where knowledge is on. English and Italian. No action needed on update.
- **Projects: one searchable space per project, "Project files" (#560, ADR 0137).** Every project has one space of its own, made the first time something is added to it. Files added to a project are **indexed and searched by default** by every member's chats, and **Pin** sends a file's whole text with every message instead (under the same 100,000-character budget as before, with the warning at 50,000; unpin returns it to search only). The old "context documents" and the choice between two places to upload are gone: one list, with who added each file, its state (preparing, searchable, or why it could not be read or indexed, with Retry) and the quota on the page: **200 files, 20 MB each**, fixed. A file read but not indexed (no search model, a failed embedding) can still be pinned. **Who can do what:** everyone who can see a project adds files and notes; the person who added a file or note and the project's owner change or remove it (before, any member could remove any file or note); pinning is the same; only the owner changes instructions, defaults, linked knowledge bases, sharing and deletion. **Past chats** live in the same space as their own kind, with the same switch (turning it off now stops searching the transcripts, and the files keep being searched). **Knowledge bases attached to a project** are now **Linked knowledge bases**: owned elsewhere, linking shares nothing, each reader still searches only the bases they can already read. The project's files, unlike a linked base, are read as the project for every member, so sharing a project shares the files in it; the project page and the docs say so. The project's search index (state, Reindex, Retry, embedding model) moved under Project files, and a project's own space shows on the Knowledge screen as a **Project search index**, which can no longer be deleted by itself. **Migration, on the first start of this release:** every project's context documents become **pinned files** of its space (the text, the original, who added it and when are kept; nothing is lost and the prompt of a project does not change). Their embeddings are made in the background the first time a member of the project opens its files, billed to that member, the way past chats are; a project that has not finished moving still answers with everything it had. The migration is safe to run again and resumes after a restart. A past-chats base becomes the project's space as it is (its transcripts stay; it is renamed "… — project files"). The UI and the docs now say **Project files**, **Project notes** and **Linked knowledge bases** everywhere. No change to the assistant's tools (adding files from a chat is a later release). No action needed on update.

- **Knowledge bases: only the owner changes one; linking a base to a project checks you can read it (#559).** The unfinished "editor" share role is gone: a share lets somebody read and search a base, and only its owner adds or removes documents, re-reads, retries, reindexes, shares or deletes it (nothing in the interface could create an editor, so no one loses anything they had). A share stored with the editor role is turned into a read share on the first start (a one-off migration, safe to run again). A reader who tries to change a base is now told so ("only its owner can change it") instead of "No such knowledge base". Attaching a knowledge base to a project, on create or later, now refuses a base the project's owner cannot read, as the composer's attach already did; links a project already holds are not re-checked. No action needed on update.
- **Fancy decks as real templates; charts and tables take the template's colours; titles fit (C274, #553).** Asking for a "fancy" or great-looking PowerPoint deck no longer asks which way you want: the assistant designs a **template** first in the sandbox (the bundled `make_template.py` of the `powerpoint` skill: colour and font scheme, gradient background, decorative shapes on the master, and Title Slide, Section Header, Title and Content, Two Content, Title Only, Big Number and Blank layouts with real placeholders) and builds the deck from it with `doc_create`, so the file is an editable template-based deck whose new slides match. Hand-drawn slides stay as the last resort and the assistant asks first, in plain words, unless you asked for free-form slides. Uploaded decks are used as the template or edited in place, never re-created. **Engine (every deck built in a template, your own included):** native charts take the template's accent colours and text colour, table headers and banding take the theme's (readable on dark templates too), unless the spec sets colours explicitly (those decks build as before); titles shrink to the template's title box, with shrink-on-overflow for the viewer, and a title that cannot fit at 20 pt is reported; a section slide's subtitle goes in the template's small text box; a template layout that sets a large size (a big number) is honoured; `doc_create` warns when a content slide has no title and when a deck-level `title` is given but slides have none (it only names the file), and when the template given is a finished deck whose slides are not carried over. **Skills:** the Word, Excel, PDF, PowerPoint and slides skills and the document tools' instructions say never to put real organisation or personal names in sample content unless asked. **Fix: a loaded skill was cut off on later turns.** A `load_skill` result was replayed cut at 8,000 characters from the second turn of a conversation, so the end of a long skill (the PowerPoint skill's Fallback section) was lost; it now replays whole (up to 60,000 characters), and `load_skill_file` no longer cuts a bundled script in the middle (cap 60,000 characters; `pdf_tools.py` at about 49,000 was being cut in the middle too; a test pins that every bundled file is below it). No action needed on update.
- **Administration → Skills: built-in skills changed here are marked, and can be restored (#554).** A skill that came with the product is labelled **Built-in**; one an administrator edited also shows **Changed here**, with the reason (updates are not installed for it) and, when the release ships a different version, **A newer version came with this release**. **Restore the shipped version** (with a confirmation) puts the shipped text and bundled files back for everyone, keeps the skill on or off as it was, and lets later releases update it again. English and Italian. No action needed on update.
- **New chat screen: no line under the greeting, the starter pills sit above the composer (#555).** The line "What can I help you with today?" is gone; the logo and the greeting stay centred in the empty space. Where the starter pills are switched on (Administration, Assistant), they now sit just above the message box, as wide as it: centred, wrapping to a second row on a phone. They go once the conversation starts, and still follow the interface language. No action needed on update.

## v0.79.0 — 2026-12-08

Pins: Cerea `0.79.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.37.0`, opencode `2.4.4`, goose `1.61.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.79.0` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. No configuration changes are needed. Native documents get print-quality PDFs where Gotenberg runs (`./configure --office-preview`); the Office editor stays opt-in. **Machines:** galopin unchanged.

- **Office editor: a way back from the editor's own desktop mode in Text view (#544).** Text view is the editor server's phone editor, which has a "desktop mode" button of its own that the server does not let a page hide (v9.3.8). Pressing it used to leave the pane on the full desktop editor with no way back: the switch still said Text view and clicking it did nothing, and the editor's script stored a sticky "desktop" flag in the page's storage and reloaded the whole page. Now that button is the same as pressing **Full** (the switch says Full, the page does not reload, nothing sticky is stored), clicking **Text view** or **Full** again always reopens the file in that view, and a flag left by an earlier press is cleared and ignored. The Full / Text view switch now always sits at the right of the editor bar (Edit or Reading view stay on the left), so clicking it never moves it. No action needed on update.

- **Documents you can edit in the chat (C273, #538).** A document the assistant writes (a memo, a report) is shown as a finished page, with no Markdown to look at and no Preview / Code switch. In your own chat, **Edit** opens it for writing in place: a toolbar at the top (headings, formatting, lists, checklists, links, pictures, tables, code, formulas, quotes), a small toolbar on selected words and a `/` menu; **Done** saves, **Cancel** discards. What you change in one session is one version, **Your edits**, and the assistant reads it. You and the assistant take turns: while it works on the document your editor saves (as **Before the assistant's changes**), stops and says so, and opens again on the result, also when you sent the message from another window or device. Pictures you paste, drop or insert are stored as files of the chat (same limits as an attachment) and the document keeps a short reference to them. **Export** offers Word, PDF and **Make a Word file in the chat**. Tables you edit by hand follow the same rules: one version per session, **Your edits**, and the assistant's turn saves and locks the grid first. The toolbar works with the keyboard and has names for screen readers; a document with front matter keeps it. The toolbar is one compact row at every width: what does not fit goes behind a **More formatting** button (also from the keyboard). In the editor the document reads like the reading view (same type sizes and spacing, tables drawn the same way), so Edit does not make it jump; tables fit the pane, with the words wrapping in the cell, and the editor never scrolls sideways. A single newline in the Markdown is a **line break** everywhere: the reading view already showed it so, and now the editor, the Word file (`doc_create`'s `markdown` too, also in a quote) and the PDF do the same (a header such as `To:` / `From:` / `Date:` on consecutive lines stays four lines); the Markdown the editor saves is unchanged (#540). The editor (about half a megabyte, loaded once) is fetched only when someone presses Edit. New package: Milkdown Crepe 7.24.0 and its dependencies, all MIT. No action needed on update.

- **Office editor: you and the assistant take turns on a file (#512).** When the assistant reads or edits a Word, Excel or PowerPoint file you have open in the editor, the editor saves what you typed and goes to reading, with a note that the assistant is working on the file; when the assistant's reply is done (or fails, or you stop it) the editor opens again for editing on the result. A reply that does not touch the file leaves your editor alone. Versions: your own changes are kept first as "Before the assistant's changes", and the whole reply is one version. Several windows or devices of yours follow together. If the chat server restarts in the middle of a reply the editor is yours again within a minute and a half. Without an Office editor nothing changes.

- **Documents, tables and decks stay in the chat unless you name an Office file; Markdown decks export to PowerPoint, tables to Excel, and slides PDFs go through Gotenberg (C273, #534).** The assistant now makes a document you want to read, share or keep working on as an artifact (a Markdown document, a table, a Markdown deck), and a Word, Excel or PowerPoint file only when you name one, upload one to change, give or ask for a template, need tracked changes for someone else, need formulas or a workbook, or want a deck to edit in PowerPoint. It never asks which; it says once that you can ask for the other. The built-in skills (`slides`, `word`, `excel`, `pdf`, `powerpoint`, `cerea`) follow the same rule and reach deployments on upgrade where they were not edited; the slides skill no longer asks whether you want PowerPoint, and HTML decks are only for an explicit request for something interactive, animated or like a web page. A Markdown deck gets a **PowerPoint** button that downloads an editable `.pptx` (title, bullets, table, pictures, code and notes in real layouts), and a table gets **Excel** (styled header, filter, frozen row, widths; no formulas) and **Edit** (change cells, add and delete rows) where the editing is wired. **Slides PDF:** where Gotenberg is deployed (the `office` profile) the PDF is made there, from a page laid out by CSS alone because Gotenberg's Chromium runs without JavaScript, and no longer needs the `fetch` profile (which stays for web access and is still used for the slides PDF when Gotenberg is absent). **Two-column slides (#541):** a line of `|||` between two blocks of a Markdown slide makes two columns (a list beside a picture, a comparison) in the deck, in the PDF and as PowerPoint's Two Content layout; the assistant is told to use it and never to write raw HTML in a Markdown deck. A slide that was written in HTML keeps its text, lists, `data:` pictures, tables and two side-by-side columns in the PowerPoint file instead of coming out title-only, and before the download the PowerPoint button names the slides that will come out simpler and still lets you download. English and Italian. The routing eval (`scripts/routing-eval.ts`) is a local, on-demand script for contributors. No action needed on update.
- **Native documents: the Word and PDF exports handle every editor feature (C273, #535).** The `markdown` shorthand of `doc_create` (what a native document is exported with) now takes **math** (`$x^2$`, `$$ ... $$`, `\(...\)`, `\[...\]`) and writes it in Word as **real, editable Word equations** (fractions, scripts, roots, sums, products and integrals with limits, limits, Greek, brackets, matrices, `cases`, aligned equations, `\text`, accents, over- and underlines; anything else is written as its LaTeX source and named in the result), **pictures** (`data:` images and image parts; an address on the web is refused with a message), **strikethrough**, **task lists** (Word check boxes), **dividers** (a rule instead of being dropped), marks, links and formulas inside table cells, hard breaks, `<br>`, escapes and setext headings; a bullet list followed by a numbered one is now two lists. The service's own PDF (the fallback without Gotenberg) draws formulas as pictures (matplotlib's mathtext; matrices and aligned equations stay as LaTeX source) and takes the same features. Where Gotenberg is deployed, the PDF of a Markdown document (the `convert_document` tool too) is now printed with KaTeX formulas (fonts inlined; nothing is fetched), highlighted code, task lists, strikethrough, `data:` pictures, a print stylesheet (headings stay with their text, tables, code and pictures are not split where they fit, table headers repeat) and page numbers. New dependency in `cerea-documents`: `latex2mathml` (MIT; its bundled symbol table is under the LPPL 1.3, which the OSI lists as approved). The chat's capabilities fixture is regenerated (new `rule` and `equation` blocks). **To update:** rebuild/pull the `cerea-documents` image with the chat; nothing to configure.

## v0.78.0 — 2026-12-08

Pins: Cerea `0.78.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.37.0`, opencode `2.4.4`, goose `1.61.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.78.0` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. No configuration changes are needed; the Office editor is opt-in (`./configure --office-editor bundled|existing`), and an existing `team` deployment keeps its profiles (add Gotenberg with `./configure --office-preview`). **Machines:** galopin unchanged.

- **Kit: Gotenberg is on by default in the `team` and `enterprise` presets.** A new `team` or `enterprise` deployment now includes the `office` profile: Word, Excel, PowerPoint and OpenDocument files preview as PDF and models get `convert_document`. `homelab`, `satellite` and `generic` stay without it and use fallbacks. It adds a 2.43 GB image (Gotenberg 8.38.1) and a 2 GB memory cap (`GOTENBERG_MEM_LIMIT`). **Existing deployments are not changed:** a re-run of `./configure` keeps your profiles (only a preset change re-applies the preset's), so run `./configure --office-preview && docker compose up -d` to add it to an existing team deployment. To leave it out of a new one: `./configure --no-office-preview`. `./configure --check` and the summary show it as part of the preset. The interactive question now defaults to the preset's choice. Docs: the `documents` compose profile is the **reader for uploaded files** (the extractor), not the documents service that creates and edits files (that is in the `chat` profile); `kit/README.md` has a table of which preset runs which document services, with image sizes, and the Gotenberg size is corrected from 1.5 GB to 2.43 GB. No profile was renamed.
- **The assistant now keeps one version per reply, for every file and artifact (#509).** However many times the assistant changes an artifact, a Word, Excel or PowerPoint file, a PDF or any file the code runs write while it answers, that reply is one version: the first change makes it, the later ones update it, and it is final when the reply ends. The panel's version list has one entry per reply; comparing with the version before shows everything the reply changed; **Regenerate** starts another version. A reply that ends with the file it started with adds no version, and the stored bytes of the steps in between are freed at once. A share link made to a file while the assistant is still working on it ends up showing the finished file. Chats from before this change keep the versions they have; nothing is renumbered or deleted. No action needed on update.
- **Office editor: hardening and doc fixes (#527).** The proxy now passes only what the editor's page needs under `/office` (its pages, scripts, fonts, the document files and the live-editing connection) and answers 404 to the server's other pages, including its start page and version. The two routes the editor server calls on the chat accept only the server's own request tokens, not the editor configuration a browser holds. An editor opened on a version the assistant is still writing in its running turn opens for reading; if a version was changed by the turn after an editor opened on it, the user's save is labelled accordingly. The setup guide now says plainly that a server you connect with `--office-editor existing` runs its code in your users' browsers as part of Cerea's page, so connect only one your organisation runs. The Services page no longer shows "version ." when the server's version is unknown. **To update:** the proxy is recreated (`docker compose up -d`).

- **Office editor: a Text view next to Full (#515).** On a desktop, the editor bar has a second choice, **Text view**, which opens the file in the editor server's reflowed reading view (the one a phone gets, with its own pencil to start editing) inside the pane. It is remembered per user in this browser, and **Full** goes back to the page layout. Italian: Vista testo. No action needed on update.

- **Office editor: reading first, fewer options, and the phone keyboard (new in this release's editor; #525).** On a computer a file opens for reading (a clean page, one header row) with an **Edit** button; editing uses the compact toolbar (tabs in one row, no rulers, no side panel; tap a tab to open its tools). The only choice is **Full** or **Text view**, remembered per user in the browser; the old Compact/Full pair and the "open files for reading first" setting are gone (an old stored choice is read as Full). Switching creates no version. The phone editor's frame sits inside the full-screen pane, so the pencil that switches Word to editing is on screen and the keyboard comes up.

- **New: the Office editor.** Word, Excel and PowerPoint files in a user's own chats can open in an editor in the side pane, with the assistant working on the same file (it sees what the user typed, even unsaved, and is told so). It uses a Euro-Office Document Server and nothing else: no Nextcloud. Two ways, nothing changes until you choose one. **The kit runs it:** `./configure --office-editor bundled && docker compose up -d` adds the `euro-office` profile (`ghcr.io/euro-office/documentserver`, pinned at v9.3.8; a 4.2 GB image, about 1.3 GB of memory, 2 CPUs recommended; ready about three minutes after it starts), served by the kit's proxy at `/office` on an internal network shared only with the chat and the proxy. `./configure` mints the shared secret into `.env` (once, mode 600) and writes `CHAT_EURO_OFFICE_URL`, `_JWT_SECRET`, `_INTERNAL_URL` and `_CALLBACK_URL`. **Your own server:** `./configure --office-editor existing --office-editor-url https://office.example.org --office-editor-secret-env VAR`, or set the four variables by hand; the server must share the JWT secret and reach the chat's `/chat/euro-office/` addresses. `./configure --check` and the admin Services page ("Office editor": connected with its version, not answering, or the setting that is wrong) say what is wrong; a bad setting keeps the editor off and never stops the chat. Versions: one editing session is one version (closing the file, or Save, or the assistant asking the editor to save before it reads), not one per automatic save; if the assistant writes while a user is typing, both versions are kept. Phones get the phone editor. If the server is down, files open as previews. The proxy's Caddyfile gains the `/office` route (the proxy is recreated on update); the chat and the proxy join a new `editor` network, which is empty without the profile. English and Italian. See [Setting up the Office editor](https://paoloviviani.github.io/Cerea/docs/office-editor-setup/).
- **Word edits as tracked changes, comments and accept/reject, on request (C261).** The assistant still edits a Word file **directly** by default. When you ask for suggestions, tracked changes, a redline, or to see what it changed, `doc_edit` writes the edit as **tracked changes credited to "Cerea assistant"** (replaced, inserted and deleted text, new and removed paragraphs, table cells and rows, in the body, headers and footers), so you can accept or reject them in Word, LibreOffice or Euro-Office; text around a change keeps its formatting, and tracked changes and comments already in the file stay. New operations in the document service: `add_comment` (a comment by "Cerea assistant" on a paragraph, on exact text in it, or on a table cell) and `accept_tracked_changes` / `reject_tracked_changes` (resolve one author's changes, by default the assistant's, when you say "accept your changes"). The assistant's tracked author is always "Cerea assistant" (it no longer uses your name). Excel, PowerPoint and PDF have no tracked changes: the tool refuses with a message to relay, and swapping a picture (`replace_image`) cannot be tracked. The edit result reports how many revisions and comments it wrote. Rebuild the `cerea-documents` image to get it. No action needed on update.

## v0.77.0 — 2026-12-07

Pins: Cerea `0.77.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.37.0`, opencode `2.4.4`, goose `1.61.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.77.0` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. No configuration changes. **Machines:** galopin changed (clearer messages only); update when convenient, nothing breaks if you don't.

- **Phones: the side pane is a full-screen page, and the phone's Back works in it.** In chat (artifacts, previews, the deliverables list) and in /code (Files, Changes, Tasks, Terminal), the panel used to be a drawer covering 85% of the screen over a dimmed strip of the page. On a phone it now covers the whole screen, with the page behind it held still. Its bar has a **back arrow** on the left, the title in the middle and a **close X** on the right, with the panel's own buttons beside them. **Back** (the arrow, and the phone's own Back: the Android button or gesture, an iOS edge swipe, the browser's Back) goes one step back inside the panel and closes it at the top: from a file to the file list, from one file of the changes to the list of files, from an older artifact version to the current one, from an artifact opened out of the deliverables list to that list. **X** closes in one tap from any step. The panel adds history entries as it opens and steps, and removes them as it closes, so the chat stays where it was and one more Back leaves the chat as it would have; a reload with the panel open does not leave a stale entry. Unsaved edits in the /code file editor ask before the panel closes, whichever way it is left (X, the arrow, the phone's Back); a step back from a file to the list keeps the edits with the file's tab and asks nothing. Escape closes it, focus moves into it on open and returns to what opened it on close, and there is no swipe-to-close. Desktop and tablet widths (768 px and up) are unchanged. English and Italian (Indietro). No action needed on update.
- **Clearer wording across the app (C264).** Every screen was reviewed so that messages talk about what you are doing, not how Cerea is built: no more "daemon", "backend", "blob store", "tombstone", "metered by the gateway" or "embedding" on screens for every user (the knowledge screens now say **Search model** and **Searchable**), with the Italian updated alongside. Explanations a user needs to decide were kept and reworded, not removed. Small fixes found on the way: the share dialog says "opened once" and shows "Document" instead of the raw type, a Knowledge tip pointed to a button that is called **Reindex**, and the admin Browser page no longer calls the browser runtime "coming". Contributors: the rules are in `AGENTS.md`, "Writing UI copy".

## v0.76.0 — 2026-12-05

Pins: Cerea `0.76.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.37.0`, opencode `2.4.4`, goose `1.61.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.76.0` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. Old `/workspace` and `/schedules` links redirect to `/resources` and `/tools/schedules`. **Pystino 0.37.0:** the console's Discover from providers shows prices in each model's own unit; Eden AI search engines are separate search models (an existing Eden search setup keeps running linkup; import the other engines to offer them); aliases are no longer listed on the Models screen (they are on Routing). **On computers:** update galopin (the Upgrade button, or the usual command) for the agent tools and for denials that no longer stop the turn. **Desktop app:** the new build is attached to this release.

- **Fix: denying a call no longer ends the agent's turn.** With opencode, pressing **Deny** on an approval card stopped the whole turn (opencode treats a rejection with no message as "stop"), so the agent went silent instead of carrying on. A Deny, and every refusal galopin makes (a local `--deny`, galopin's own files, Plan), now reaches the agent as the tool's error with a reason ("The user declined this action. Continue without this action, or try another approach." or "Refused by this machine's policy: …") and the agent goes on; Stop is how you end a turn. goose and Vibe already continued on a refusal and are unchanged. Update galopin on the computer; nothing changes in Cerea.
- **Tools: one sidebar entry for Schedules, Document extraction and Transcription (C256).** The Schedules row at the foot of the sidebar (and the phone drawer and the command palette) is now **Tools**, a page like Resources with three sections: **Schedules** (the same page and features, moved), **Document extraction** and **Transcription**. Both new tools are for every signed-in user and need no role: upload a file and get its text to copy or download. *Transcription* takes an audio or video file up to 25 MB (the gateway's cap; MP3, M4A, WAV, OGG/Opus, FLAC, WebM, MP4, MOV, M4V, 3GP, MKV), with a language option and a model picker when you may use more than one; download as .txt (the gateway returns text, not timed segments, so no .srt/.vtt). *Document extraction* takes a PDF, Word, Excel, PowerPoint, OpenDocument or EPUB file or a PNG/JPEG/WebP image up to 30 MB, with a page range for PDFs (a reader that cannot select pages reads the whole document and the page says so) and a reader picker when you may use more than one; download as .md or .txt. Both call the gateway as the user (metered, access groups, bill-to and privacy routing as in chat; a privacy refusal is shown as the reason), through `POST /api/v2/tools/transcribe` and `/api/v2/tools/extract`, and each shows an explanation instead of a form when no model or reader is set up. **What is kept (Recent):** each run is an entry of your history, under **Recent** in its section, kept until you delete it, like a chat's attachments: the file you uploaded (same limits and file store as chat attachments) and the results read from it. Open an entry to see the result again (copy or download), run it again with other options (language, model, pages, reader) without uploading the file again, or delete it, which removes the file, its results and anything cached. The same options on the same entry answer from the stored result, so nothing is billed twice (this replaces the per-account transcript cache, which is removed on update). Entries are deleted with your account, move to the surviving account when two accounts are merged, and the attachment cleanup also removes the files of an entry that is gone and the entries of a user who is gone; the list shows the newest 20 with Show more. APIs: `GET /api/v2/tools/runs`, `GET`/`DELETE /api/v2/tools/runs/<id>`, and `runId` instead of `file` on the two POST routes. The address is now `/tools/schedules`; the old `/schedules` addresses (with their query: filter, editor, a schedule by id) and `/code?view=schedules` redirect permanently, and notifications that opened Schedules now open the new address. English, Italian (Strumenti, Pianificazioni, Estrazione documenti, Trascrizione) and the pseudo-locale. No action needed on update.
- **The assistant can transcribe recordings that did not arrive as attachments.** A new built-in `transcribe` tool takes the name of an audio or video file already in the conversation (downloaded or made in the sandbox, or returned by a connector) and returns its transcript, with the language and duration when reported. It is offered only where a transcription model is available to the user (the resolution attachments use), calls the gateway's `/v1/audio/transcriptions` as the user (metered per minute, access groups, bill-to and privacy routing as for any call), accepts the attachment audio types plus MP4/MOV/M4V/3GP/WebM/MKV video as they are, up to 25 MB (the gateway's cap), and keeps the transcript per conversation so the same file is never paid twice. A URL is not taken: the assistant downloads the file first. A shared server helper, `transcribeFileForUser`, does the work and is what the Transcription tool in Tools reuses. No action needed on update.
- **Agents can transcribe recordings and read documents (new galopin tools `transcribe` and `extract_document`).** An agent in /code can send a recording (mp3, wav, m4a, ogg and others, up to 25 MB) or a document (PDF, scan or photo, Word, Excel, PowerPoint, OpenDocument, e-book; up to 30 MB) from its workspace to your deployment's gateway and get the text back, with the same sign-in and billing group as its model calls, so the use is metered to you and goes through your privacy rules like a chat attachment; Cerea is not in the path. They follow the session's word like a connector's tool (Plan refuses, Ask shows a card naming the file and the reader, Allow runs, Auto per its map; `--deny tools` refuses), and a `.env` or credential file is never sent on any mode. Long texts come back in 40 KB parts the agent pages through with no new billed call. They show in the transcript as ordinary tool rows. Needs the machine's galopin updated (advertised as `gatewayTools`).
- **The Workspace page is now Resources.** The same page and tabs (Models, Memory, Knowledge, Skills, Connectors, Agents) under a new name, so it no longer clashes with the workspaces (folders on a computer) of the /code panel; Italian: Risorse. Its address is now `/resources`; the old `/workspace` addresses (with their tab and query) redirect permanently, so bookmarks and old links keep working.

## v0.75.0 — 2026-12-05

Pins: Cerea `0.75.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.36.1`, opencode `2.4.4`, goose `1.61.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.75.0` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. **Sandbox hosts** (`kit/sandbox`): `get-kit.sh` now prints the sandbox steps; coming from a release before 0.72.0 with cloud environments running, run `./configure --recreate-machines-network` (or the steps `--check` prints) before `up -d`. Cloud environments get the new image on their next start or "Restart to update". **On computers:** update galopin (the Upgrade button, or the usual command) for opencode task lists. **Desktop app:** the new build is attached to this release.

- **Agents list: each machine's header sits in a full-width band.** A computer's row, its status line ("Running · Disk 47 MB of 10 GB", cloud notices, "Sign in again", upgrade notices) and the pending-approval controls are drawn on a ground one step off the sidebar (deeper in light mode, lighter in dark mode), edge to edge with a hairline between machines; workspaces and sessions keep the normal background and their places, and every control stays where it was. The "Runs as a service" line under a computer's name is now a short muted label beside the name (**service**, **terminal**, **container**; **retired app** in amber), with the full words as its tooltip and screen-reader name; what the line used to expand to is in the computer's **···** menu, **How it runs…**. Italian and the pseudo-locale included.
- **Fix: task lists appear in the /code Tasks pane again with opencode 2.** opencode 2 has the todo tool off by default and no longer sends `todo.updated`, so the pane stayed at "No task list yet". galopin now enables the tool (`experimental.todo`) and builds the list from the latest `todowrite` call, live and when a session is reloaded; `todo.updated` stays as a fallback for older opencode. The tool needs no approval and never shows a card. Ask the agent for a list ("plan this with a todo list first"). Updating galopin on the computer is enough; nothing changes in Cerea's wire or UI.
- **Likely fix: the whole window could stop answering clicks after deleting a cloud environment (C239).** Not reproduced in our tests, so not yet confirmed; tell us if it still happens. The ⋯ menus on the Agents panel's rows (and on conversation and project rows) used the menu library's page lock, which sets `pointer-events: none` and `overflow: hidden` on the page while a menu is open and takes them off again in a timer when the menu closes; a row that went away around that moment could leave the page locked until the view was re-created (a profile switch). These menus no longer lock the page at all; they still close on an outside press or Escape.
- **Cloud environments: "Restart to update" only when a restart can update.** The user banner was shown whenever an environment's galopin was older than the chat's, even when the sandbox host's `galopin-hosted` image was the old one and a restart brought it back unchanged. The sandbox manager now reports the image it would start from (id and galopin version, from a new `galopin.version` image label, else the tag) and the one each machine runs; the chat offers the restart only when that image is current, and shows nothing when it is old or when the manager does not report it (a manager from before this release). The problem is the operator's, so the admin **Services** page now flags the sandbox row amber ("Cloud environments run galopin X; this Cerea expects Y or later: upgrade the sandbox host (kit/sandbox) to Cerea Y"), and `kit/sandbox/configure --check` prints the image and galopin version cloud environments start from. **To update:** upgrade the sandbox host too (`sh get-kit.sh --upgrade`, then `docker compose pull && docker compose up -d` in `kit/sandbox`). The `galopin-hosted` image gains a `galopin.version` label.
- **`get-kit.sh --upgrade` tells a sandbox host its own steps (C250).** On a host with `kit/sandbox/.env` it printed the chat's steps (`cd kit; docker compose up -d`). It now prints `cd kit/sandbox`, `./configure --check`, then `docker compose pull` and `up -d` (a host with both gets both). Upgrading from before 0.72.0, it prints the safe network recreation before the plain `up -d`, which otherwise fails with "network ... has active endpoints" and leaves the egress proxy half recreated.
- **`kit/sandbox/configure --recreate-machines-network`.** Does that recreation safely: removes the cloud environments' containers on the machines network (their files stay on their volumes; each comes back on Start) and the egress proxy, refuses if anything else is on the network, verifies it is empty, and is safe to repeat. Then `docker compose up -d` creates the network isolated.

## v0.74.0 — 2026-12-04

Pins: Cerea `0.74.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.36.1`, opencode `2.4.4`, goose `1.61.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.74.0` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. Coming from a release before 0.72.0 with cloud environments on: follow the 0.72.0 note first. If you raised `CHAT_STREAM_IDLE_TIMEOUT_MS` to work around turns stopped while a model wrote a long tool call, you can remove it: tool rounds now use `CHAT_STREAM_TOOLCALL_IDLE_TIMEOUT_MS` (20 minutes by default). **On computers:** update galopin (the Upgrade button, or the usual command) for `show_user` and the symlink fix. **Desktop app:** the new build is attached to this release.

- **Agents can show you what they made (new galopin tool `show_user`).** An agent in /code that builds a web page, a report, a table, a drawing or an image can now put it in front of you instead of leaving it as source in the file viewer. It appears in the conversation as the chat's own card; click it and the file opens beside the conversation (full screen on a phone) in the same panel as chat artifacts, in the same sandbox: no network, no access to the app. Images show under their card, PDFs and other files get a Download card. The file is read from the computer when you look (the chat keeps no copy), the card survives a reload, and it says "changed since shown" or "No longer on the computer" when that is true. A page that needs its own css, script or image files shows without them, and the panel says so. Only files inside the session's workspace can be shown (links out of it, `.git` and the machine's deny list are refused). It never asks you for approval. **On computers:** update galopin; an older galopin has no tool and shows no cards. Docs: "Showing you results" in the /code panel page.
- **Security: reading a file through a symlink that points at a protected file (a key, `id_rsa`) is refused.** The file explorer's read and download checked only the name you asked for, so a link called `notes.txt` to a deny-listed file read as plain. They now check where the link ends. **On computers:** update galopin.
- **Auto reviewer: the policy box starts on the default, and the standard-case test separates key cases from examples.** In Workspace → Agents the **Policy** box is pre-filled with the default policy (labelled _Default policy_, _Custom policy_ once edited) with a **Reset to default** button; saving the default text still stores no custom policy, so users on the default follow future updates. **Show the exact prompt** unfolds the exact fixed text the reviewer receives, **What the reviewer sees for each action** renders a real example, and a line next to the threshold explains the probability and your current threshold. **Test on the standard cases** now shows **key cases** (invariants that hold under any reasonable policy, pass or fail, each annotated with the default-policy clause behind it) and **examples** (what your own policy decides, shown neutrally with the reviewer's probability, never failures). `r2-docker-group` (`sudo usermod -aG docker`) is now a key case that must come to you; the sysadmin allow expectations and the grey set are examples; duplicate cases were merged.

- **Fix: a long file written inside a tool call no longer stops the turn with "The model stopped responding".** Some servers send nothing at all while a tool call's arguments are generated, not even the call's name (vLLM's Qwen4 tool parser, observed 2026-12-04: over a minute of silence while the GPU kept generating), and the 5-minute silence limit then ended the answer. A round that was offered tools now has `CHAT_STREAM_TOOLCALL_IDLE_TIMEOUT_MS` (default 1200000 = 20 minutes, never below `CHAT_STREAM_IDLE_TIMEOUT_MS`); rounds without tools keep 5 minutes. The message shows "Still working — no output for N min" after 20 seconds of silence, and "Writing <tool>… N KB" while a call's arguments stream in. A tool round that went silent now ends with the stop message instead of silently re-running without tools. The animated mountain ridge now stays under the live message for as long as the turn runs, after streamed text too (before, a turn that had streamed a line and then went quiet showed no animation). New variable passed through `kit/compose.yaml`.

## v0.73.0 — 2026-12-04

Pins: Cerea `0.73.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.36.1`, opencode `2.4.4`, goose `1.61.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.73.0` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. Coming from a release before 0.72.0 with cloud environments on: follow the 0.72.0 note below first (Docker 28+, recreate the machines network). **On computers:** update galopin (the Upgrade button, or the usual command) to use Secret rules; until then that row asks you. **Desktop app:** the new build is attached to this release.

- **Search in Discover from providers (Pystino 0.36.1).** The console's discovery dialog has a search box (every word must match the model id or name), kind filters with counts, "N of M shown", and selections and typed prices that stay while you search, so a provider listing dozens of models (Eden AI) is quick to import from.
- **Auto: a fourth choice, Secret rules, on the outside access row (C175).** In Workspace → Agents → "On Auto, per kind of action", the outside access row now reads **Runs · Secret rules · Reviewer · You**, and Secret rules is where it starts for users who never saved the screen (before, Reviewer; a saved choice is kept). With Secret rules, reading or editing any file runs, `.env` files and credential stores (`~/.ssh`, `~/.aws`, gcloud, kube) included, and a card comes to you only when a secret would leave the computer: a command that sends out and names a `.env` or credential file, sends a folder holding a real `.env`, or carries a secret's value. A variable or `$(…)` counts only where it could be a file being sent, so `git push origin $BRANCH`, `gh pr view $n` and `curl https://x/$id` run. **Choosing Reviewer, You or Runs on that row overrides these rules** and behaves as before. Known limits are in the /code panel page ("Secret rules"): a script or `python -c` that reads and sends a file, `npm publish` or `docker build` of a folder with a `.env`, and a symlink swapped after the check. An (i) button next to Secret rules explains what runs and what asks, with examples. **On computers:** update galopin; an older galopin does not know the choice and every outside card comes to you until it is updated.

## v0.72.0 — 2026-12-04

Pins: Cerea `0.72.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.36.0`, opencode `2.4.4`, goose `1.61.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.72.0` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. **With cloud environments on (here or on a separate sandbox host):** Docker 28 or later is required, and the machines network must be recreated once for the security fix below. `./configure --check` reports it and prints the exact commands; run those (remove the machines on that network, then the egress proxy) **before** `docker compose up -d`. A plain `up -d` while machines are running leaves the egress proxy broken. Users keep their files: machines come back on Start. **On computers:** update galopin (the Upgrade button, or the usual command). **Desktop app:** the new build is attached to this release.

- **Review pane: a Hunks / Side by side switch (C231).** A wide review pane (for instance after Expand) used to show a file side by side *instead of* its hunks, which hid the per-hunk Keep / Revert and **Ask about this**. It now opens as **Hunks**, with a **Hunks / Side by side** switch for the file; the choice is kept for the browser session. Narrow panes and phones are unchanged (hunks, no switch); **Keep** and **Revert** on the whole file are in both views.
- **Fix: Find and Go to line did nothing visible in the file viewer, and the toolbar scrolled away.** The go-to-line prompt opened at the very end of the file, out of sight, and the search panel was left behind when the file was scrolled. The toolbar (Find, Go to line, Compare, Edit, Save) now stays at the top of the Files pane while you scroll, in view and edit mode and on a phone, and both panels open in view. Go to line has a clearer icon (numbered lines).
- **Security: a cloud environment could reach services of the host it runs on (C236).** The machines network was internal, but Docker still gave the host the subnet's first address on the bridge, so a machine could connect to anything the host listens on for all interfaces (SSH, a database), around the egress proxy. The network is now created with Docker's `isolated` gateway mode: the bridge has no IPv4 address and a machine has no route to the host. **Cloud environments now need Docker 28.0 or newer** (`./configure` leaves them off and `--check` errors on an older one), and `./configure --check` verifies the live network (option present, internal, no address on the bridge). **To update an install that has cloud environments:** Docker cannot change a network's options in place, so stop the running cloud environments (`docker rm -f $(docker ps -q --filter network=<project>_sandbox-machines --filter label=cerea.sandbox.kind=machine)`: their files are kept, **Start** brings them back), then `docker compose rm -sf sandbox-egress` and `docker compose up -d` recreate the network; `--check` prints the exact commands. The galopin inside an environment no longer exports its tool relay token and the opencode server password to the commands the agent runs.
- **Reaching services from a cloud environment (C238).** The hosted image sets `ALL_PROXY` beside the other proxy variables, sends ssh and git over ssh through the egress proxy by itself (`/etc/ssh/ssh_config.d/cerea-egress.conf`; a refusal says which host and why; `~/.ssh/config` overrides it), and ships proxychains4 (config written at start for the environment's proxy) and netcat-openbsd for other TCP tools. The proxy's 403 to a refused `CONNECT` now carries the reason. Docs: "Network isolation" and "Reaching services from a cloud environment" in the sandboxes page.
- **Added: CIDR ranges in the cloud environments' egress allow-list (C237).** `--cloud-egress-allow` and `SANDBOX_EGRESS_ALLOW` take a public range for services on a whole network: `203.0.113.0/25`, `203.0.113.0/25:5432`, `[2001:db8:1::]/48`, `[2001:db8:1::]/48:443`. A range matches the resolved address (an IP address, or a name that resolves into it); a range overlapping a private, loopback, link-local, CGNAT, metadata, multicast or documentation block, one wider than /16 (IPv4) or /32 (IPv6), and one with host bits set are refused by `configure`, `--check` and the proxy itself. The proxy's 403 to a refused CONNECT now says why in its body.
- **Fix: Stop and Delete while a cloud environment is being created (C235).** Both were offered while the environment was still being made; Delete could take the one-time credential away from a galopin that had just enrolled, and Stop dropped the container that was enrolling. They are now greyed out ("Available once it is ready") until it is ready, and the server and the sandbox manager refuse them with 409 `environment_busy`, so a second tab or an old page cannot race the creation. A creation that never comes up can be stopped and deleted after ten minutes, and a failed one is always deletable. **On the server:** update the sandbox manager with the chat (one release); an older manager only gives the generic `busy` refusal.
- **Fix: deleting a cloud environment whose chat is open (C239).** The pane kept showing that chat, with a composer that talked to nothing. The pane now leaves the chat of a computer that is gone from the list (empty state, address back to /code). The page-wide freeze reported with it did not reproduce in the test browser; if it recurs, tell us what was on screen.
- **A new cloud environment starts with a workspace.** One workspace, `workspace` (`/home/galopin/workspace`, on the environment's volume), is created when galopin enrols, once: it is not made again after a restart, and not brought back if the user deletes it. Applies to environments created after the update; existing ones are not changed.
- **Terminals in a cloud environment open bash, not plain sh.** The `galopin-hosted` image sets `SHELL=/bin/bash`; its smoke test checks it. Applies to environments created after the update; an existing one gets bash after its container is recreated (Stop, then Start, or Restart to update).
- **Fix: OCR readers that cannot select pages (Eden OCR) are read whole, once.** `doc_extract` sent a page selection to every
  remote OCR model; a reader that bills the whole document and refuses `pages` answered 400. The chat now reads the reader's
  `ocr.page_selection` from its model card (absent reads as true), asks such a reader for the whole document once and keeps
  every page, and retries once without pages if the gateway still answers `pages_not_supported`. Needs the Pystino release that
  advertises it; older gateways behave as before.
- **Web search: freshness, language, site filters and page text.** The assistant can ask the gateway's unified search
  (Pystino ADR 0136) for results from a time window, in a language, from or without given sites, and with page text;
  results show their publication date and the backend's warnings (an option it could not honour). A backend that
  is unfunded, rate limited or has its key rejected now gives the assistant a clear message and no retry. **Needs
  Pystino at or after the release with unified search for the new options; older gateways keep working** and
  never see the new options (the chat reads each backend's capabilities from the model listing, and offers only what the backend lists).

## v0.71.0 — 2026-12-03

Pins: Cerea `0.71.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.35.0`, opencode `2.4.4`, goose `1.61.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.71.0` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. **On computers:** update galopin (the Upgrade button, or the usual command) for search, live refresh, the review's file deletion and the git panel. **Desktop app:** the new build is attached to this release.

- **Eden AI as a provider (Pystino 0.35.0).** A built-in catalogue entry: chat, embeddings and transcription over Eden's OpenAI-compatible API, with a global and an EU endpoint. Importing offers pinned `provider/model` ids at exact prices; names that let Eden choose the provider are offered only on request and priced at their dearest endpoint.
- **Fix: choosing Overwrite in a save conflict could drop the editor out of edit mode** when the agent's change to the file was announced after the conflict appeared.
- **Fix: `kit/sandbox/configure --help` shows only the sandbox host's options.** It printed the whole deployment parser (origin, preset, IdP, SMTP, presets, about 60 options that mean nothing on a sandbox host). The host now has its own short help, a deployment-only option there is refused by name (it used to be silently accepted, and `--set`/`--unset` did nothing), and `./configure --help` in the kit no longer lists the host's options but points to `kit/sandbox/configure --help`.
- **Local models example.** `tools/models/compose.override.example.yaml`: copy-ready `embed` (text-embeddings-inference, multilingual-e5-small) and `whisper` (speaches, faster-whisper-small, int8) services for local embeddings and speech to text, stack network only; see the README, "Local models".

**On computers:** update galopin for search, live refresh and the git panel (the Upgrade button, or the usual command). Cerea works with an older galopin: the controls are there and say what to do.

- **The Files pane can search (ADR 0135).** A search button, Ctrl+P / ⌘P (**Go to file**) and Ctrl+Shift+F / ⌘⇧F (**Search in files**: case, regular expression, a file filter; hits grouped by file, a click opens the file at the line; on a phone it fills the pane). It skips files git ignores, binary files, files over 1 MiB and the computer's deny list, like browsing. **Needs the galopin update**: an older galopin shows "Update galopin on this computer to search."
- **The Files pane follows the computer by itself.** The folder list and the open file refresh when an agent writes a file, with no polling and only while the pane is visible. A file with unsaved edits that changed on disk asks **Keep mine** or **Load theirs**. **Needs the galopin update** (`fileWatch`); an older galopin keeps the refresh button and the refresh after each turn.
- **Agent sessions: review what an agent changed (C221).** **Review changes**, under a finished answer, opens the files
  the agent changed in that turn, as hunks with **Keep** (only marks them reviewed) and **Revert** (per file and per hunk;
  writes the file back only when you click, and never over a file that changed since). Select lines and **Ask about this**
  to put them in the message box as a quote. The list comes from git, snapshotted around each turn, so it works with
  opencode, goose and Vibe alike and includes files a shell command wrote; a folder outside git shows the agent's own
  edits for the whole session and says so. Keep and Revert marks follow you between browsers. Revert on a file the agent created deletes it (after a confirmation). Revert follows the file-saving switches. **On computers:** update galopin (new optional `session.changes` and `files.delete` ops, advertised as `sessionChanges` and `fileDelete`); an older one keeps the whole-session Changes list.
- **The Files pane is a better editor (ADR 0135 part 4).** **Tabs**: several files open at once, a dot on a tab with unsaved edits (kept when you switch tabs or go to the chat and back), and a question in the page before closing one with unsaved edits; on a phone a compact switcher. **Find and replace** (Ctrl+F / ⌘F), **go to line** (Ctrl+G / ⌘G), multiple cursors, bracket matching and closing, folding, indentation guides, completion from the words of the open file, and **Compare** with the last save, side by side, with an **Expand** button (also on the review pane) that widens the pane over the chat on a laptop screen. No update of galopin needed for these.
- **A small git panel in the Files pane.** The branch (switch or create), staged and changed files, a file's differences side by side, stage and unstage, and **Commit** with a message, as the computer's own git user, running the repository's git hooks like a terminal commit (a failing hook shows its output; a commit is stopped after 2 minutes); it never pushes or pulls, and changing the repository follows the computer's save policy. **Needs the galopin update** (`git`): an older galopin says "Update galopin on this computer to use git here." (`git.status`, `git.diff`, `git.stage`, `git.unstage`, `git.commit`, `git.branch`.)
- **Fix: on a phone the "This file changed on disk" notice no longer squeezes its text** into a narrow column beside two big buttons; the buttons now sit under the text.

## v0.70.1 — 2026-12-03

Pins: Cerea `0.70.1` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.34.1`, opencode `2.4.4`, goose `1.61.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.70.1` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. **Desktop app:** needs the new build (`curl -fsSL https://github.com/paoloviviani/Cerea/releases/latest/download/Cerea-Desktop-PREVIEW-install-macos.sh | sh` on a Mac, or download it from this release). **On computers:** update galopin (the Upgrade button, or the usual command), then run `galopin browser setup` once on computers that use galopin's browser, to fetch the Chromium that Playwright 1.65.2 needs.

- **Fix: clicking an option on a question card could do nothing.** When a turn paused on a question, the chat swapped the
  question card for a fresh copy, and a click that landed during the swap was lost (Send stayed disabled). The card now stays
  in place until it is answered, as approval cards have since 0.69.1.
- **Desktop app: the header no longer says "Browser working…" while you have taken over the panel.**
- **Fix: the chat no longer starts before the sandbox manager answers (C200).** The `chat` service starts after the
  `sandbox-manager` container (`service_started`, never gated on its health) when the `sandbox` profile is on (`depends_on` with `required: false`, so it is skipped when SANDBOX is
  off or remote). If the manager is still not answering at start, the chat keeps probing in the background (1 s doubling to
  30 s, for five minutes) and switches `execute_code` to the server as soon as it answers, so an upgrade no longer needs a chat
  restart. The cloud manager's start-up check retries the same way. The start-up log says "waiting for the sandbox manager"
  instead of claiming code runs in the browser before the first probe has finished.
- **Fix: a new cloud environment no longer flashes "stopped" (C210).** While the manager swapped the enrolment container for a
  plain one, it reported the environment as stopped, which the chat showed as idle-stopped between starting and ready.
- **Browser use: a long field value says so.** Reading elements by selector now says when it cut a field's value at 2,000 characters, with its full length and that extracting with the element's ref reads it whole (as the page snapshot already did).
- **Browser use: a chat turn starts at most three browse tasks.** After that the tool answers that it was already tried and the model asks you how to continue, instead of launching the same task again.
- **Browser runtime: Playwright 1.65.2.** The runtime (galopin's bundle and the desktop app) moves from a 1.66 alpha build to the stable release. **Desktop app:** the header's "Browser working…" goes while you have taken over the browser, as the panel's status line does. Run `galopin browser setup` again on computers that use galopin's browser, to fetch the matching Chromium.
- **Agent machines: no more "waiting for approval" notices in the parent session.** When a delegated session waits on an approval, its parent is no longer sent a message about it (the card reaches you anyway, and the parent can read the child with `session_read`). Reports and error notices are unchanged. **On computers:** update galopin.
- **opencode 2.4.4.** galopin's pinned opencode moves from 2.4.3 to 2.4.4 (the installer and the pairing dialog's install line follow). **On computers:** update galopin, then the Install opencode step fetches 2.4.4.

## v0.70.0 — 2026-12-03

Pins: Cerea `0.70.0` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.34.1`, opencode `2.4.3`, goose `1.61.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.70.0` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. **Desktop app:** needs the new build (`curl -fsSL https://github.com/paoloviviani/Cerea/releases/latest/download/Cerea-Desktop-PREVIEW-install-macos.sh | sh` on a Mac, or download it from this release). **On computers:** update galopin (the Upgrade button, or the usual command), then run `galopin browser enable` once on computers that use galopin's browser, to allow the two new file-transfer tools.
**Browser use step budget:** an instance that saved 25 steps keeps 25; set 40 in Administration → Browser use.

- **Browser use: copying long, multi-line text works.** `fill` takes line breaks and tabs, and reading a field returns its exact value
  (whitespace included), so a copy is exact. Clipboard shortcuts (copy, cut, paste) are refused with a reason and no approval card;
  select all, undo and redo work on a Mac. An `href="javascript:…"` link (an "Actions" menu) is clicked, not refused. The same
  Enter in the same field asks once per task. A round of actions repeated three times on the same page ends the task as "stalled",
  and a task that runs out of road tells the chat model what worked and not to retry the same route. The browsing agent samples at
  temperature 0.2 unless the model has its own.
- **Browser use: screenshots.** They follow the browsing model's own image support (they no longer need the "images in tool results"
  capability, and a configured browsing model is no longer always text-only); the Browsing card and the result say "sees screenshots"
  or "text only". An automatic screenshot is taken only after a step that changed the page; the agent can ask for one at any time.
- **Browser use: files up to 100 MB.** Downloads and uploads through the browser panel move in 3 MiB chunks with a checked hash,
  instead of inside the tool result (which capped them near 2.7 MB). The limit is `CHAT_BROWSER_MAX_FILE_MB` (default 100, 1–1024),
  also on the admin page, enforced by Cerea and the browser runtime. Documents and recordings stay under the 30 MB attachment limit
  (the same cap as chat uploads). An endless download is now cancelled at the limit. The chat bounds how much memory in-flight
  downloads hold (twice the limit, at least 256 MB); extra transfers wait. Draft ADR 0133.
- **Browser use: the step budget defaults to 40 (was 25).** A copy or a month-to-month task needs the
  steps. Only the default changes: an instance that saved 25 keeps 25; set 40 in Administration →
  Browser use (or leave `CHAT_BROWSER_MAX_STEPS` empty on an instance that never saved one, which now means 40).
  Tokens (200000) and seconds (300) are unchanged.
- **Browser use: one `fill` takes 10000 characters (was 5000)**, and a copied text counts as done only when
  the agent read the target field back whole after switching to it and saving; a success message alone is
  reported as "Not verified". A task that has saved and verified a copy is told to finish.
- **Browser use: copy by reference, a longer time budget with screenshots, empty answers.** The agent can fill a
  field with the exact value of a field it read (`from: "read N"`) instead of retyping it; the seconds budget is
  30% longer when the agent reads screenshots (300 becomes 390); an empty model reply is asked again once.
- **`./configure --sandbox-host` and `--cloud-host`: the standalone sandbox host is configured, not hand-edited.**
  `kit/sandbox/configure` (a thin wrapper for `../configure --sandbox-host`) writes `kit/sandbox/.env` from its
  `.env.example` at mode 0600, mints the manager token once and prints it with the exact command for the chat host
  (`--sandbox remote ...` and/or `--cloud-environments remote --cloud-url ... --cloud-token-env CLOUD_MANAGER_TOKEN`);
  a re-run keeps the token and your edits, `--rotate-token` mints a new one. Options: `--exec on|off`,
  `--cloud-environments on|off`, `--bind`, `--port`, `--docker-gid` (read from the Docker socket by default),
  `--cloud-egress-always HOST:PORT,...` (required with cloud environments), `--cloud-egress-allow`, `--cloud-per-user`.
  `--cloud-host` is the preset for a host that serves cloud environments alone (code execution off, cloud environments
  on; needs `runsc`). `--check` in this mode reports a missing or short token, both classes off, cloud environments
  without `SANDBOX_EGRESS_ALWAYS` or `runsc`, a bind on a public address (the manager has no TLS), a subnet that clashes
  with a Docker network, an egress address outside its subnet, machine limits beyond the host's memory, and image pins
  that differ from the kit's. It never touches `kit/.env`, restarts Docker or edits `daemon.json`. `./configure --check`
  or `--set` in a kit that has only `sandbox/.env` now points at `--sandbox-host` instead of "no .env".

- **GitLab as the identity provider: `galopin enroll` works on a computer with a browser.** It failed with a redirect URI
  error, because a GitLab application accepts only exactly registered redirect URIs and galopin's loopback sign-in uses
  an ephemeral port. `./configure` now writes `OIDC_MACHINE_FLOW='device'` for a GitLab issuer (unless you set
  `loopback` or `device` yourself), and `./configure --check` warns when it is `auto` or `loopback`; re-run
  `./configure` once on an existing GitLab install. Computers that read the flow from Cerea are fixed by that alone.
  galopin itself also prefers the device flow on GitLab, when its device endpoint is derived (`--loopback` still forces
  the browser flow): computers get that with the **galopin update** (the Upgrade button, or the usual command), and the
  Cerea Desktop app (its Sign-in pane on "Automatic" passes no flag, so galopin's own rule applies, and it bundles galopin)
  with its next build; the `configure` part alone (Cerea telling galopin `device`) covers the app at once.

## v0.69.2 — 2026-12-02

Pins: Cerea `0.69.2` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.34.1`, opencode `2.4.3`, goose `1.61.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.69.2` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. **Desktop app and computers:** nothing to do: galopin and the desktop app are unchanged since 0.69.1.
**If you turned cloud environments on in 0.69.1:** run `./configure --cloud-environments local` before `docker compose up -d` (see Migration below).

- **Cloud environments have their own switch, manager address and token.** `./configure --cloud-environments off|local|remote`
  (`--cloud-url URL --cloud-token-env VAR` for `remote`) no longer depends on `--sandbox`: they can run on the chat
  host, on a separate host, on the same manager as code execution or on another one, or alone. New `.env` settings:
  `CLOUD_ENVIRONMENTS`, `CLOUD_MANAGER_URL`, `CLOUD_MANAGER_TOKEN`; the manager gets `SANDBOX_EXEC_ENABLED`
  (code execution on unless `false`), and `SANDBOX_LOCAL_MANAGER_TOKEN` when the in-compose manager serves
  cloud environments while `SANDBOX` is not `local`. `remote` points the containers at your public address
  (`CLOUD_ENV_CEREA_URL`, `CLOUD_ENV_GATEWAY_URL`); `./configure --check` refuses the compose-internal names with
  `remote`. `kit/sandbox/` (the standalone host) serves cloud environments alone with
  `SANDBOX_MACHINES_ENABLED=true` and `SANDBOX_EXEC_ENABLED=false`; its `SANDBOX_EGRESS_ALWAYS` must name the
  chat's public address. `--cloud-environments on` still works and means `local`. Draft ADR 0134.
  New operator opt-in for a manager behind a self-signed certificate: `./configure --sandbox-tls-insecure on` and
  `--cloud-tls-insecure on` (`SANDBOX_MANAGER_TLS_INSECURE`, `CLOUD_MANAGER_TLS_INSECURE`, exactly `true`; remote
  managers on https only). It skips certificate verification for the chat's connection to that manager alone, warns at every start and in
  `--check`, and does not protect the token from interception.
  **Migration:** the 0.69.1 switch is dropped, not migrated. If you turned cloud environments on in 0.69.1
  (`SANDBOX_MACHINES_ENABLED=true`), run `./configure --cloud-environments local`; until then they are off, the chat
  logs one warning at start and `./configure --check` reports an error. `SANDBOX_MACHINES_ENABLED` is now only the
  manager's own variable (set by `./configure`, or by hand in `kit/sandbox`). An install with cloud environments off
  changes nothing.

## v0.69.1 — 2026-12-01

v0.69.0 was tagged but never published: the new `galopin-hosted` image's smoke step ran its checks through the image's entrypoint. This release is v0.69.0's content with that workflow fixed.

Pins: Cerea `0.69.1` (chat, `cerea-documents`, `galopin`, `galopin-hosted`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.34.1`, opencode `2.4.3`, goose `1.61.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.69.1` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. **Desktop app:** needs the new build: `curl -fsSL https://github.com/paoloviviani/Cerea/releases/latest/download/Cerea-Desktop-PREVIEW-install-macos.sh | sh` on a Mac, or download the build from this release. **On computers:** update galopin (the Upgrade button, or the usual command); this brings opencode 2.4.3 and goose 1.61.1.

- **Cloud environments (off by default).** A user can create up to 3 hosted coding environments (operator setting `SANDBOX_MACHINES_PER_USER`) from the Agents panel, beside Pair: galopin with opencode and headless Chromium in a gVisor container started by the sandbox manager, with its own volume, idle stop, and network only through a deny-by-default egress proxy (`./configure --cloud-environments on`, `--cloud-egress-allow starter` for npm, PyPI and GitHub). gVisor (`runsc`) is required and never falls back. Draft ADR 0130.
- **Browser: the agent works on slow single-page apps.** It clicks links that have no address (a project name next to an expand arrow), waits for pages to settle, reads long fields in one step, keeps what it read when it moves to another page, sees when a click only opened or closed a menu, and never reports a write as saved without proof (a success message or a re-read). The chat model gets a factual trace of the clicks.
- **Browser: approvals only for real effects.** Cards ask for commit words (pay, send, delete…), form submits, downloads, uploads, leaving the site and unreadable elements; chevrons, menus and symbol buttons no longer ask. Draft ADR 0131.
- **Browser: an interrupted call says why** (you stopped it, a new message, the time limit, an error, a restart) instead of "interrupted before a result was recorded".
- **Desktop panel:** "Clear data for this site" (cookies, storage and cache of one site in this profile); the pages no longer see `Electron/` in the user agent; the sign-in hint also suggests accepting the site's cookies.
- **Agents clean up the sessions they spawned** (`session_cleanup`: stop and delete, own spawn tree only, no card). Sessions spawned on another computer are listed, not deleted. Draft ADR 0129.
- **Agents: a message sent while the agent works shows at once as waiting** (#391); this also fixes the waiting list for Vibe and goose.
- **Approvals: a click on "Allow once" is no longer lost** when a turn pauses on the card.
- **galopin: opencode picks a new port if its port is taken**, instead of failing on every restart; its error output is kept in galopin's log (secrets redacted) when it fails to start.
- **Engines:** opencode 2.4.3, goose 1.61.1. Flaky tests C147 fixed at the cause.

## v0.68.0 — 2026-12-01

Pins: Cerea `0.68.0` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.34.1`, opencode `2.4.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.68.0` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. **Desktop app:** needs the new build: `curl -fsSL https://github.com/paoloviviani/Cerea/releases/latest/download/Cerea-Desktop-PREVIEW-install-macos.sh | sh` on a Mac, or download the build from this release. **On computers:** update galopin (the Upgrade button, or the usual command).

- **Desktop app: a refreshed look.** A welcome card on first run, the server name once in the header with a grouped toolbar, browser-style tabs and icons, a status bar that says who is in control, an empty-panel hint, and galopin's tab as cards with one main action. Dark mode and keyboard focus are consistent throughout.
- **Desktop app: downloads and uploads in the browser panel.** A file the agent downloads (with approval) lands in the chat. The agent can put a file from the current conversation into a page's form; every upload asks first and the card names the file, the site and the form. Files are limited to about 2.7 MB each. Draft ADR 0127.
- **Desktop app: a page that crashes says so.** The tab shows "This page stopped working." with Reload, and the task gets a clear error instead of waiting.
- **Desktop app: sites that block automated browsers.** A one-time note in the panel, and the agent tells you when a page shows a CAPTCHA, an "unusual traffic" page, a Cloudflare check or a 403/429: sign in to the site in the panel, or take over. Nothing is bypassed.
- **Desktop app: hand back keeps going.** After you take over and hand back, the task takes back its own tabs without asking again (only on the Hand back button). Draft ADR 0128.
- **Desktop app on macOS: no more tab crashes.** A new tab's first page now loads after its setup commands are answered; the race crashed the page on Macs. The desktop smoke now runs on macOS in CI.
- **Code panel: file uploads work again.** Uploading in the file browser or the agent terminal failed with "415 Unsupported Media Type". Draft ADR 0126.
- **Agents: the model list no longer comes up empty on a busy machine.** galopin waits for opencode's configured models instead of trusting its first answer ("The daemon lists no models.").
- **galopin: `galopin launch vibe` and `galopin launch opencode` work** on installs where they failed (a dead script path for Vibe; an opencode launch on a machine enrolled with another engine). The installer says when `~/.opencode/bin` needs to be on PATH.
- **galopin: no more app-status.json.** The file was for the retired Cerea connector app. The connector's run mode and install checks stay until v0.69.0 for old installs, then go.
- **galopin: a test no longer races for a port** (C192, fixed at the cause instead of retried).
- Desktop app: a page, the GPU or a helper process that crashes or stops answering is now written to the app log with its reason and exit code. A new browser tab is laid out before the runtime attaches to it, and goes below the input shield instead of the shield being moved above it while the tab starts.
- Desktop app: the "Browser working" dot stops pulsing whenever the window is hidden or minimised (decided by the app's own window state), so a hidden window no longer repaints.
- **MCP apps: a closed app frame sends its page no tool data.**
- **Agents: rolling back to a prompt and sending it again no longer shows the prompt twice.**

## v0.67.12 — 2026-11-30

Pins: Cerea `0.67.12` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.34.1`, opencode `2.4.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.67.12` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. **Desktop app:** needs the new build: `curl -fsSL https://github.com/paoloviviani/Cerea/releases/latest/download/Cerea-Desktop-PREVIEW-install-macos.sh | sh` on a Mac, or download the build from this release. **On computers:** update galopin (the Upgrade button, or the usual command).

- **Agents: a session on Allow never asks.** Cross-workspace `session_read`/`session_send`, a send past the hop limit or from a subagent, and `schedule_create` inside a scheduled run run on Allow, as they did in practice; Ask and Auto keep their cards, and the docs and tests no longer claim a card on Allow.
- **Agents: one gateway-model rule.** `policy.IsGatewayModel` is the single predicate behind the drive gate, pins and the offer, so a model reached through galopin's proxy is recognised the same way everywhere.
- **Agents: model choice uses the session's workspace.** Setting a model, saving a schedule or a project profile asks the machine with the folder it belongs to; a refusal now says whether the machine was unreachable, did not offer the model, or policy refused it. An offline machine can still be saved and is checked when it runs.
- **Browse: refusals and stops are machine codes.** Cerea decides busy / ask-once / stop-for-good on stable codes from the runtime and keeps the sentences for display. One shared ask-and-act path replaces the copied fresh-approval branch, and a stale approval asks once on the page as it is now.
- **Desktop: dead weight removed.** The unreachable Upgrade IPC path, 224 lines of test-only interpreter out of `main.ts`, three rate limiters folded onto one helper, one redaction implementation, a padded and size-checked tray icon, `.env` ownership preserved (with a warning when it cannot be), and a reproducible runtime bundle.
- **C192 fixed at the cause:** the proxy test retries when another process takes its port instead of failing the build. C173 (McpAppFrame timing) remains open; it is the only known flake.
- **ADRs 0123–0125 drafted:** Allow/egress, the desktop app as the only desktop runtime, and gateway model identity.

## v0.67.11 — 2026-11-29

Pins: Cerea `0.67.11` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.34.1`, opencode `2.4.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.67.11` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. **Desktop app:** no desktop reinstall needed. **On computers:** update galopin (the Upgrade button, or the usual command).

- **Agents: Mistral Vibe's models are offered.** galopin listed them but marked them as not coming from the gateway, so galopin and Cerea both hid them. They go through galopin's own gateway proxy and are now recognised as gateway models.

## v0.67.10 — 2026-11-29

Pins: Cerea `0.67.10` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.34.1`, opencode `2.4.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.67.10` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. **Desktop app:** no desktop reinstall needed. **On computers:** update galopin (the Upgrade button, or the usual command).

- **Agents: Mistral Vibe lists its models.** galopin learned an ACP engine's models only when a session started in that folder, and the composer asked without naming the folder, so the list was empty. galopin now falls back to the models it configured for the engine, and the composer passes the session's workspace.

## v0.67.9 — 2026-11-29

Pins: Cerea `0.67.9` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.34.1`, opencode `2.4.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.67.9` (or `git pull`), then `./configure --check`, then

- **The Cerea connector app is retired.** On a Mac the Cerea desktop app runs galopin and stays in the menu bar while its window is closed. Releases no longer carry the connector, and galopin on servers is unchanged. On a Mac the app asks once whether to remove the old connector: "Remove it" stops its LaunchAgent, deletes it, moves "Cerea connector.app" to the Trash and removes the galopin service it installed; "Keep it" is remembered. `galopin service install` on a Mac refuses while the connector's LaunchAgent is still there.
- **Desktop app: the app is the only galopin runtime on a desktop.** Closing its window leaves Cerea in the menu bar or system tray, with galopin inside it and almost no energy use; quit it from the icon. A background galopin service left by "Keep galopin running in the background" is no longer removed silently: the app asks once, "Remove it" (the default) or "Keep it" (remembered, and the other-galopin warning then applies). "Start Cerea at login instead", checked by default, turns the login item on when the service is removed.
- **Desktop app on Linux without a system tray.** Some Linux desktops (GNOME without the AppIndicator extension) have no tray host, so an icon could not show. The app checks for one and, without it, runs without an icon: closing the window quits Cerea, as before, and a start at login shows the window. The galopin tab says so in one line.
- **Desktop app: start at login is set at pairing.** Once a computer is paired in this version, Cerea starts at login, so it stays reachable; turn it off in the app's settings and it stays off. Computers paired before this version keep their current setting.
- **Desktop app: opening Cerea again opens the window.** Launching it while it runs (or clicking its Dock icon or menu-bar icon) shows the window, and creates it when it was closed.
- **Desktop app: another galopin on this computer is shown.** A galopin started in a terminal or as a service is listed in the galopin tab with a warning, and in the tray's status line; a copy the retired connector app started is labelled so. "Stop it" stops that copy after a confirmation, then the app's galopin starts. If a background service restarted it, the app says so and offers to remove the service, instead of reporting "Stopped". `galopin launch` and tools that merely run something named galopin are not mistaken for it.

## v0.67.8 — 2026-11-29

Pins: Cerea `0.67.8` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.34.1`, opencode `2.4.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.67.8` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. **Desktop app:** needs the new build: `curl -fsSL https://github.com/paoloviviani/Cerea/releases/latest/download/Cerea-Desktop-PREVIEW-install-macos.sh | sh` on a Mac, or download the build from this release. **On computers:** update galopin (the Upgrade button, or the usual command).

- **Browsing: autocomplete fields and date pickers are filled the way a person does.** Typing into a field that offers suggestions (airports on Google Flights, cities, addresses) now types key by key and shows the suggestions, so the agent picks one. Before, the text was set without choosing anything and searches ran with empty fields. The agent is told to confirm date pickers and not to search until every field shows its value.
- **Browsing: every entry is checked.** After each fill the agent is told when a field dropped, shortened or reformatted what was typed (password fields are never echoed), so a silently lost entry is noticed on any site.
- **Desktop app on macOS: closing the window leaves the app running.** Cmd+W closes the window; the Dock icon opens it again; Cmd+Q quits.
- **Agents: a failed model list says why.** Click "Could not load models" in the composer to see the reason (it was only in a tooltip the desktop app does not show).
- **Agents: Mistral Vibe's models and modes load.** A machine on Mistral Vibe registers its engine as `acp:@mistralai/mistral-vibe`; the server's route did not accept `@` or `/` in an engine name, so the composer showed "Could not load models". The route now accepts exactly the engines the machine registered.

## v0.67.7 — 2026-11-29

Pins: Cerea `0.67.7` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.34.1`, opencode `2.4.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.67.7` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. **Desktop app:** `curl -fsSL https://github.com/paoloviviani/Cerea/releases/latest/download/Cerea-Desktop-PREVIEW-install-macos.sh | sh` on a Mac, or download the build from this release. Nothing to do on computers.

- **Browser: "fill this form" no longer loops.** With a page open in the desktop app's panel, the chat could call the browser without saying what to do and retry the same call over and over ("browse needs a goal"). Your own message is now the task, and the tool tells the model plainly what it must send. The desktop app is unchanged: no reinstall needed.

## v0.67.6 — 2026-11-28

Pins: Cerea `0.67.6` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.34.1`, opencode `2.4.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.67.6` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. **Desktop app:** `curl -fsSL https://github.com/paoloviviani/Cerea/releases/latest/download/Cerea-Desktop-PREVIEW-install-macos.sh | sh` on a Mac, or download the build from this release. Nothing to do on computers.

- **Desktop app: the model knows the page you have open.** While the browser panel is open, the chat is told which page it shows (its title and address, without the query or fragment, and with long token-like parts of the address replaced by "…"), so "fill this form" or "this page" means that page, and the browsing task starts in that very tab (you approve using it, as before). Nothing is sent while the panel is closed.
- **Desktop app: a stopped browsing task frees the browser at once.** A new task started right after a stopped one was refused with "Another task is using this browser" for about 30 seconds.

## v0.67.5 — 2026-11-28

Pins: Cerea `0.67.5` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.34.1`, opencode `2.4.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.67.5` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. **Desktop app:** `curl -fsSL https://github.com/paoloviviani/Cerea/releases/latest/download/Cerea-Desktop-PREVIEW-install-macos.sh | sh` on a Mac, or download the build from this release. Nothing to do on computers.

- **Desktop app: "Back to chat" from the Pystino console.** The console opens in the app's main view, where nothing led back (v0.67.2's Home button was in the browser panel, not there). When the main view is on another page of your server outside the chat, the app's header now shows "← Back to chat"; "Return to Cerea" in the Window menu (Ctrl/⌘+Shift+H) does the same.
- **Desktop app on macOS: the header is the title bar.** The server's name, "Back to chat" and the Browser, galopin and Profiles buttons sit beside the window's traffic lights instead of under a separate title bar, and the header drags the window. Windows and Linux keep their own title bar.
- **Desktop app: a close cross on every browser tab.** Tabs in the browser panel show ×; a middle click closes a tab too (a right click still does).
- **Desktop app: closing the window no longer shows an error.** Closing the window with browser tabs open showed "A JavaScript error occurred in the main process … Object has been destroyed" on macOS. The browser panel now lets go before the window's pages are torn down.
- **galopin: `--engine vibe` installs from Docker deployments.** The chat image did not ship the Mistral Vibe lock (`galopin/vibe-requirements.txt` answered 404), so the install line stopped with "could not download the Mistral Vibe lock". The image now carries it, listed in `SHA256SUMS`, and `GALOPIN_VERSION`.

## v0.67.4 — 2026-11-28

Pins: Cerea `0.67.4` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.34.1`, opencode `2.4.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.67.4` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. **Desktop app:** `curl -fsSL https://github.com/paoloviviani/Cerea/releases/latest/download/Cerea-Desktop-PREVIEW-install-macos.sh | sh` on a Mac, or download the build from this release. Nothing to do on computers.

- **Desktop app: signing in through an upstream provider stays in the app.** A server whose identity provider signs you in through another one (GitLab through Microsoft, say) used to hand the second hop to the system browser and leave the app blank. During the sign-in the app now follows the provider's own redirects to up to three further providers (https only, within the same 10 minutes); a click on those pages still cannot open a new site in the app. A sign-in step the app does not follow is written to its log (`[sign-in]`).
- **Desktop app: tested the way Macs run it.** The desktop smoke test now uses a data folder with a space in its name, a Cerea under `/chat` added by its bare address, and the real renderer sandbox, so a break like v0.67.2's can no longer pass CI.

## v0.67.3 — 2026-11-27

Pins: Cerea `0.67.3` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.34.1`, opencode `2.4.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.67.3` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. **Desktop app (Macs: required for browsing):** `curl -fsSL https://github.com/paoloviviani/Cerea/releases/latest/download/Cerea-Desktop-PREVIEW-install-macos.sh | sh`, or download the build from this release. Nothing to do on computers.

- **Desktop app on macOS: the app's browser works.** On every Mac, browsing failed with "The browser panel of the Cerea desktop app is not reachable", with the panel open, both in the app's own browser and through galopin. The panel's connection lived under "Application Support", and the browser driver turned the space in that name into `%20` and looked in a folder that does not exist. The connection now lives in a folder without spaces. Linux was not affected.
- **Desktop app: says why its browser is unavailable.** When the app cannot offer its own browser, its log (galopin tab → Advanced) now names the reason in a `[window browser]` line instead of staying silent.

## v0.67.2 — 2026-11-27

Pins: Cerea `0.67.2` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.34.1`, opencode `2.4.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.67.2` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. **Desktop app:** download the new build from this release. **On computers:** update galopin (the Upgrade button, or the usual command).

- **Desktop app: the first sign-in stays in the app.** On a server whose identity provider is on another host (GitLab, Google, Entra, Keycloak on its own domain), adding the server used to open the provider's sign-in in the system browser and leave the app blank. The app now follows the whole sign-in chain itself; the rules are unchanged (only the server's own provider, only https, nothing else).
- **Browser use: an approval is never reused, and a refused one stops the task.** A browser task's first navigation approval was named the same for every task, so the second task to a site was refused for a spent approval and the card kept asking the same question until you cancelled. Approvals are now unique per task. When the browser refuses an action you approved, the task stops with the browser's reason on the card instead of asking again (an expired approval, or a page that moved, gets one fresh ask). The desktop app logs why it could not set up approvals, and galopin fetches its key before a task's first approved action.
- **Desktop app: a Home button in the browser panel.** The panel's toolbar gains Home: it goes back to the chat of that profile from anywhere (the Pystino console included), and hides itself at home. The Window menu has "Return to Cerea" (Ctrl/⌘+Shift+H).
## v0.67.1 — 2026-11-27

Pins: Cerea `0.67.1` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.34.1`, opencode `2.4.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.67.1` (or `git pull`), then `./configure --check`, then
`docker compose pull && docker compose up -d`. **Desktop app:** download the new build from this release (the v0.67.0 builds' browser does not start). **On computers:** update galopin (the Upgrade button, or the usual command); the desktop app's galopin updates with the app.

- **Desktop app: the browser works again.** The v0.67.0 builds shipped without a part the app's browser needs (`playwright-core`), so a browser task failed at once with "Cannot find package 'playwright-core'". The builds include it again, and every build is now checked for it before it is published. Download the new build from the release page.
- **Desktop app: the app and its galopin carry the Cerea version.** The app reported 0.1.0 in every release, and its galopin did too, so Cerea always listed that computer as outdated. Both now report the Cerea version they were built from, and the download files are named with it (`Cerea-Desktop-PREVIEW-0.67.1-…`).
- **Cerea no longer offers the terminal upgrade for the desktop app's galopin.** That command would install a second galopin beside the app's. The Agents panel now says galopin updates with the Cerea desktop app and links to the release page. `galopin upgrade` refuses the same command ("this galopin comes with the Cerea desktop app; install a new app build instead"), and the app writes a marker file beside its stable copy (`.cerea-desktop-app`), so a galopin the app installed as a service -- which the app did not start -- is recognized too: it reports `desktop_app`, not an in-place upgrade.

## v0.67.0 — 2026-11-27

Pins: Cerea `0.67.0` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.34.1`, opencode `2.4.1`.
**To update:** `cd ~/cerea/kit && sh get-kit.sh --upgrade --version v0.67.0` (or `git pull`), then **`./configure --check`**, then
`docker compose pull && docker compose up -d`. **Run `./configure --check` before you start the stack:** it now asks your identity provider whether it accepts galopin's client id (`OIDC_MACHINE_CLIENT_ID`); an error there means users cannot pair computers until you set a public app with `./configure --machine-client-id <id>`. **Computers paired with an older client id must re-enroll** (`galopin enroll`): this applies when you replaced your chat or console OIDC client, for example after re-running `./configure`. **On computers:** update galopin (the Upgrade button, or the usual command) for the new permission rules below.

- **galopin: Allow never asks.** A session on **Allow** now runs everything without a card, except a call to another of your computers. Only galopin's own files and settings, and classes the computer's owner refused with `--deny`, are refused. **Ask** is unchanged. On **Auto**, reading or editing a `.env` file no longer asks; a command that sends a `.env` or credential file off the computer (`curl -F f=@.env`, `cat .env | curl …`, `scp .env host:`, a folder holding a `.env` sent with `rsync`, `scp -r`, `tar` or a cloud copy), or carries a secret's value, comes to you, and so do credential stores. A scheduled run on Allow still runs as Auto. What the checks cannot see is listed in the agent machines reference.
- **galopin: a subagent follows its session's mode from its first request.** A task subagent's first request could be decided before galopin knew which session it belonged to, and then asked even under Allow (or asked instead of being refused under Plan). galopin now looks the session up first.
- **Desktop app (preview).** The browser panel is a tool beside the chat, never over it: closed at start, opened when a browser task starts or from the header button, the Window menu or Ctrl/⌘+Shift+B, and resizable (remembered per profile). The galopin tab is redesigned as a status card. A profile uses only a pairing made for its own server (exact issuer and client id). On Linux, galopin now runs from a stable copy the app keeps in its own folder, so **Install service** works from the AppImage too. The app has the Cerea icon, and the preview builds are attached to every release. galopin updates with the app.
- Fixed: in the terminal, a text selection was invisible on the light theme, so Copy looked broken; the selection now has a visible color in both themes.
- **`./configure`: more of the same, tidied.** An `.env` that is not UTF-8, or has a double-quoted value with a backslash escape that does not decode, is now one clear line in every mode instead of a traceback (nothing from the file is shown), and `--check` names a line holding a line separator (U+2028 and the like) by line and key. A malformed `--set` shows the start of its argument only when that is a key `.env` or the template knows. `--break-glass` now rewrites a symlinked `.env` at its target, keeps owner and group access, and a Ctrl-C after the rewrite says which backup holds the previous file (it no longer claims `.env` is unchanged).
- **`./configure` never writes a `.env` it cannot read back.** A value holding a line-break character other than a newline (U+2028, U+2029, U+0085, a vertical tab and the like) was accepted, docker compose read it, and every later `./configure`, `--set` and `--check` then died with a traceback. Such a value is now refused at the prompt, at `--set` and when the file is built, the new file is read back by `./configure` before it replaces the old one, and an unreadable `.env` is one clear line. Also: a malformed `--set` or `--unset` argument is no longer echoed (at most a key-shaped start), the warning about a wide `.env` mode appears only when other users had access and only after the replace, a backup is removed again if the move fails and its full path is printed, `--check` finds a leftover `.env.new-*` beside a symlinked `.env`, and Ctrl-C prints "interrupted; .env unchanged" (exit 130).
- **`./configure` and galopin's client id.** The interview now asks for it (with coding agents on), and when the console or chat client it replaces was the same app, the default follows the new chat client id and says so (`--machine-client-id` overrides). If the chat or console client id changes and galopin's does not, it notes that enrolled computers must re-enroll. `./configure --check` starts a device authorization at the issuer (GitLab's `/oauth/authorize_device` when none is advertised) with that id: an issuer that refuses it (`invalid_client`) is an error naming `--machine-client-id`, an unreachable one a warning. This is what GitLab did after a client was replaced: enrollment failed with "unknown client".
- **`./configure` refuses pasted values that break `.env`.** Values typed at a prompt are trimmed, and a quote, a control character or a trailing backslash is refused ("paste it again") and asked again instead of being written (a trailing backslash made every `docker compose` command fail with "unterminated quoted value"). A client id or secret takes any character but quotes, backslashes, spaces and control characters (`1234@project` works); the same rules apply to `--set`, and a value already in `.env` is never judged, so a working install can be re-configured unless a value holds a single quote or ends with a backslash. The new `.env` is written to a temporary file and checked with `docker compose --env-file … config -q` before it replaces the old one, so a file docker cannot read changes nothing (the file keeps its owner and group access, world access is removed with a warning, and `--check` reports a leftover `.env.new-*`); `--set` no longer leaves a backup file, and `./configure` keeps one only when the write succeeds. `--check` names a quoted line that ends in a backslash. Every error from docker or about `.env` that `./configure` prints keeps the line number and the key and drops the values.
- **MCP Apps: full screen is a real full-window layer.** It now covers the whole window, above the sidebar and the message box, with its own slim header and a close button (Esc also leaves it), and the page's Edit and Done buttons follow. The page does not reload when you switch. On a phone or an installed web app it respects the safe areas.
- **MCP Apps show by default.** The interactive page appears under the tool's row without opening it, and stays visible when a run of tool calls is folded into "Called N tools". Pages start when they come near the screen.
- **MCP Apps: the page's own tools run without a prompt.** A tool made only for the page (the assistant never sees it, for example an autosave) now runs under any approval setting, within the page's own connector and its rate limit. Tools the assistant can also use still ask. Several calls that need an answer now wait their turn on the card instead of failing. A page can only open full screen right after you act on its card.
- **MCP Apps: when a page fails, the card says why.** A **Show details** link lists the page's errors (copyable), with **Reload view**; the first few are also written to the chat logs, with the connector and the page's address.
- **Desktop app: the chat drives its own browser directly, without galopin.** In the Cerea desktop app, a chat sent from the app's window now uses the app's own browser panel: the app runs the browser runtime itself and the chat talks to it over a link that needs no paired computer and no galopin. The Browsing card says "Runs in this app's browser" (or "Runs on <computer>"), the panel opens when a task starts, and approvals, **Take over** and one task at a time work as before. Naming one of your computers in the message still uses it; other tabs, phones, scheduled runs and agents use your computers as they did. Closing the window or switching server in the app ends a running task with a clear message. The link is held by one Cerea process, like computers' links: with more than one chat replica (`CHAT_REPLICAS`) a message that lands on another replica is refused with a plain message, not sent to a computer. The link needs `PUBLIC_ORIGIN` (the kit sets it) and refuses every connection without it. Design: `docs/dev/adr-0122-desktop-direct-browser.md`.
- **Connector names are unique.** Adding or renaming a connector to a name already used by another of the user's own, or by one the deployment provides, is refused with a message next to the name field (an administrator's connector may not share a name with another of the deployment's). If two servers in `MCP_SERVERS` share a name, the first is kept and the log warns about the rest. A clash that already exists, or an administrator adds later, no longer sends a tool to the wrong connector: the deployment's connector wins over a user's, the older of two of a kind wins, and the other is left out and marked "Same name as another connector: rename it" until renamed (C169).

## v0.66.0 — 2026-11-26

Pins: Cerea `0.66.0` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.34.1`, opencode `2.4.1`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d` (the gateway runs migration `0091`). **On computers:** update galopin (the Upgrade button, or the usual command) for the lower idle use and the fix that lets a never-paired computer enroll; apps from connectors on your computers need it too.

- **Interactive pages from connectors (MCP Apps).** A tool that comes with a page (a map, a diagram, a viewer) now shows it inside the tool's card, in a locked box that only reaches the addresses its connector declared. The page's own tool calls ask you first, like the assistant's; its messages arrive as drafts in your message box; links ask before opening; full screen is on the card. The page is kept with the conversation, so a reload still shows it. Details in "Apps from connectors" in the connectors guide.
- **MCP Apps, connector side.** An administrator can switch **Allow apps from this connector** off per connector (Admin → Connectors), and a user can for a connector they added. Apps from connectors on users' computers cross galopin's link unchanged (tool metadata, `resources/list` and `resources/read` for `ui://` pages), within the 8 MiB message cap. A deployment-wide setting, **Apps from connectors** (`MCP_APPS`: `off`, `deployment`, `all`), is checked first.
- New: the assistant can send a file it fetched or received (downloaded from the web, returned by a connector, or made in the sandbox) to the document reader (OCR), cached so a file is never read twice.
- **Lower idle energy use.** The web interface stops polling while its tab is hidden and re-reads when you return (the Needs-you bar, the sidebar's computers and sessions, schedules, connectors, running-session cards, countdown clocks); galopin wakes less when idle (policy and `mcp.json` watchers every 5 s instead of 2 s and 3 s, the app status file every 10 s, and a terminal held back by flow control waits for the acknowledgement instead of ticking every 20 ms). How it is measured: `docs/dev/energy.md`.
- Fixed: on a computer never paired before, `galopin enroll` failed with "opening lock file … credentials.json.running: no such file or directory" (it now creates galopin's folder, private to the user), and `galopin run` and `galopin serve` now say the computer is not paired yet and how to pair it.
- **Privacy fix (Pystino 0.34.1):** GitLab's newer tokens (`glpat-….01.…`) were only partly redacted; the built-in GitLab rule now matches the whole token for every GitLab token type, and the gateway's migration fixes rules already saved from the old template (rules you edited are left alone).
- **Desktop app (preview).** A Cerea desktop app (Electron) is now in the repository: the chat beside a browser panel the assistant can drive (with "You are driving" when you take over), galopin controls from the window, and switchable server profiles (for example work and home). It is built by CI only and not published yet; see `docs/dev/desktop-app.md`.

## v0.65.0 — 2026-11-24

Pins: Cerea `0.65.0` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.34.0`, opencode `2.4.1`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. **On computers:** update galopin (the Upgrade button, or the usual command) to get the Mistral Vibe and `launch`/`setup` changes.

- **Mistral Vibe at parity with opencode.** On a Vibe computer: the workspace's `AGENTS.md` (when the computer allows a project's own setup), `/compact`, the thinking-effort selector, the agent's questions as cards, messages sent during a turn queued for the next one (and cancellable), cost per session, **Undo** that restores files and rolls the conversation back (no redo), **Fork from here** on the same computer, and subagents shown as task cards. The same question cards and queueing work on goose.
- **Connectors in `galopin launch`.** `galopin launch opencode|goose|vibe|claude` offers your connectors to the tool for that run: this computer's own and, while galopin runs (`galopin run` or the service) and the Workspace switch "Apps on my computers may use these connectors too" is on, your Cerea ones. The tool's own approval rules apply.
- **`galopin setup TOOL`** makes launching through galopin the default: it installs a `TOOL-galopin` command, or with `--default` a `TOOL` shim for you to put first on `PATH`; `--remove` undoes it. Nothing in the tool's own config changes and no service is installed. `galopin setup goose --desktop` replaces `galopin goose setup` for goose Desktop; it needs galopin running and offers `galopin service install` as an explicit next step.
- **How a computer is kept running is shown.** The Agents panel and the new `galopin status` say whether galopin runs as a service, in a terminal, under the Mac app or in a container, and how to stop it. Every `galopin run` and `galopin serve` now opens the loopback connectors endpoint (port 41970 by default, behind a secret, Cerea connectors only while the Workspace switch is on).
- **New:** on a phone, long-press in the terminal selects text, with handles and Copy, like a native terminal app.

## v0.64.1 — 2026-11-24

Pins: Cerea `0.64.1` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.34.0`, opencode `2.4.1`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. **On computers:** update galopin (the Upgrade button, or the usual command); it installs opencode 2.4.1 when galopin's own copy is older.

- **galopin:** works with opencode `2.4.1` as well as `2.3.0` (#352): it reads 2.4's `<background-result>` subagent reports, waits for 2.4 to load its models, connects the MCP servers 2.4 leaves unstarted before a turn, and asks before running 2.4's new `automation_*` tools. The pinned opencode moves to `2.4.1`.

## v0.64.0 — 2026-11-23

Pins: Cerea `0.64.0` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.34.0`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. **On computers:** update galopin (the Upgrade button, or the usual command) to get the new launch commands; a `galopin launch` against a galopin service still running the older version asks you to restart it (`systemctl --user restart galopin`).

- New: **`galopin launch goose`, `galopin launch vibe` and `galopin launch claude`** start your own goose, Mistral Vibe or Claude Code wired through galopin's local proxy (the gateway's models, the same billing group, no Cerea link), like `launch opencode`. goose and Vibe get a temporary config built from the one galopin's supervised engines use; Claude Code is pointed at the gateway's Anthropic endpoint with environment variables and a temporary `--settings` file. Your own goose, Vibe and Claude Code configuration is never modified, other providers' keys are removed from the tool's environment, and the tool is not supervised (no Plan/Ask/Auto, no review log). Update galopin on the computer to get it.

## v0.63.0 — 2026-11-22

Pins: Cerea `0.63.0` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.34.0`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. **On computers:** update galopin once with the usual command (the Agents panel shows it); after that, later updates can be started from the new Upgrade button.

- New: **Upgrade button** on a computer whose galopin is outdated. In the Agents panel, an online computer running galopin as its systemd user unit gets an **Upgrade** button (with a confirmation) instead of the curl command: galopin upgrades itself, keeps its pairing and settings, and the card shows "Upgrading…", then "Updated to vX" (or that it did not complete, with the log's location). A Mac with the connector app or a launchd service, Docker, a hand-started galopin, an older galopin and a computer enrolled with `--no-remote-upgrade` keep showing the instructions that fit them. **This is a new remote code path** (the computer downloads and runs the installer Cerea serves, as if pasted by hand): it is on by default, except on a computer that denies both the terminal and the command shell, where it is off until `--allow-remote-upgrade`; `--no-remote-upgrade` (or `galopin policy set --no-remote-upgrade`, effective at once) turns it off anywhere. **To use it on a computer:** upgrade galopin once with the usual command; galopin reports the capability from then on.

## v0.62.1 — 2026-11-22

Pins: Cerea `0.62.1` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.34.0`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. Nothing to do on computers.

- Changed: a new chat has its message box at the bottom again, as in a chat with messages; the greeting and suggestions are centred above it.
- Fixed: on a phone the logo no longer sits off to the left when the greeting wraps onto two lines; it is centred above the greeting.
- Fixed: links in replies that point nowhere (for example a note app's internal link such as Joplin's `:/<id>`) now show as plain text instead of a broken link. Only web addresses, e-mail and phone links, links within Cerea and in-page anchors are clickable.

## v0.62.0 — 2026-11-22

Pins: Cerea `0.62.0` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.34.0`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. Nothing to do on computers.
The gateway runs two migrations on start (`0089`, `0090`); on a large usage ledger the first briefly blocks new usage rows until it commits, so update in a quiet moment.

- New (gateway): **quotas per provider or model.** A quota rule can be limited to one provider or one model ("OpenAI at most €500 a month", "each user at most €20 a month on Anthropic"). When it is reached the request is refused with a message naming the provider or model; it is never quietly sent to another provider. See Pystino's *Accounting and quotas*.
- New (gateway): **`GET /metrics`** in Prometheus format, off by default. Set `GATEWAY_METRICS__ENABLED=true` and `GATEWAY_METRICS__TOKEN` (at least 16 characters, `openssl rand -hex 32`) in `.env`, then scrape `127.0.0.1:${GATEWAY_PORT}/metrics` with `Authorization: Bearer <token>`. The proxy answers 404 for `/metrics` (and `/chat/metrics`), so it is never reachable from the public origin.
- Fixed (gateway): a routed alias with a model-level quota on a later target no longer fails when the first target is down.
- Changed: in the code terminal, **Select text** and **Copy** no longer cover the output. On a computer they sit in a slim bar under the terminal, with a hint that Shift+drag (Option+drag on macOS) selects while a program uses the mouse; on a phone they are in the special-keys panel.

## v0.61.2 — 2026-11-21

Pins: Cerea `0.61.2` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.33.6`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. Nothing to do on computers.

- Fixed: a reply's info panel (and other per-message controls) no longer closes by itself right after the answer finishes, and sending right after a reply needs no resync.
- Internal: the chat page now proposes the ids of the messages a send creates and the server stores exactly those. The gateway usage tag of a turn now names its conversation too.

## v0.61.1 — 2026-11-21

Pins: Cerea `0.61.1` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.33.6`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. Nothing to do on computers.

- Fixed: sending a message right after a reply, especially one that used tools, no longer fails with "An error occurred". Stop, Retry, edit and Continue right after a reply work too, and nothing is charged twice.

## v0.61.0 — 2026-11-21

Pins: Cerea `0.61.0` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.33.6`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. Update computers with `galopin upgrade`.

- **Agents can work across a user's computers.** An agent on one computer can list, read, message and start sessions on another computer of the same user. This matters most with cloud workspaces, where each workspace is its own computer. It always asks first: a card shows exactly what will be sent and where, and offers Allow once or Reject (there is no "always" for another computer). Nothing is sent until the user allows it in Cerea. It only ever reaches the same user's computers, never another user's. Plan refuses it, the Auto reviewer never decides one, and a session started this way begins on Ask and does not report back. A message arrives marked as coming from an agent on another computer. It is on by default, with a switch for each user under Workspace, Agents, "Let my agents talk to my other computers"; an administrator can turn it off for everyone with `CODE_RELAYED_COORDINATION_ENABLED=false`, and a computer's owner can refuse it there with `galopin policy set --no-relayed-coordination`. Both computers need `galopin upgrade`; an older computer keeps working with its own sessions only.
- **For operators: new `CHAT_REPLICAS` setting.** Relayed coordination needs a single chat server. Leave `CHAT_REPLICAS` unset (or 1) for one chat server; if you run more, set it to the count, and computers connected to another replica are reported as unreachable.

## v0.60.7 — 2026-11-21

Pins: Cerea `0.60.7` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.33.6`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`.

- Fixed: users could not copy text from the terminal on a phone. A touch never produces the mouse events the terminal's own selection listens for, and the phone layout deliberately keeps taps and swipes away from it. The terminal now has a Select text button that opens its output (scrollback included) as plain text, where the phone's long-press selection and copy menu work, with Copy all and Copy visible screen buttons. A selection made with the mouse on a computer gets a Copy selection button.

## v0.60.6 — 2026-11-21

Pins: Cerea `0.60.6` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.33.6`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`.

- Loading screens, second pass. Settings → Application now appears in one step: the document reader row, the background-access section and the gateway address used to pop in a moment after the rest, shifting what was below them; the pane now shows a placeholder and reveals complete. Settings → Usage and Notifications likewise wait for all their requests before showing, the Voice and Connectors admin panes fetch their lists together, and admin Services and Knowledge use the same placeholder as the other panes. Opening an agent session shows message-shaped placeholders (nothing at all if it opens quickly), then the whole transcript at once, at its newest message. The model and effort menu on an agent session shows placeholder rows while its lists load, then models and effort levels together. A knowledge base opened from the list or by its address shows a placeholder and then its details and documents together, instead of a blank pane.

## v0.60.5 — 2026-11-20

Pins: Cerea `0.60.5` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.33.6`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`.

- Audio attachments: `.opus` and `.m4a` files (and the audio-only MP4 and 3GPP files phones record) are accepted again. Users attaching them for transcription got "unsupported" before anything was transcribed, because of how the file's type was named (Opus in Ogg, Android's `audio/mp4a-latm`, or no type at all). Dictation takes the same names. Audio Cerea cannot take now says why and which formats work (MP3, M4A, WAV, OGG/Opus, FLAC, WebM); raw AAC asks for an export as M4A or MP3.
- A turn that made several tool calls at once now waits for all of them before continuing. When a fast code result arrived while a slower connector call of the same step was still running, the turn used to carry on without the slow call's answer. Users see one continuation with every result, an approval is applied by the server even if the tab was closed, and Stop ends the whole step.
- Pystino 0.33.6 is included. Admin privacy: for what users may add, the rules now say explicitly "any type" or "only these types". Read rules no longer have "Redact with": the migration drops it from existing read rules and records each one in the admin audit log.

## v0.60.4 — 2026-11-20

Pins: Cerea `0.60.4` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.33.5`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. Update computers with `galopin upgrade` (a reply cut short by a connection drop now corrects itself).

- Code panel: a reply that was cut short by a brief connection drop now corrects itself on screen. After the drop, users could keep seeing a truncated answer until they reloaded; the final text now replaces it by itself. A removed step no longer reappears after a reconnect, and two overlapping recoveries can no longer undo each other.

## v0.60.3 — 2026-11-20

Pins: Cerea `0.60.3` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.33.5`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. Update computers with `galopin upgrade` (a reload during an agent turn keeps the reply's text).

- Photos attached to a message now load together. A conversation with several large pictures used to show them one after another, each downloading the full-size original; now every picture shows as a small, light version in a tile of fixed size with a soft shimmer, and they appear at the same time. The full picture still opens when users click it.
- Fixed: reloading the page during an agent turn no longer leaves an empty reply. The turn's text so far is kept when the computer resyncs, and the reply continues to fill in.

## v0.60.2 — 2026-11-20

Pins: Cerea `0.60.2` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.33.5`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. Nothing to do on computers.

- Fixed: photos from a phone reached the model sideways and too small. Cerea now turns an image upright by its EXIF orientation before sending it, and sends up to 2048 px on the longest side (it was 1024) and about 5 MB per image (it was 1 MB), never enlarging, with JPEG quality lowered before size. Together the images of one request (attachments and the pictures the assistant looks at) stay under 45 MB, shrinking the oldest first so the newest keep full detail, and an image above 100 megapixels is refused. A photographed page of small print, such as a table of 7-digit codes, is now legible to a vision model. Change the limits per model with `imageLimits` in a `MODELS` entry (`maxWidth`, `maxHeight`, `maxSizeInMB`, `totalBudgetMB`, within 256-8192 px, 0.25-20 MB and 45 MB).
- Fixed: attaching several photos on a phone pushed the message box and the send button off the screen. Attachments now show as one small row of thumbnails above the message box that scrolls sideways, so the box and the send button stay in view however many files users attach.
- New: the assistant can look at an image itself. A new `view_image` tool shows a picture of the conversation (an attachment, or a file it made) to a model that can see images, optionally one region cut from the full-resolution original (`crop`) or turned (`rotate`), so it can zoom into dense print. Images the assistant saves from code are shown to users, not to the model, and it is now told to use `view_image` to see them.
- Interface: screens no longer fill in piece by piece. While a list or settings page loads, it shows shimmering placeholder lines the size of the real content (and nothing at all if the data arrives within a moment), then the whole page appears at once with no jump. This covers the chats, artifacts, projects and knowledge lists, the sidebar's projects and computers, the Agents pane, the settings and administration pages, and the greeting on the new-chat page. Refreshing a page that is already open keeps what is on screen. Users who prefer reduced motion see the placeholders without animation.

## v0.60.1 — 2026-11-19

Pins: Cerea `0.60.1` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.33.5`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. Nothing to do on computers.

- Fixed: sending a file to a connector could send the wrong file or a piece of text. When a file the user attached and a file the assistant made had the same name, the attachment was silently sent; a file reference written as text was committed as literal text; and the assistant could not tell which file went out. A reference to `/mnt/data/<name>` now sends exactly what the code sandbox has at that path (the latest version), `"original": true` sends the user's upload as it was, and `/mnt/output/<name>` sends the newest file the assistant made. A reference written as text is refused, two uploads with the same name are told apart, and each result says which file was sent. The assistant is also told to send an attachment as it is, not to recreate it.

## v0.60.0 — 2026-11-19

Pins: Cerea `0.60.0` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.33.5`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. Update computers with `galopin upgrade` (the secret-value check).

- **Files in connector calls.** A connector argument can now refer to a file of the conversation (`{"$file": "name"}`, or with `"encoding": "base64"`) instead of carrying its content in the call, so the assistant can send a large file, such as an image or a drawing, to a connector without running out of reply space. Only the conversation's own files resolve, at most 8 MB each; a file a privacy rule withheld never does. When a call is cut short for size, the assistant is now told why and what to do, and reading a long output back from the sandbox says its total length and suggests reading in slices.
- **A command that carries a secret's value always asks you.** Before a command that sends something off the computer runs (`curl`, `wget`, `nc`, `ssh`, `scp`, `rsync`, a package publish, a `git push` to a new remote, any URL), the computer checks whether it contains the value of a secret kept there: the values in the workspace's `.env*` files and in credential files such as `~/.aws/credentials` and `~/.npmrc` (12 characters or more, also base64, URL-encoded or hex). On a match the card always reaches you, in Auto and Allow too, and says which key and file, never the value. Connector and web calls whose arguments carry a value are checked the same. Everything is checked locally. Update the computer with `galopin upgrade`.
- **Withheld files.** An image a privacy rule refused for vision is now withheld like a refused document (never mounted or read), and the owner of a conversation can save their own withheld file with a "Download (withheld)" click: a one-time token, valid 60 seconds, and unreachable from tools, connectors and the code sandbox.
- Chat: the composer's model pill shows only the model name, not the effort level (set it from the pill's menu as before). On a phone the permissions chip next to it is no longer faded at the edge; a long model name is shortened first.
- Fixed: a chat whose turn failed right after a slow tool call overlapped a newer run (for example a 401 from the model) could spin the page in a re-attach loop, hiding Retry and Continue. An overtaken run no longer overwrites the message or the event log, conversations reconcile with the server's turn state, a re-attach that ends with nothing new backs off, and the reaper now closes turns stuck running or awaiting input with nothing behind them.
- **Large attachments.** Cerea refuses, before sending and on the server, a message whose files together exceed 90 MB (the request limit is 100 MB), and builds the document-reading request with fewer copies of a large file in memory. Needs Pystino 0.33.5 or later (its document reader now accepts up to 32 MiB, was 25 MB, so a 25-30 MB attachment is read; `EXTRACTOR_MAX_BYTES` changes it).

## v0.59.1 — 2026-11-19

Pins: Cerea `0.59.1` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.33.4`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. Nothing to do on computers.

- Chat: the "Using tool…" line under the composer is gone; it made the composer jump mid-turn. The tool still shows in the message.

## v0.59.0 — 2026-11-19

Pins: Cerea `0.59.0` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.33.4`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. Nothing to do on computers.

- **Background tones: Warm is the new default, Neutral is the pure greys, and the dotted background is gone.** Warm is a faint off-white and grey, and it is what you get if you never chose a tone. Neutral is back to plain greys, and stays as you picked it if you had chosen it. Cool is unchanged. If you had picked the Dots background, your pages now show no pattern; Glow and Bold are still there.
- **A calmer composer.** The box now shows just three controls: **+** (attach and more), the **model** picker and a **shield** for permissions. The shield is a plain icon while the chat asks before using the web or a connector, and shows **Allow** when it does not; click it to choose, or open **Per-tool settings…**. The **Web search** and **Asks first** chips are gone. A new chat opens with the greeting and the box in the middle, and the box moves to the bottom once the conversation starts. The sidebar and the text sizes are quieter and more consistent too.
- **Web search is always on, with an opt-out.** The assistant searches the web whenever an administrator has set up search; there is no per-chat switch any more. If you would rather it did not, turn off **Use web search when available** in **Settings → Application**. It is on by default, including for accounts that never chose, and it applies to all your chats. A project that turns web search off in its defaults still keeps it off for its chats.

## v0.58.0 — 2026-11-19

Pins: Cerea `0.58.0` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.33.4`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. Nothing to do on computers.

- **Attach any text file.** A file is accepted if its content is text, whatever its extension: `.drawio`, `.excalidraw`, `.toml`, a `Makefile`, a log. The file picker no longer filters by extension, and dropping or pasting a file of an unfamiliar type is no longer turned away by the browser; Cerea reads the bytes, passes text to the model under its own file name and says "This file type isn't supported" for binary it cannot use. Chat, coding-agent attachments, project documents and knowledge bases share the rule.

- **Mistral Vibe is a coding engine.** Pair a computer with **Coding engine → Mistral Vibe** (under Advanced in the Pair dialog, `galopin enroll --engine vibe`) and it runs Mistral Vibe through galopin's own proxy: the gateway's models and billing, nothing sent to Mistral directly. The install line fetches the pinned Vibe release with `uv` from a lock that pins every package by hash. Vibe runs in galopin's own home (never your `~/.vibe`), asks before every tool call so Plan, Ask, Allow and the fixed floor apply, offers none of its own auto-approve modes, and never loads a repository's `.vibe/` config. The Agents panel names the engine and shows its mark. Two fixes help every ACP engine: an ask that names only a call id is now completed from the call's own announcement (so its class, path and card are right), and reopening a session while the previous agent process is still shutting down waits for it instead of failing. Not in the Docker image.

- **A turn that fails part-way keeps what it wrote, and you choose what happens next.** When an answer stops on an error (a spent allowance, an upstream failure, the turn limit), the text and tool steps produced so far stay on screen with the error beneath them, and the assistant is sent exactly what you see. **Retry** answers again from scratch, and the failed attempt is not shown to the assistant. **Continue** keeps it and asks the assistant to go on from where it stopped. Fixes a failed attempt being invisible to you but still read by the assistant, and Anthropic models failing with `This model does not support assistant message prefill`: a request now never ends on an assistant message.
- **Cerea speaks Italian.** The whole interface is available in Italian (Italiano). It follows your browser's language until you choose one in **Settings → Application → Language**, where **Use my browser's language** goes back to following it. Dates, times, numbers and relative times use the chosen language's conventions. The assistant's own prompts, the documentation and the Authelia sign-in pages stay in English.

## v0.57.0 — 2026-11-17

Pins: Cerea `0.57.0` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.33.4`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. Nothing to do on computers.

- **Long artifact work stays small.** The assistant no longer gets every old version of an artifact back on each turn: past artifact operations in the history are one-line notes (`[artifact "Deck" (slides) → v7: updated]`), the current version of the artifacts in use comes once after your last message, and a new `read` command on the artifact tool fetches any other artifact or an earlier version. The notes are the same every turn, so the cached part of the conversation stays valid. The assistant is told to edit with `update` and touch only what changes. Nothing stored changes: the panel, versions and exports are as before.

## v0.56.1 — 2026-11-17

Pins: Cerea `0.56.1` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.33.4`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. Nothing to do on computers.

- **Settings → Review log says when your agents sign-in has expired.** It no longer shows "Something went wrong (401)": it says "Your sign-in for agents has expired" with a **Sign in again** button (the same forced re-login /code uses). The Administration review log does the same.
- **Delete older versions on the artifact lists.** The project page's artifacts list and the Artifacts tab on /chats have it in each row's ⋯ menu, for artifacts with more than one version. Same confirmation and result text as the side panel; the row's version count updates.
- **"Update galopin" only when galopin changed.** A computer is flagged only when its galopin is older than the last release that changed galopin (`agent/LAST_CHANGED`), not on every Cerea release. `scripts/release/galopin-last-changed.sh X.Y.Z` keeps the file right for a release commit and `release.sh` checks it. A galopin below `MIN_SUPPORTED_GALOPIN` gets a stronger "update needed" warning.

## v0.56.0 — 2026-11-17

Pins: Cerea `0.56.0` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.33.4`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. Nothing to do on computers.

- **Delete older versions of an artifact, and a per-deployment version limit.** The artifact panel has **Delete older versions**: it asks first, deletes every version except the current one and says how many went. A version with an active share link is never deleted ("N versions deleted; M kept because they are shared"). Old cards in the chat that pointed at a deleted version say "This version was deleted" and link to the current one; a file version's stored bytes are freed. Administration → Storage has **Versions to keep per artifact** (also `ARTIFACT_MAX_VERSIONS`, empty or 0 = unlimited, the default; the administrator's value overrides it): older versions beyond it are removed by the hourly sweep, with the same exception for shared versions. New `.env` key `ARTIFACT_MAX_VERSIONS`. Nothing to do on computers.

## v0.55.2 — 2026-11-17

Pins: Cerea `0.55.2` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.33.4`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. Nothing to do on computers.

- **Phone: a new artifact version no longer covers the chat.** On a phone, creating or updating an artifact leaves the panel closed; the card in the message shows the latest version with a small "Updated" hint, and a tap opens it. A panel you already have open still follows the newest version, and desktop is unchanged. Nothing to do on computers.

## v0.55.1 — 2026-11-17

Pins: Cerea `0.55.1` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.33.4`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. Nothing to do on computers.

- **Phone terminal: tap to type.** On a phone, tapping the terminal opens the keyboard; swiping still scrolls the scrollback and never opens it. The **Type** and **Done** keys are gone (the keyboard closes with the phone's own key or a tap outside). The extra-keys row is otherwise unchanged. Nothing to do on computers.

## v0.55.0 — 2026-11-17

Pins: Cerea `0.55.0` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.33.4`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), optionally run `./configure` to choose where public share links live (default: the `/s` path); a `share.` subdomain is recommended for public links, then `docker compose pull && docker compose up -d`. Sharing is on by default (`ARTIFACT_SHARING_ENABLED`); turn it off in Administration → Storage or with `ARTIFACT_SHARING_ENABLED=false`. Nothing to do on computers.

- **Share links for artifacts, with a safer address for public ones.** A user can now make a link to one frozen version of an artifact (Share link… in the artifact panel; ADR 0120), to signed-in users of the deployment or to anyone, with an expiry. **Signed-in links always use the path on the app's origin** (`/s/<token>`, with the visitor's session). `./configure` asks where **anyone's** links live: a **subdomain** (`--share-mode subdomain`, recommended: `share.<host>`, which the proxy routes to the chat's public share handler only, with no app shell and no cookies in either direction, so a public page never runs next to the app's session; it needs its own DNS record, and with `acme` a certificate it requests itself) or the **path** (`--share-mode path`, `/s` by default, `--share-path` changes it). `--share-host` names the subdomain. Choosing a path prints: "Public (anyone) links to HTML artifacts would run on this site's own origin, isolated only by the browser sandbox. A subdomain is safer for public links: it keeps shared pages away from the app's cookies and makes phishing under your domain harder. Signed-in links always use the path." Links are on unless `ARTIFACT_SHARING_ENABLED=false` (`--no-sharing`); an administrator's toggle in Administration → Storage overrides that once set. Off, every link answers "not available" and is kept, so turning sharing back on restores them. New `.env` keys: `SHARE_MODE`, `SHARE_SITE_ADDRESS`, `ARTIFACT_SHARE_ORIGIN`, `ARTIFACT_SHARE_PATH`; the proxy's configuration changed (`caddy/share/`), so `docker compose up -d` recreates it. **Existing installs** are unchanged until you run `./configure --share-mode subdomain` (or `path`): until then links work at `/chat/s/<token>` on the app's own origin.

## v0.54.4 — 2026-11-17

Pins: Cerea `0.54.4` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.33.4`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. Nothing to do on computers.

- **Pair a computer, Docker: Keep it running always shows its command.** In Docker, **Keep the pairing across restarts** is now ticked by default (untick it for a throwaway container), so the first run already carries the saved pairing, and step 3 always prints the detached `docker run -d --restart unless-stopped …` command with its undo line. With the box unticked it adds a line above the command saying to tick it and run the first command again first. Step 1 also warns not to start the interactive first run with `-d --restart`, because a container that cannot sign in would restart in a loop.

## v0.54.3 — 2026-11-17

Pins: Cerea `0.54.3` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.33.4`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d` (the bundled Authelia gets higher token-endpoint rate limits; if you customised `authelia/configuration.yml`, see the bullet below). **On computers:** `curl -fsSL <your-cerea>/galopin/install.sh | sh -s -- --upgrade` for `galopin service`, file upload/download/zip, the sign-in backoff and the one-galopin-per-pairing lock; on a Mac, also update the Cerea connector app.

- **One list of connectors for your agents.** Workspace → Agents → **Connectors your agents may use** is now the only place you choose them: your Cerea connectors and, under each computer's name, that computer's own servers. A coding session inherits the list and can only turn items off for itself (its Permissions sheet says "from Workspace → Agents"); every call still goes through its Plan, Ask, Allow or Auto word. One switch, **Apps on my computers may use these connectors too (their own approvals apply)**, on by default, lets goose Desktop, Claude Code in a terminal and other apps use the list's Cerea connectors through galopin. A project's connectors now narrow the list for the sessions it starts. **The two earlier lists were merged** on first start: your list is what your local-agents list and all your sessions had on, nobody loses reach, and sessions start with nothing turned off. A connector's line is now its own description (the administrator's, or what its server says about itself), plain and cut at a word, instead of its first tool's description; a server on your computer shows its proper name with its id beside it, and the lists sort by name.

- **Coordination is governed by Workspace → Agents (the Agents row); the per-session Coordination switches are gone.** Finding, reading, messaging and starting sessions follow the session's step (Plan refuses, Ask asks, Allow runs) and, on Auto, the `agents` row (Runs runs, Reviewer or You is a card). The shield's sheet and the schedule editor lose their Coordination options, Cerea stops sending `session.grantCoordination` (a deprecated no-op in galopin, which no longer offers `coordinationGrant`), and a scheduled run's header no longer carries a `coordination:` field. On Auto, the no-model and reviewer-unavailable lines now also show under the composer.
- **Auto says when it has no reviewer decision model.** With no decision model, the shield's sheet on Auto reads "Auto: no reviewer decision model defined, falling back to Ask", and in Workspace → Agents the Reviewer choice is disabled with the same reason; a kind already saved as Reviewer stays as saved and is marked as currently asking.
- **A workspace opens its own screen, with Terminal and Files, no session needed.** Clicking a workspace in the Agents panel shows its sessions, a **New session** button, and **Terminal** and **Files** buttons at the top right (on a phone, behind the Panels button, as in a session). The terminal starts in the workspace folder and the file browser is rooted there. A button is hidden when the computer, its policy or the deployment does not offer it. Nothing about the permissions changed: the same machine policy (`terminal`, `files`, `fileDeny`, `fileWrite`) and workspace confinement apply.
- **Editing files from Cerea is clearer.** The pairing dialog's box is now **Edit files from Cerea**, ticked by default (saving was already on by default on every new computer, but the old "Allow saving files" box looked off; unticking now prints `--no-file-write`). When the browser is read-only it now says why and how to turn saving on. `galopin policy set --allow-file-write` turns saving back on for an existing computer (existing computers keep the setting they were enrolled with; `--no-file-write` still turns it off), and `galopin enroll --allow-file-write` stays accepted and does nothing. The kit now passes `CODE_FILES_ENABLED` and `CODE_FILE_WRITE_ENABLED` through (both on unless exactly `false`); before, a kit deployment could not set them.
- **galopin no longer locks itself out of the sign-in server.** Authelia rate-limits its token endpoint (defaults: 50 requests per 10 minutes, 100 per hour, for everyone together), and galopin used to retry a refused refresh every 30 seconds and to poll the device-code sign-in every 5, so a deployment could answer "Too many requests" (`temporarily_unavailable`) to every computer. The kit's `authelia/configuration.yml` now sets `server.endpoints.rate_limits.openid_connect_token` to 120 per minute, 600 per 10 minutes and 2000 per hour (Authelia 4.39 has no limit key for the device-authorization endpoint); `docker compose up -d` after the kit update applies it (add `--force-recreate authelia` if Authelia was not recreated). **If you changed `authelia/configuration.yml` yourself,** the update keeps your copy: add the `server.endpoints.rate_limits.openid_connect_token` block by hand (docs/agent-machines-reference.md, "Too many requests"). On computers (`--upgrade`), galopin honours `Retry-After`, else backs off from 30 seconds to 10 minutes and says so in its log; the device-code sign-in slows its polling and keeps the code alive instead of failing; and only one galopin can run per pairing (a second one, or `galopin enroll` under a running agent, stops with a message naming the first's PID). The Mac app stops its service while it pairs.
- **Upload files and folders from the file browser.** The Files pane (in a session and on a workspace screen) has **Upload** and **Upload folder** buttons and takes files or whole folders dropped on its list: any file type up to 200 MB each, sent in chunks with progress and a Cancel, into the folder you last opened, with a folder keeping its structure (up to 5,000 files and 2 GB at once). If files already exist, one prompt asks "N files already exist: Replace all / Skip existing / Cancel". The deny list, the workspace confinement and the computer's `fileWrite` setting apply as for saving. **Computers need the galopin update**; an older galopin hides the actions.
- **Download files and folders from the file browser.** A download icon on each file row and a Download button in the open file save any file type up to 500 MB (streamed, never held whole); **Download as zip** on a folder saves it as a zip up to 20,000 files and 2 GB, built while it streams, with symlinks not followed and deny-listed files left out and listed in a `SKIPPED.txt`. Only reading is needed. Cerea serves them as attachments with a safe content type (never rendered). **Computers need the galopin update**; an older galopin hides the actions.

- **The Pair a computer dialog helps keep galopin running.** A third step, **Keep it running**, prints `galopin service install` (a systemd user service on Linux, a LaunchAgent on macOS): galopin starts at login and restarts if it stops. `galopin service status` and `galopin service uninstall` show and undo it; flags for `run` go after `--` to keep an engine or machine name. On Linux the dialog also shows the `loginctl enable-linger` line for servers; for Docker it prints the detached `docker run -d --restart unless-stopped` form after the interactive sign-in run. **On computers:** update galopin first (`curl -fsSL <your-cerea>/galopin/install.sh | sh -s -- --upgrade`), because the command is new in galopin.

## v0.54.2 — 2026-11-16

Pins: Cerea `0.54.2` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.33.4`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. **On computers:** `curl -fsSL <your-cerea>/galopin/install.sh | sh -s -- --upgrade` for the ACP improvements (Claude Code and other ACP agents).

- **The ACP backend covers the current Agent Client Protocol, so Claude Code (`claude-agent-acp`) works end to end.** Sessions started outside Cerea, such as in the Claude Code terminal, are listed (paged) and open with their history; opening a very large session no longer floods the link or breaks the view (the replay is quiet, tool calls are always named, and the history is served in pages, newest first). Mode and model selectors follow the agent's config options; the context meter and cost read the agent's usage updates; attachments follow the agent's prompt capabilities (images, embedded files); deleting a session also removes it from the agent's list; a cancelled turn ends quietly and a turn stopped by a token or request limit says so. docs/agent-machines-reference.md has a "Running Claude Code over ACP" section.
## v0.54.1 — 2026-11-16

Pins: Cerea `0.54.1` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.33.4`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. Pystino 0.33.4 adds vLLM, SGLang and llama.cpp provider presets, a server probe that proposes a self-hosted model's window and capabilities, and a default reasoning effort per model (migration runs on start). Cerea now reads the gateway's context window for every model.

- **A large markdown or text file is read, not parsed.** A long chat export or document that became a pointer was parsed with code and the turn stopped. The assistant now classes the content from its name and sample: prose is read (answered from its start and a longer end, asking what to pick up when it resumes an earlier conversation), and only data is queried with code. For prose with no reported context window, the inline limit is raised to 200,000 characters. The chat now reads the gateway's `context_window` (it only read the HF router's per-provider `context_length`, so every gateway model fell back to the default window), and an attachment whose text is inlined says so and tells the assistant not to re-read it with code.
- **The `galopin` container image is now multi-arch (linux/amd64 and linux/arm64).** `ghcr.io/<owner>/galopin:X.Y.Z` and `edge` are one manifest list, so Docker and Apple's `container` CLI on an Apple-silicon Mac run it natively instead of under emulation. Same contents on both (opencode 2.3.0 is checked against its recorded arm64 checksum); the release's anonymous-pull check now verifies both platforms. docs/agent-machines-reference.md has a short macOS `container` note.
- **Web search with a model that cannot use tools no longer confuses users.** Search is only offered as a tool call, so a model without tools could not search while the switch looked on. The composer now shows the Web search switch as unavailable for such a model, with the reason, and the assistant says plainly that it cannot search instead of "I can't search the web". When search is off but a backend is granted, the assistant tells users to turn on the switch.

## v0.54.0 — 2026-11-16

Pins: Cerea `0.54.0` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.33.3`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. **On computers:** `curl -fsSL <your-cerea>/galopin/install.sh | sh -s -- --upgrade` (the larger browser page limit, the billing-group pairing fix); on a Mac, also update the Cerea connector app. Existing deployments keep their upstream and their `CODE_AGENTS_ENABLED`; run `./configure --agents` to turn coding agents on.

- **Fresh deployments start with no provider.** `GATEWAY_UPSTREAM__BASE_URL` no longer defaults to Cortecs (`.env.example`, compose and `./configure` all leave it empty): the gateway starts with no provider and you add providers in the Pystino console. `./configure` asks for an upstream base URL as an optional question (empty is fine; the key is asked only with a URL); the `generic` preset still needs its endpoint. Existing deployments keep the provider they have: their `.env` is unchanged.
- **`./configure` turns coding agents on for a fresh install.** Pystino allows coding agents by default, but `CODE_AGENTS_ENABLED` stayed empty, so users saw agents in the console and no Agents tab in the chat. `./configure` now asks "Coding agents (galopin on users' computers)?" with yes as the default (flag `--agents` / `--no-agents`; a fresh non-interactive run is on too, except when an external IdP offers no device flow), keeps the answer on re-runs, and says access is controlled per group in the Pystino console. **Existing deployments** are not changed: set `CODE_AGENTS_ENABLED='true'` in `.env` yourself (or run `./configure --agents`).
- **`./configure` helps users who have no domain name.** The public-origin question now shows examples (a DNS name, an IP with TLS `internal`, or an IP as a free sslip.io name with `acme`). Typing `http://…` no longer ends in a bare refusal: it suggests the `https://` form of the same host, and the sslip.io form for an IPv4 host (Enter accepts the first). An `https` origin with port 80, 433 or 4433 asks "did you mean 443?" before it is accepted. `--origin` behaves as before, with the same suggestions in the error. README: new "No domain name" section.
- **macOS app: pairing no longer fails with "pick a billing group ... reading input: EOF" when you have two or more billing groups.** `galopin enroll` asked for the group on a keyboard the app does not have. With `--yes`, or when stdin is not a terminal (the app, a script, the container), `enroll` now never prompts: it uses your Pystino default group, or fails naming the groups and saying to pass `--group NAME` or set a default in the console. When pairing as a coding-agent computer, the app now shows a native list after sign-in (default preselected), so you sign in once; it passes the new `--group-choice-cmd` flag, which any program can use the same way. **On computers:** update galopin and the Cerea connector app (`curl -fsSL <your-cerea>/galopin/install.sh | sh -s -- --upgrade` for galopin; run the app install line again for the app). The app and galopin are updated together: an old galopin does not know the flag the new app passes.
- **Attachments up to 30 MB** (was 10 MB), for decks with images and long Word files. The limit covers chat, the Code panel's attachment upload, a project's documents and "add from a link"; audio stays at 25 MB, the transcription service's own cap. Files now travel as binary form data, and the app's request limit (`BODY_SIZE_LIMIT`) is **100 MB** (was 40 MB) so several large files fit in one message. A file the local document reader will not take (over 25 MB, its own limit) is still stored, with a note that it was kept without text. The sandbox mounts files up to 30 MB (was 20), and the Office preview and conversion limit is 30 MB (was 20).
- **Archive a chat.** A chat's `⋯` menu (sidebar, and the Chats page rows) has **Archive**: the chat leaves the sidebar, the Chats page and project lists at once, without being deleted. A new **Archived** tab on the Chats page (`/chats?tab=archived`) lists them with search, and each row offers **Unarchive** and **Delete**. Sending a message in an archived chat unarchives it. Archiving a project chat takes it out of the project and unarchiving does not put it back. Archived chats still count toward retention and export (`archivedAt`), and their artifacts stay in the Artifacts tab.
- **Large text reaches the model as a file it reads with code, not inlined.** A text attachment, an extracted document or a long paste that passes 25% of the model's context window (a pasted 20 MB of JSON used to overflow it) is no longer put into the prompt whole. The model gets its name, size, line count, a short sample of the start and end, and the path under `/mnt/data` (a paste is now a file there, `pasted-1.txt` or `.json`); it reads the file with code as far as it needs, and for prose it must read in full it asks you first whether to read in chunks (with sub-agents where the delegate tool is on). Where code cannot run, the model is told the content is too large for it and suggests a larger-window model or a shorter text. No setting; smaller content is inlined as before.
- **Browser use: long pages no longer stop a run with "the page was too large to read".** A page heavy in `<`, `>` and `&` (any HTML-like or markup-rich text) was counted by galopin six times larger than the browser runtime had measured, so a result well under the old limit hit the 1 MiB link cap and ended the task. galopin now passes messages through as written, and the link's message cap is **8 MiB** (was 1 MiB); the browser runtime's result bounds scale with it (one result up to 7.5 MB, was 900 KB). What the model reads of a page is unchanged (the snapshot and tool-text limits are a token budget, not raised). A result that still does not fit now reaches the model as an error it can act on (scroll, extract a part) instead of ending the run; this holds against an older galopin too. **On computers:** update galopin to get the larger cap (`curl -fsSL <your-cerea>/galopin/install.sh | sh -s -- --upgrade`); an older galopin keeps its 1 MiB cap and the older runtime it carries (results limited to 900 KB, long markup-heavy pages can still overshoot), but with this Cerea that overshoot is now an error the model reads rather than a stop.
- **`.jsonl` and `.ndjson` files can be attached.** Chat, agent sessions, project files and knowledge bases now take line-delimited JSON files and read them as text, like `.json`. Browsers give these files no usable type, so they are recognised by their extension.

## v0.53.1 — 2026-11-14

Pins: Cerea `0.53.1` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.33.2`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. **On computers:** `curl -fsSL <your-cerea>/galopin/install.sh | sh -s -- --upgrade` for the session-name fix.

- **Agent sessions without a name get one again.** On opencode 2 a new session starts with no name, and when opencode's own title step does not produce one (a provider that rejects it, a model that answers with nothing) it stayed nameless; the phone top bar then showed the folder path. A session now shows the first words of its first prompt until opencode names it (the real title replaces it when it arrives), and where a folder is used as a name the code panel shows only its last segment, never the whole path. New workspaces added without a name are named by their folder. **On computers:** update galopin to get this. opencode's title step itself was never blocked by the permission floor (it uses no tools).
- **Phones: content fades under the top bar instead of being cut off.** In chats and in the agent view, scrolled content (answer boxes with rounded corners) dissolves over about 20px at the top bar's edge instead of being clipped hard. Nothing is faded when you are at the very top, and desktop is unchanged.

## v0.53.0 — 2026-11-14

Pins: Cerea `0.53.0` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.33.2`, opencode `2.3.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. **On computers:** galopin now needs opencode 2: run `curl -fsSL <your-cerea>/galopin/install.sh | sh -s -- --upgrade` (keeps the enrollment and backs up `opencode.db`; add `--with-opencode` to install the pinned opencode). Moving from opencode 1.x is a hard migration: session history from 1.x may not carry over. Upgrades within opencode 2 keep history. Subagents now run in the background.

- **Agents on a phone: one top bar.** The session name with its status dot, and the side-panel button, now sit in the app's top bar between the menu and new-chat buttons instead of in a second row below it. The side-panel button now uses the same icon and look as the chat's. The name truncates to fit, and no empty padded block is left above the page; the desktop layout is unchanged.

- **Agents sidebar: the status dot is back on the left.** Each computer row shows its green (connected) or hollow (not connected) dot before the name again, instead of a computer icon.

- **opencode 2 on computers: subagents now run in the background (action needed on each computer).** galopin now drives opencode **2.3.0** (it was 1.19.3): opencode 2 replaced the server API, the plugin API and the permission rule format, and galopin is ported to all three. **On each computer running galopin, update opencode before updating galopin:** `npm i -g @opencode/cli@2.3.0`, or re-run the pairing dialog's install line with **Install opencode** ticked. (`opencode-ai` on npm is the 1.x line; opencode 2 is `@opencode/cli`.) A galopin that finds opencode 1.x says so and does not start. **Subagents (the `task` tool) now always run in the background:** the call returns the child's session at once, the parent's turn can end while children work, and when a child goes idle it reports to its parent, which may start a new parent turn (shown as an automatic message, never as something you typed). The children appear under their parent in the code panel (working, waiting for you, done); approvals a child raises appear in Needs you with the child's name and follow the session's Deny / Ask / Allow exactly as before. Stop interrupts the parent only: opencode leaves the children running, so stop them from their own rows. A scheduled run does not start while the session still has children working or waiting. A machine enrolled with `--no-background-subagents` has no subagent tool at all, and so does one whose `policy.json` lacks the `backgroundSubagents` field (a missing field reads as denied; `galopin enroll` writes `allowed` unless told otherwise). Machines move to opencode 2 by reinstalling, or upgrading, galopin and opencode: the generated `opencode.json` is read as is, but session history from 1.x may not carry over, so back up `~/.local/share/opencode/opencode.db` first if you want to keep it (opencode 1 cannot read it afterwards). Upgrades within opencode 2 keep history, and galopin's per-session state (mode, model, Deny / Ask / Allow, exceptions) keeps applying; this is tested. The container image already carries 2.3.0. Other differences: slash commands are all treated as repository commands (they ask for confirmation, and are refused if slash commands that run shell are off), because opencode 2 no longer lists a command's text; subagent results read `<subagent ...>` instead of `<task_result>`; the todo list stays empty (opencode 2 turns it off); `CLAUDE.md` is no longer read as an instructions fallback (use `AGENTS.md`); and a repository's `.opencode/plugins` is now also ignored when project config is off, which opencode 1 did not do. `--allow-project-config` can no longer be combined with `--allow-opencode-provider` (on opencode 2 a repo's own `enabled_providers` could then reroute your prompts); galopin also sets both of opencode 2's project-config switches, removes opencode's saved ("always") approvals at start, and applies the permission floor inside every agent.
- **Settings: the PyPI option is hidden with server sandboxes.** "Let code install extra Python packages" only concerns code run in the browser; when the model's code runs in the server sandbox (`CHAT_CODE_EXECUTION=server`), which never installs packages, the option is no longer shown.

- **Turn details count helpers.** The tokens and cost of a turn now include the calls of the
  helpers it started (the browser agent and delegated tasks), with a "Helpers" row for their
  share. When a turn ends, Cerea stores the gateway's settled cost for it, so the cost no
  longer drops the helpers' calls; the stream's sum is only provisional until then.
- **Scroll the terminal on a phone.** A vertical swipe in the code panel's terminal now scrolls the scrollback, with momentum, and on the alternate screen (vim, less, tmux) it scrolls the app like a mouse wheel. A jump-to-bottom button appears while scrolled up. Taps, horizontal page swipes and desktop wheel scrolling are unchanged.
- **Upgrade an existing galopin in one step.** `curl -fsSL <origin>/galopin/install.sh | sh -s -- --upgrade`
  (or `galopin upgrade`) stops galopin, backs up its state and opencode's database to
  `<config>/galopin/backups/pre-upgrade-<date>/`, installs the new galopin (the old one stays
  as `galopin.prev`) and the pinned opencode or goose, refreshes the browser runtime, and
  restarts the systemd unit. Enrollment and settings are kept. The Pair dialog and the code
  panel show the line for a computer whose galopin is older (galopin now reports the Cerea
  release it was built from; `galopin version`). See `docs/agent-machines.md`, "Upgrading galopin".

## v0.52.2 — 2026-11-13

Pins: Cerea `0.52.2` (chat, `cerea-documents`, `galopin`, `cerea-sandbox`, `cerea-sandbox-python`), Pystino `0.33.2`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. Fixes a security issue in the sandbox Docker proxy shipped in v0.52.1 (update if you run sandboxes). New optional shared sandbox budget; see `docs/sandboxes.md`. **On computers**, re-run the install line from the **Pair a computer** dialog; on a Mac, install the Cerea connector from this release's page.

- **A shared CPU and memory budget for server sandboxes.** `SANDBOX_TOTAL_MEMORY_MB` and `SANDBOX_TOTAL_CPUS` (empty is no limit) cap what all sandboxes may reserve together, so each can burst to its limit (say 1 CPU / 1 GB) while the sum stays within, say, 1.5 CPU / 1.5 GB. Each sandbox reserves `SANDBOX_EXEC_MEMORY_RESERVATION_MB` and `SANDBOX_EXEC_CPU_RESERVATION` (default: its limit); a new sandbox that would pass a total is refused and the chat falls back to the browser. The manager refuses to start when a reservation is above its limit or a limit above a total.
- **Optional hard cap: `SANDBOX_CGROUP_PARENT`.** Name a systemd slice you create once (`CPUQuota`, `MemoryMax`) and every sandbox runs under it; the socket proxy allows only that one slice. `./configure --check` warns when the slice is not defined on the host or Docker uses the cgroupfs driver. A sandbox killed for memory is released at once (the manager checks Docker's OOM flag after a failed call) and the model is told "the sandbox ran out of memory"; slice names that are systemd's own or nest oddly are refused. See "A shared budget" in the sandboxes documentation. Nothing changes unless you set these.
- **Server sandboxes: the model states its real limits and knows figures show in the chat.** The manager has a new token-protected `GET /v1/limits` (CPUs, memory, time limit and lease caps of a sandbox), which the chat reads, so `execute_code` on a server sandbox says "This sandbox has 0.5 CPU and 512 MB of memory" instead of guessing from `os.cpu_count()`, in local and remote mode alike; an older manager just omits the line. The `execute_code` description (server and browser) now says that matplotlib figures and PNG, JPEG, GIF or WebP images saved to `/mnt/output` are shown inline in the chat, so the model no longer offers only a download.
- **Security: the sandbox socket proxy forwards only what it checked.** It now forwards the canonical re-serialisation of the validated body and refuses a body that repeats a JSON key at any depth: before, a repeated `HostConfig` passed the check as one object while Docker merged both. It also refuses numbers that are not finite (`1e400` would have been forwarded as `null`, "no limit") and holds memory, CPU, process and stop-timeout values to whole numbers within the configured maxima. Also in this release: the manager refuses new sandboxes until its start-up clean-up of a previous run has succeeded, and keeps a sandbox's reservation counted while Docker cannot remove it.

## v0.52.1 — 2026-11-13

Pins: Cerea `0.52.1` (chat, `cerea-documents`, `galopin`, and the new `cerea-sandbox` and `cerea-sandbox-python` images), Pystino `0.33.2`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. Server sandboxes stay off until `./configure --sandbox local|remote` (the host needs gVisor, `runsc`) and `--code-execution server`; see `docs/sandboxes.md`. **On computers**, re-run the install line from the **Pair a computer** dialog; on a Mac, install the Cerea connector from this release's page.

v0.52.0 was tagged but never published: its kit pinned `mongo:8.0.37`, an image that does not exist, and the release check stopped before anything reached users. Everything below ships in v0.52.1.

- **Server sandboxes, step 1 (off by default).** The control plane of ADR 0115: a sandbox manager (leases of gVisor sandboxes with no network, bounded commands and files, per-user and total limits, an idle reaper, an audit log) and the restricted Docker socket proxy it reaches Docker through (only its own calls, only on labelled containers). One switch: `SANDBOX=off|local|remote`, set by `./configure --sandbox off|local|remote`. `local` runs them in this compose (the `sandbox` profile; `./configure` checks that `runsc` is registered with Docker and otherwise leaves the feature off), `remote` points at a manager on another host (`kit/sandbox/compose.yaml` runs one standalone). A mix of `SANDBOX`, the profile and the URL is reported by `./configure --check` and as a warning in the chat's log. Every service and sandbox has documented, configurable limits (`SANDBOX_*`, sized for a small host). A new image, `cerea-sandbox`, is versioned with the chat. See "Server sandboxes" in the documentation.
- **`execute_code` on the server (off by default).** With `./configure --sandbox local --code-execution server` (or `CHAT_CODE_EXECUTION=server` on a deployment with sandboxes on) the model's `execute_code` tool runs in a gVisor sandbox instead of the user's browser: Python 3.13 with numpy, pandas, scipy, scikit-learn, matplotlib, seaborn, the office libraries and no network, one sandbox per conversation with its variables kept between calls (released after about twenty idle minutes, and the model is told when it was), the conversation's attachments copied in as `/mnt/data/<name>` (never a file a privacy rule withheld), and files the code writes to `/mnt/output` coming back as the conversation's files and download cards. Same tool, arguments and result format. It falls back to the browser, logged, whenever `SANDBOX` is off or the manager is not answering. A new image, `cerea-sandbox-python`, is versioned with the chat (`SANDBOX_EXEC_IMAGE` picks another); per-sandbox memory defaults to 1024 MB, and the defaults are 8 sandboxes overall and 3 per user (see Sizing in the documentation); the manager's own memory limit stays 512 MB. `./configure --code-execution browser|server|off` sets the choice.
- **Browse: a missing tab is explained.** When you ask Cerea to use a tab you opened and the Cerea browser window has no such tab, the answer now says that the window is not open (or was just started), or that the page is not in it, and that only tabs in that window are visible.
- **The Cerea browser is recognisable.** Its window now has a violet theme, the profile name "Cerea", and a small local start page ("Cerea browser on your computer") on its first tab; the agent ignores the start page. **On computers**, re-run the install line to update galopin; the colour and name apply the next time the browser starts.
- **Web pages come with their main links.** Reading a web page now also lists its main links (text and address, at most 40, navigation and footer skipped), so an article's address can be taken from a front page without extra searches.
- **Browse failures are said in plain words.** When a browsing task stops (page too large to read, browser crashed, computer offline, step limit reached), the chat explains it in plain words; the internal code and step count stay in the logs and the browse card's details.
- **Browser use:** the browser runtime now keeps its Chrome window when the link to Cerea drops (kept for 15 minutes and re-attached when the link returns) and is no longer stopped for idling; and no tool result exceeds about 900 KB (large pages are cut with a note to scroll or use extract, screenshots are re-encoded smaller), so browse runs on heavy pages such as shop and booking results no longer end with a runtime error. **On computers**, re-run the install line to update galopin.
- **Chat drafts: two more cases kept.** An edited message the server refuses puts its new text back in the box, and leaving a chat before the server has accepted a send keeps that text as the chat's draft.
- **Code panel pills share one style.** The pending, revoked, count and tag pills in the code panel's navigation and Needs you inbox, the Advanced count, and the mounted-file chips use the shared pill style.
- **Approval details stay open.** An approval card's "Show details" no longer closes by itself when the first reply finishes.
- **Agent schedule cap, race fixed.** Two agent-made schedules created at the same moment on one computer can no longer both take the last slot; the cap is claimed atomically before the schedule is created, and a claim lost to a crash heals itself after a minute.
- **MongoDB 8.0.38.** The kit's default MongoDB image moves from 8.0.34 to 8.0.38, the latest 8.0 patch release.
- **Administration has a Services page.** One list of every service this deployment uses (the gateway, document reader, embedding model, redaction and whether it uses pattern matching or NER, document tools, Office previews, the fetch browser, web search, image generation, transcription, connectors, file storage, the computer-agent downloads, schedules, email, browser use, local connectors and the sandbox), each with a green, amber, red or grey health and one short line. Results are kept for 30 seconds; **Refresh** runs them again. **Check for updates** compares the running Cerea and Pystino versions with the latest GitHub releases, only when an administrator presses it: one plain request per project, nothing sent about the deployment. Optional: `CHAT_REDACTION_URL` points the redaction row at the service (it tries the kit's own address when empty).

## v0.51.2 — 2026-11-13

Pins: Cerea `0.51.2` (chat, `cerea-documents` and `galopin` images), Pystino `0.33.2`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. **On computers**, re-run the install line from the **Pair a computer** dialog; on a Mac, install the Cerea connector from this release's page.

- **Browser searches stay in the browser.** When the user asks to search in the browser or on a named site, the assistant uses the browser, not web search; and when browsing fails or the browser is unavailable, it stops and asks instead of falling back to web search.
- **Workspace, Connectors folds Connect a computer** behind **Set up a computer**, like **Set up a browser**.
- **Pairing a computer with another Cerea signs in there.** Re-enrolling (or **Pair with Cerea…** in the Cerea connector app) with a different Cerea address reused the old deployment's identity provider, gateway, client id and billing group, so the sign-in kept going to the previous Cerea's login. Those now come from the new Cerea; local settings (shim port, opencode config) still carry over.

## v0.51.1 — 2026-11-13

Pins: Cerea `0.51.1` (chat, `cerea-documents` and `galopin` images), Pystino `0.33.2`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. **On computers**, re-run the install line from the **Pair a computer** dialog (no re-enroll); on a Mac, install the Cerea connector from this release's page.

- **The release page links the Cerea connector for Mac** (both zips and the install line), added by the build after it uploads them.

- **galopin: the link to Cerea now recovers by itself after a Mac sleeps or the network changes.** The link had no client-side liveness check, so a half-open connection stayed "Connected" until the user restarted galopin. It now pings Cerea every 20 s, redials at once when a ping gets no answer within 10 s, and checks right away when the computer wakes (a wall-clock jump over 30 s). The menu-bar app stops showing "Connected" for a dead link.

## v0.51.0 — 2026-11-13

Pins: Cerea `0.51.0` (chat, `cerea-documents` and `galopin` images), Pystino `0.33.2`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. Browser use stays off until `CHAT_BROWSER_ENABLED=true`. **On computers**, re-run the install line from the **Pair a computer** dialog (no re-enroll), then `galopin browser setup` and `galopin browser enable` where browser use is wanted; on a Mac, the Cerea connector app is on this release's page (`install-cerea-connector.sh`).

- **Fewer browser approvals.** Select-all, copy and (in a text field) cut, undo and redo count as typing; Enter in a field whose form cannot submit counts as typing; a search on the same site counts as reading; an unlabelled control asks only when it submits, downloads, leaves the site or is described as a commit. A tab lent to a chat stays lent when Cerea itself takes it to another site it was allowed to open. A bare-symbol button ("+", "⋯") or an unknown shortcut can be allowed **on this site for this chat** (1 hour idle, 8 hours at most, never in scheduled runs); submits, payments, sends, deletes, downloads, new sites and buttons named in any other script still ask every time. Approval cards describe unlabelled controls instead of showing empty quotes.
- **Open browser works.** galopin's browser connector ceiling lacked `open`, so **Open browser** failed with "did not answer". On computers set up earlier, run `galopin browser enable` again (or **Set up browser** in the Cerea connector app).
- **Schedules: the per-user limit holds under concurrent creates.** The counter's self-repair could lower it while other creates were still saving, letting a user exceed the limit; it now waits until the counter has been still for a minute.
- **Cerea connector: one zip, a smaller menu-bar icon.** The build artifact is the app zip itself (no zip inside a zip), and the menu-bar icon is 9 pt tall. Workspace, Connectors folds the browser setup steps behind **Set up a browser**, like **Add a computer**.
- **Open the browser yourself, and choose the computer.** The chat composer's + menu has **Open browser…** (an optional address, then the computer): it opens a page on one of the user's computers and ties it to that conversation, so the next browsing task there continues on it with no approval. Each computer's card in Workspace, Connectors has **Open browser** (a page tied to no chat) and **Use for browsing by default**. The computer is decided by rules, never by the model: the one the conversation already uses, else the user's default, else the only one with a ready browser, else the user is asked **Which computer?** (also in the Needs-you bar for an unattended chat, with **Remember as default** ticked); a chosen computer that is offline stops with a message, with no fallback. The `browse` tool's `machine` argument is only a hint. Browsing tasks also stay on a tab the user lent them, ask nothing twice for the same tab, take only the user's latest request as their goal, and no longer drop the page after a stale element reference. Updating galopin on a computer (and `galopin browser setup`) is needed for **Open browser** there.
- **macOS menu-bar app, "Cerea connector".** A small app for a Mac (Apple Silicon and Intel zips, Node bundled, no terminal needed after the install line) that pairs the Mac as a connectors-only computer with the device flow, sets up the browser, shows whether it is connected, and starts galopin at login. Installs with one `curl ... | sh` line (no Apple developer account: ad hoc signed), or from the zip with a one-time "Open Anyway" step. `galopin run` now also keeps `app-status.json` (link state, Cerea address, browser ready; no secrets, mode 0600) in its state directory. See "macOS app (menu bar)" in the agent computers guide.
- **A Recent list in the sidebar.** A third option beside Chats and Agents lists, newest first, everything active in the last 48 hours (filled up to ten rows with older items): your chats, project chats included, and your agent sessions across your computers, each with its project or computer and how long ago. New chat, Schedules and the rest stay as in Chats; without agent access it lists chats only.
- **Browser use (off by default).** The assistant can do a task in a real browser on one of a user's own machines through a new `browse` tool: a browsing agent works on its own, streams its steps into a collapsible card, and asks the user before anything that commits (paying, sending, deleting, publishing, downloading, leaving the site). Administration, Assistant, Browser use sets the switch, the model, the budgets and per-site allow and deny lists (`CHAT_BROWSER_*`). Nothing is offered until a user's computer runs the browser runtime: install galopin there, then `galopin browser setup` and `galopin browser enable` (Node.js 22.18 or newer), and keep `galopin run` going; a user with only local connectors, no agents, can do the same. See "Browser use" in the documentation.
- **A turn's cost now includes its sub-agents.** The model calls of browse and of delegated sub-agents carry the turn's cost tag and the billing group like the main model's, so the turn's cost and the billing no longer leave them out.
- **Browser use settings reach the chat.** `compose.yaml` passes `CHAT_BROWSER_ENABLED`, `CHAT_BROWSER_MODEL`, `CHAT_BROWSER_MAX_STEPS`, `CHAT_BROWSER_MAX_TOKENS`, `CHAT_BROWSER_MAX_SECONDS`, `CHAT_BROWSER_SITES_ALLOW` and `CHAT_BROWSER_SITES_DENY` (all empty by default: off, the chat's defaults), documented in `.env.example`; `./configure --browser` / `--no-browser` switches it.
- **How a computer signs in is a deployment setting.** `OIDC_MACHINE_FLOW` (`auto`, `device` or `loopback`, default `auto`) is passed to the chat and handed to `galopin enroll` through `/galopin/enroll.json`; set `device` when the identity provider's machine app has no loopback redirect (a GitLab application, say). The "Using an older galopin?" form then shows `--device`. `galopin enroll` also asks only over https, refuses cross-origin redirects, requires https issuer and gateway, and asks y/N before using sign-in settings from another domain.
- **A computer's enroll command is complete by itself.** `galopin enroll --cerea <address>` asks the chat (`/galopin/enroll.json`, public facts only) for the OIDC issuer, the gateway and the machine client id instead of prompting; explicit flags still win. The installer prints that command, or, when the chat cannot say, points to the dialogs that show it. A galopin whose agent (opencode or goose) is missing still serves its local connectors and the browser, with a warning.

## v0.50.0 — 2026-11-12

Pins: Cerea `0.50.0` (chat, `cerea-documents` and the new `galopin` image), Pystino `0.33.2`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. **On agent computers**, re-run the install line from the **Pair a computer** dialog (no re-enroll) and restart galopin to get the fixes below.

- **A computer no longer drops offline every ~15 minutes with GitLab as the identity provider.** galopin refreshed its access token on a timer without telling the chat, and GitLab revokes the previous token on refresh, so the chat closed the link (4401) and the computer waited its reconnect backoff, about 35 seconds, each time. galopin now hands the new token over on the open link at once, redials immediately after a 4401, resets its backoff after a healthy connection, and tolerates a request that arrives before the welcome ("expected welcome, got req"). The chat gives a refused token one minute of grace and sends the welcome first. With Authelia nothing changed. Both sides are compatible with the older one, but the drop only goes away when both are updated.
- **Pair a computer: run the agent in a Docker container.** The dialog has a switch, **On this computer** or **In a Docker container**. The second prints one `docker run` of `ghcr.io/paoloviviani/galopin:0.50.0`, a disposable environment with galopin, opencode, Python, Node, a C toolchain, git and `gh`, with the same options as the native command, an optional computer name, and an optional volume that keeps the pairing across restarts. The image is public and published with each release, `galopin:X.Y.Z` going with `cerea:X.Y.Z`; it is `linux/amd64` only. See "Running galopin in a container" in the agent computers reference.
- **`connector_list` no longer comes back cut off.** An agent's list of connectors and their tools was cut at opencode's 50 KB tool-output limit when a connector had many tools, with the rest lost. It now stays under 40 KiB, leaving out schemas, then descriptions, then tools, with a note each time, and takes optional `connector` and `tool` arguments to list one connector or one tool in full.
- **Anthropic prompt caching (Pystino 0.33.2).** A client's own one-hour `cache_control` no longer sits after the gateway's automatic five-minute breakpoints, which Anthropic requires to come in the other order.

## v0.49.1 — 2026-11-11

Pins: Cerea `0.49.1` (chat and `cerea-documents`), Pystino `0.33.1`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. 

- **Clearer privacy note to the model, and cache friendly (Pystino 0.33.1).** The note that tells the model what a placeholder is now says that a fixed-length `#TOKEN#`, `#` signs included, is exactly as long as the real value, and that placeholders must not be validated (format, check digits, plausibility) or commented on. It now follows every hiding rule in scope, matched or not, so a rule with a condition no longer makes the note appear mid-conversation and the provider's prompt cache is kept.
## v0.49.0 — 2026-11-10

Pins: Cerea `0.49.0` (chat and `cerea-documents`), Pystino `0.33.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. 

- **Privacy rules, simpler and in order (Pystino 0.33.0, ADR 0114).** A privacy pipeline is now a scope plus an ordered list of rules that read "When ‹policies› + ‹conditions› → ‹mode›". Modes are off, detect only, anonymise and restore, anonymise, redact and block; rules apply top to bottom, a block refuses the request, and otherwise the first rule to hide a piece of text decides how. Policies keep only what to look for: their per-item modes moved into the rules. Chat and embedding pipelines are one **content** kind (a model-type filter in the target tells them apart when needed), and the file kind is now called **extract**. Existing pipelines and policies are converted automatically by Pystino's migration 0086; anything it could not convert exactly is switched off with a note for an administrator to review.
  **Upgrade note:** migration 0086 cannot be undone. Take a backup before updating (see "Backup and restore" in the kit README; with the restic example, `docker compose exec backup backup-now`), then open the console's Privacy page and review any rule marked with a note.
- **The file preview says which download is which.** The panel header downloads the original (labelled with its format, e.g. DOCX); the PDF viewer's own button downloads the PDF rendering, and is not shown when the original is already that PDF.
- **Message actions are aligned.** Copy, retry and the turn-info button under an answer share one size and baseline.
## v0.48.1 — 2026-11-10

Pins: Cerea `0.48.1` (chat and `cerea-documents`), Pystino `0.32.1`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. 

- **`docker compose pull` no longer fails on locally built images.** After `dev/build.sh --ocr` (or `--docling`, `--ner`, a gateway or chat build) `.env` points a service at a `local/...` image, and the pull stopped with "pull access denied". `compose.yaml` now sets `pull_policy` from `GATEWAY_PULL_POLICY`, `REDACTION_PULL_POLICY`, `EXTRACTOR_PULL_POLICY` (default: the redaction one), `CEREA_PULL_POLICY` and `DOCUMENTS_PULL_POLICY`, all defaulting to `missing`: a published image is pulled when its pinned tag is not on the host (a tag already present is no longer re-pulled). `dev/build.sh` writes the matching `never` next to each `local/` image (and `--reset` removes it); `./configure --check` warns about a `local/` image without it.
  **Upgrade note:** a stack that already runs a local extractor or redaction image should run `./configure --set EXTRACTOR_PULL_POLICY=never` (add `REDACTION_PULL_POLICY=never`, `GATEWAY_PULL_POLICY=never`, `CEREA_PULL_POLICY=never`, `DOCUMENTS_PULL_POLICY=never` for those images), or re-run `dev/build.sh`.

## v0.48.0 — 2026-11-09

Pins: Cerea `0.48.0` (chat and `cerea-documents`), Pystino `0.32.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. 

- **Chats are grouped by when you last talked in them, by calendar day.** The sidebar (and the Chats list and project chat lists) used to follow each chat's last write, which restart-time housekeeping and model changes also move, so untouched chats showed up under "Today". A chat now carries `lastActivityAt`, set only when you send a message, an answer finishes (or fails in front of you) or a scheduled run posts; a one-time migration fills it from each chat's newest message. "Today" starts at midnight in your local time and "This week" is the seven days before it.
- **A better document reader, optional.** `./configure --extractor markitdown|markitdown+ocr|docling` selects the local document reader. `markitdown+ocr` reads scanned PDF pages and pictures with RapidOCR (all weights Apache-2.0); `docling` adds layout, reading order and tables kept as Markdown (its table-structure weights are under CDLA-Permissive-2.0, permissive and redistributable; the image carries a NOTICE.md and the agreement's text, and is built locally for now). `dev/build.sh --ocr` / `--docling` build only that image from the pinned Pystino ref and write only `EXTRACTOR_IMAGE`; they compose with `--ner` as separate images. The `extractor` service takes its own `EXTRACTOR_IMAGE` (default: the redaction image, so nothing changes), `EXTRACTOR_*` engine settings and `EXTRACTOR_MEM_LIMIT`; `markitdown+ocr` suggests a 2 GB cap and `docling` 4 GB with a longer gateway wait; `./configure --check` judges the image by its `dev.pystino.extractor-variant` label (so a mirror need not be tagged `-docling`). The variants need a Pystino release that carries them: `dev/build.sh` refuses the currently pinned 0.31.0 and takes `--pystino-ref`.

## v0.47.0 — 2026-11-08

Pins: Cerea `0.47.0` (chat and `cerea-documents`), Pystino `0.31.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. 

- The kit pins Pystino 0.31.0: users can see their own redactions (a **Redactions** page in the console with the log, the rules in force and their own rules), add rules of their own that only ever tighten the administrator's, and opt-in per-answer redaction summaries for the chat.
- **Turn details under each answer.** A small **i** next to the copy and retry icons opens the model's name, the tokens, the time to the first token, the speed, the cost and the time of the turn. It turns yellow when the gateway's redaction hid values from the model and red when it refused the request, and then lists what was hidden, with a link to the console's redactions page. A new setting, **Show hidden values in the turn details** (Settings, Application, off by default), also lists the values themselves; they are kept with the chat and never exported. Needs a gateway that reports redaction (Pystino); without one, only the numbers show. Cost shows only where the gateway reports it, else "—". Coding agent sessions are not covered.
- **The cost in the turn details.** The **i** under an answer now shows what the turn cost, in your deployment's currency, read from the gateway the first time you open it ("…" while it loads) and kept with the answer. Every request of the turn is labelled `turn:<answer id>` (`x-pystino-tag`), so the total adds up the model's calls, the rounds of a tool turn and images the model generated; the conversation's title is not included. Shows "—" when the deployment has no gateway, its accounting is off, or nothing has settled yet. Needs no gateway change (Pystino's usage by tag).

## v0.46.0 — 2026-11-08

Pins: Cerea `0.46.0` (chat and `cerea-documents`), Pystino `0.30.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. 

- The kit pins Pystino 0.30.0: the security audit fixes (CSV formula escaping, request size limits before sign-in, bounded replies from users' own providers, no-store and HSTS headers, a loud fallback when Valkey is down), `/docs` and `/openapi.json` off unless `GATEWAY_DOCS_ENABLED=true`, a provider connection test that accepts servers with no model list (text-embeddings-inference), and the medium spaCy models for the NER redaction image (Italian-only images now start).
- **NER redaction image with other spaCy models, built alone.** `dev/build.sh --ner-models "<models>"` (default `en_core_web_lg`) sets the models, and `--redaction-only` builds just the NER image from the Pystino commit `compose.yaml` pins and writes only `REDACTION_IMAGE` to `.env`, leaving the gateway and chat on their pinned published images. The models are recorded in an image label, so an image built with other models is never reused. For a small box, with the medium Italian model (needs Pystino 0.30.0 or later):

  ```sh
  dev/build.sh --ner --ner-models "it_core_news_md" --redaction-only
  ./configure --set REDACTION_NLP_ENGINE=spacy REDACTION_LANGUAGE=it
  docker compose up -d redaction
  ```

- **A proper "Page not found" page.** Opening a wrong address in a browser (for example `https://<host>/cerea`) now shows a short branded page with a link to the chat and the console, instead of the gateway's raw `{"detail":"Not Found"}`. Only browsers get it, and only for a 404; `/v1`, `/api`, `/auth`, `/scim` and any client that doesn't ask for HTML still get the JSON answer. The chat's own unknown pages (under `/chat/`) use the same wording. The bare address (`https://<host>/`, exactly) now opens the chat instead of the console; the console stays at `/console`, and `/healthz` and `/readyz` are unaffected. On a Cerea-only install the proxy still redirects unknown addresses to the chat. Run `tools/pin` if you edited `caddy/`.
- **A one-row agent header on a phone, and a denser sidebar.** The session name now carries a small status dot (green done, blue working, amber waiting, red error) instead of the engine name and a status pill; "Waiting for you" and errors keep their words. The Tasks, Changes, Files and Terminal buttons fold into one **Panels** button that opens a sheet with live counts; on a wide screen they stay inline until they would not fit. In the sidebar the **New chat** and **New session** buttons match the Chats/Agents switch in height, and on a phone the chat and session titles are a little smaller with tighter rows. Desktop sizes are unchanged. The sidebar header is tighter too: the Chats/Agents switch sits beside the logo (the "Cerea" word is gone; the logo still links home), each computer in the Agents list has a computer icon with its status dot at the right end of the row, and the empty-chat greeting no longer has a dotted underline (tap it for the translation).
- **Admin → Knowledge can reindex any user's knowledge base.** It answered "No such vector store" for bases the administrator does not own. A document that failed on a spent allowance now says so in one plain sentence instead of the gateway's raw quota message.
- **Reindex and Retry in Workspace → Knowledge.** The owner of a knowledge base can reindex it with the deployment's current embedding model (one confirmation, then each document goes pending, then ready or failed). The button is shown when the base was built with an older model or a document failed, and is in the base's ⋯ menu otherwise. Owners and editors get **Retry** on a failed document. A base built with an older model says so, and searching it says "Reindex to search it" instead of an error.
- **Embedding prefixes.** Administration → Knowledge has two optional fields under the embedding model, **Query prefix** and **Passage prefix**, for models trained with instruction prefixes (e5 `query: ` / `passage: `, bge v1.5 query-only, nomic `search_query: ` / `search_document: `). They are empty by default, which changes nothing. **Use the prefixes this model expects** fills them for those models when you ask. The prefix is added only on the way to the embedding model, never to stored passages or citations. Changing the passage prefix marks existing bases **older prefix** until you reindex them; changing the query prefix needs no reindex.
- **Slides.** A new **slides** artifact: the assistant writes a deck as HTML slides (any layout and CSS it likes) and Cerea shows it with reveal.js in the Artifacts panel, offline and inside the same sandbox as other previews. You can step through it, present it full screen, read speaker notes, and download a PDF or the source. LaTeX formulas (`$x^2$`, `$$...$$`, `\(...\)`, `\[...\]`, matrices, `\ce{}`) are typeset with KaTeX, offline. The PDF button makes a PDF with selectable text one page per slide: on the server where the `fetch` profile runs the page renderer, otherwise in a print tab (reveal's print layout, sandboxed by its response headers) for the browser's Print dialog; a picture-only PDF from the browser stays as the last option. Scripts, event handlers and remote loads are removed from a deck before it is shown. Nothing about the look is imposed; optional themes (Cerea, Cerea dark, and reveal.js's white, black, simple, moon, solarized and dracula) and a Markdown shortcut are there when wanted. A new built-in **slides** skill teaches it; when it is unclear whether you want slides to present here or a PowerPoint file to edit, the assistant asks first. Administration → Assistant has an optional brand (accent colour, font, logo), off until set (`CHAT_SLIDES_DEFAULTS`), exposed to decks as `--brand-accent`, `--brand-font` and `--brand-logo-url`.
- **In Auto, an approval card no longer flashes before the reviewer decides.** While the reviewer is deciding, the turn shows a quiet "Checking with the reviewer…" line with no buttons, and the Needs you list, its badge and notifications leave it out. The card appears if the reviewer escalates or gives up; if it allows, the line becomes "Auto-allowed by reviewer model", and a reload mid-review shows the right state.
- When the reviewer takes too long and the question goes to you, a late answer from the reviewer no longer approves it on its own.
- A computer you have not confirmed yet can no longer trigger reviews or notifications.
- Security: saving settings now needs a signed-in user, and the request size is capped.
- Security: sign-in return links are checked more strictly.
- Security: the code preview keeps its content policy whatever the artifact's markup looks like.
- Security: the Python sandbox's worker is served with a policy that closes more network routes.
- Security: sharing ignores an email address the sign-in provider reports as unverified.
- Security: address checks for fetched pages cover more special-purpose ranges, and account responses are no longer cached.
- **Safer approvals for commands on a computer.** A command that reads a secret (`cat .env`, `less ~/.ssh/id_ed25519`, `base64 $HOME/.aws/credentials`, `git show HEAD:.env`) now asks you first, like the same read through the file tools does, however the path is written (`~`, `$HOME`, a `cd` earlier in the line, symlinks, capital letters on a Mac). A command that touches galopin's own settings is refused.
- **Commands that try to hide a secret path are still caught.** Wildcards, brace lists, variables the command sets itself, `${HOME%/}`-style spellings and `CDPATH` are all handled conservatively, `.envrc` counts as a secret file, "Always allow" requires every command on the line to be the approved one, and a very long command line is checked quickly and asks instead of being waved through. A search or read with a relative path like `../x` is checked against the project folder.
- **Local MCP servers' saved sign-ins are protected.** The token files of common local connectors (Microsoft 365 MCP server, outlook-mcp) and galopin's own `mcp.json` are treated like your SSH keys: reading them asks first and a session cannot change them.
- **"Read-only" is judged on the whole command.** A command is run without asking only if the whole line is a plain read: no writing to a file, no hidden command inside it, no background job, and not `git log -p` or `git show` of a secret file.
- **"Always allow" on a command means that command.** It no longer covers everything that starts with the same word (`git status` used to allow `git push --force` for the session), and it never covers a line that also writes to a file, runs a hidden command or runs in the background.
- **Links inside a project no longer lead out of it.** A folder in a cloned repository that points to your home directory is treated as outside the project, so reading through it asks.
- **goose and other engines are classified from what they actually do.** If an engine labels a command as a "read" or a "think", galopin still treats it as a command; a read or edit that names no file asks.
- **opencode is installed from a verified download.** The **Install opencode** option has galopin's installer fetch the pinned opencode release and check its checksum, as it already does for goose, instead of running opencode's own install script. It picks the same build opencode would (the baseline build for older CPUs, the musl build on Alpine), and refuses to report success if the installed opencode cannot run.
- **goose as a coding engine.** A computer can run goose instead of opencode: pair it with the **Coding engine** option under Advanced (or `galopin enroll --engine goose`). galopin installs a pinned goose, runs it with its own settings, and keeps every tool call asking, so Plan, Ask, Allow and Auto work as before. Its sessions also show up in goose Desktop and the goose editor extension. Usage and the context meter work on goose (read off galopin's own proxy), and the compaction button runs goose's `/compact`. galopin runs only its own pinned copy of goose, installed beside it (set `GALOPIN_GOOSE_BIN` to use another, with a warning). Sessions cannot read or change your own goose settings. opencode stays the default.
- **`galopin goose setup`** adds galopin's models to your own goose (Desktop, the command line, the editor extension), and an extension, **Cerea connectors**, that lets your goose use the Cerea connectors you choose. Choose them in **Workspace → Agents → Connectors for your local agents**; none is on by default, and each call is recorded. `galopin goose setup --remove` undoes it, even after goose Desktop has rewritten its settings file. The endpoint exists only after you run setup.

## v0.45.0 — 2026-11-07

Pins: Cerea `0.45.0` (chat and `cerea-documents`), Pystino `0.29.2`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. 

- **`galopin launch opencode`** starts your own opencode wired the way galopin sets it up (Pystino models), without Cerea.
- The kit pins Pystino 0.29.2: the console folds `.env` notes and endpoint names into its **About this server** and **How it works** sections, and (since 0.29.1) a model whose upstream id another provider already serves (for example Melious and Cortecs both offering `clef-flash`) can now be imported under its own name.
- Documentation pass: the coding-agent pages describe the current permission model (no machine limits, Plan · Ask · Auto · Allow, the fixed floor, local `--deny`), the review log, diffs, cost and connectors for agents; quota messages and the Workspace → Agents settings are documented as they are.
- **One set of words across the app.** Chats (not conversations), computer (not machine or device), session (not agent, for one run), and Plan · Ask · Auto · Allow everywhere, including the new session dialog, which says **New session** and **Start session** and offers all four modes.
- **A friendlier first screen.** The Piedmontese greeting stays, with its translation on hover or tap, and a plain line under it greets you by first name ("What can I help you with today, Ada?"). Admins can turn on four starter suggestions under **Admin → Assistant** (off by default).
- **The logo has a name.** The ridge in the sidebar is a little thicker, with "Cerea" beside it; the pixel mark stays as the favicon and app icon.
- **New project** numbers its outline levels from what is shown, and **Create project** sits in a docked bar at the foot of the form. Admin pages share one Save style, and Knowledge says "Changes apply right away."
- **Docs: current screenshots.** The README and the docs pages for chat, artifacts, knowledge, schedules, usage, tool approvals and the Agents panel show the current screens (light, one dark, one phone), taken on a test deployment with fictional users.
- **The bundled sign-in page looks like Cerea.** The Authelia page for the chat and the console now shows the ridge and the name instead of the anonymous head icon, says **Sign in** in sentence case, uses the app's blue, and follows the browser's light or dark setting. The logo and favicon are `authelia/assets/`; the colours are `caddy/authelia-brand.css`, appended to Authelia's stylesheet by a proxy route. The browser tab still reads "Login - Authelia" (Authelia fixes that wording). Nothing changes with an external identity provider.
- **A spent allowance now says so in plain words.** The error reads "Your monthly allowance of €10.00 is used up. See Usage." instead of "0E-12 cost per month exceeded". It appears on the message where the answer would be, not as a toast over the composer, and leaves no empty bubble. A first send that failed is replaced when you start the next chat, on the server, so retrying never stacks up chats with the same title. A limit of zero reads "You don't have an allowance for this. Ask your administrator."
- **Settings → Usage** (it was "Usage & billing") is shown on every deployment with a gateway unless you set `CHAT_USAGE_ENABLED=false` (an empty value used to hide it, even where quotas existed). It opens with your allowance for the period, and the user menu's quota line follows the same rule. The "Saved" notice that appeared on every visit is gone. A per-model breakdown needs the gateway to report it and is not shown yet.
- **Chat titles are cleaned up.** Model tokens such as `<|start|>`, quotes, "I'm unable…" replies and titles in another language than your message are dropped, and the first words of your message are used instead.
- **Citations as chips.** `【https://example.com】` and numbered `【2†source】` markers show as small source chips with the site name.
- **A chat whose model was removed** says so once ("This chat's model is gone; replies use …") with a **Change model** button, and the Chats list reads "Model no longer available" instead of the raw id.
- **Table artifacts scroll sideways** with an edge fade, and keep the first column in view. A question the assistant is asking no longer leaves an empty "Used 1 tool" turn above the question card. The desktop chat header shows the chat title (after the project name inside a project).
- **Settings → Application** starts with settings: the version, commit, gateway address and "You're an administrator" badge moved into a folded **About this server** row. New schedule form: the subtitle follows "A chat" or "A coding agent", and the schedule list shows the next run in the schedule's own time zone, named.
- **Approval cards say what they do.** A tool approval now opens with a title in plain words ("Download and run an online script", "Delete the folder build", "Team notes wants to search notes for \"release\""), short risk tags (Read-only, Changes files, Runs commands, Deletes, Internet, Secrets) taken from the computer's permission class and a look at the command, and the raw command or JSON behind **Show details**. **Deny** is a bordered button, **Always allow** is a text link that asks once more for deletes, downloads and secrets, and the timer reads "Auto-deny in 25 min" (hover for the full sentence). The reviewer's reason sits under the title.
- **The "Asks first" tooltip says what it asks about**, and the Plan, Ask, Auto and Allow selector on a phone keeps the active word next to its icon. **Stop** has its word on larger screens, and the panel buttons carry tooltips.
- **Agents, smaller fixes.** A session waiting on an approval says "Waiting for you" instead of `waiting-permission`; the Needs you strip has an opaque background, caps its height, tells same-titled cards apart with a short id and says "waiting in another session" when you are looking at one; the session header wraps on a phone instead of cutting the folder name to "s…"; the Pair and Permissions dialogs keep **Close** and **Done** on screen (and the Pair command wraps and renders `enroll` and `run` as code); diff lines wrap on a phone; the "New built-in skill" button wraps; the loop-and-fade ridge no longer sits under a card waiting for you.

- **UI follow-ups.** Chats that already carry a leaked model token (`<|start|>assistant<|channel|>`), a refusal or a wrong-language title are cleaned once at start-up (never a title you typed). A table artifact wraps its cells and scrolls inside its panel with a visible scrollbar, and long artifact titles wrap with the full text on hover. A turn that only thought aloud before asking a question no longer shows an empty "Used 1 tool" above the card. Knowledge-base cards no longer show the embedding model's id. The Plan, Ask, Auto and Allow selector and the Tasks, Changes, Files and Terminal buttons keep their words on a phone. The new session dialog says **New session** and **Start session** and offers Plan, Ask, Auto and Allow. With no computer paired, the Agents first screen explains what an agent is and has a **Pair a computer** button. The dialect greeting explains itself on hover or tap, and the Stop button's spinning ring stays on the button.

- **The Workspace page has six tabs, not eight.** Local connectors is now the **On your machines** section at the foot of **Connectors**, and Custom models the **Your custom models** section at the foot of **Models**. The old addresses (`?tab=local`, `?tab=custom`) still work and take you to the section.
- **Project settings: the table of contents no longer moves the whole window.** Clicking an entry scrolls the page's own column only, so the sidebar stays put. The full-width **Save changes** band is replaced by a small floating bar, **Unsaved changes · Discard · Save**, shown only while there are unsaved changes.
- **Removed the stale "Re-enroll this machine to set limits…" notice** in the agents panel: machine limits went away in 0.43.0, so the notice no longer applied.
- **A new sidebar.** The **Chats | Agents** switch is now at the top, under the logo, and **New chat** follows it: in Agents it is **New session**, which asks for the computer and folder (starting on the last you used, or opens **Pair a computer** if none is paired). **Schedules** and **Workspace** sit together at the foot, both with icons, then your name. Click your name for the menu: a small quota summary (spend against your limit with a thin bar, amber near it; the spend alone when there is no limit; links to Usage & billing), **Settings**, **Admin**, **Console** (where your deployment has one and you may open it), the theme switch, **Reload** and **Sign out**. The separate Settings and Admin rows and the icon row are gone. Counts beside **Projects** and **Chats** show when you point at the row. The thick ridge logo replaces the pixel mark at the top left.
- **Jump to anything with Ctrl-K (⌘K on a Mac).** Type part of a name to open a chat, project, agent session, schedule, or a settings or workspace page.
- **Regenerate title** in a chat's `⋯` menu writes the title again, reading the start of the reply too. It is not offered, and the server refuses it, on a title you typed yourself.
- **One Schedules page** for chat and agent schedules, each marked **Chat** or **Agent**, with an **All · Chats · Agents** filter that starts on the side you came from. The sidebar row shows a badge only when a schedule needs attention. `/code?view=schedules` still works and redirects.

## v0.44.0 — 2026-11-06

- **`galopin launch opencode`.** Start your own interactive opencode wired to the gateway exactly as galopin sets it up (the enrolled config, the same proxy and billing group, the machine's project-config setting), without connecting to Cerea: no pairing, nothing in the Agents panel. Provider keys in your shell are removed from its environment. It is not supervised: opencode asks you in the terminal, and galopin's own-state protections, Plan/Ask/Auto and the review log do not apply. Update galopin on the machine to get it.
Pins: Cerea `0.44.0` (chat and `cerea-documents`), Pystino `0.29.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. The kit now pins Pystino 0.29.0 (Melious, reranking models, decision dialects). Optional: in Administration → Assistant, pick a small model for titles and hide it from the chat picker.

- The Pair a machine dialog no longer shows the old "fixed limits" note (machine limits were removed in 0.43.0); the option for a project's own opencode setup says plainly what it loads (opencode.json, .opencode, AGENTS.md / CLAUDE.md).
- **Artifacts tab on projects and on the Chats page.** Every file and artifact the assistant made in your own chats, in one list: name, kind, latest version and version count, the chat it came from and when. Open one to land in its chat with the artifact in the side panel, or download the latest version. Filter by name; the list loads as you scroll. A project's page has the tab for that project's chats; the Chats page has it for chats outside any project. Only your own chats are listed, also in a shared project.
- **Better chat titles.** A title that could not be written (a reasoning model that used its whole budget thinking, a quota error, a timeout) is no longer stuck as the first few words: it is tried again after the first reply, with the start of the reply to read, and once more on the next message. The fallback is now the first sentence cut at a word boundary, not the raw first five words. A title you typed yourself is never replaced. New chats only; existing chats keep their titles.
- **Model for titles (Administration → Assistant).** Choose which model names chats, from the gateway's chat models. Automatic (the default) uses `TASK_MODEL` if set, else a model that does not reason, else the chat's own model. `TITLE_MODEL` sets it from the environment.

- **Hide models from the chat picker (Administration → Assistant).** Administrators can hide a gateway chat model from users' model pickers while it stays usable for internal tasks. Chats already on it keep working; the default model cannot be hidden. A hidden non-reasoning model is what automatic **Model for titles** now prefers. `HIDDEN_MODELS` sets it from the environment.

## v0.43.0 — 2026-11-06

Pins: Cerea `0.43.0` (chat and `cerea-documents`), Pystino `0.28.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. Coding machines need the galopin update (diffs, connectors, cost tagging, the new permission model): re-run the install line from the Pair a machine dialog, then `systemctl --user restart galopin`. Each user's auto-approval settings start from the deployment's previous ones; review them in Workspace → Agents.

- **One person, one selector (ADR 0109).** Machine limits are gone: the session's step decides. Plan refuses; Ask brings every action to you; **Allow** is hands off; **Auto** follows your own rows in **Workspace → Agents**, where each kind of action runs, goes to your reviewer, or comes to you. A small fixed floor always remains: galopin's own files are refused, and credential paths, `.git` and CI writes always come to you. Old `--limit` flags and stored limits are ignored with a warning; an optional local `galopin enroll --deny CLASS` refuses a kind of action on that machine. Project defaults saved earlier as "allow" now read as Auto.
- **Auto-approval is per user.** Your decision model, threshold, instructions and rows live in Workspace → Agents, billed to you; **Test** shows how the reviewer rules on standard cases without blocking a save. Admins only switch the reviewer on for the deployment.
- **Diffs for every engine.** galopin snapshots edited files and shows their diff for any engine; a resumed ACP session shows its history again.
- **Connectors for coding agents.** Switch on, per session or as a project default, which of your connectors a coding agent may use (`connector_list` / `connector_call`); Cerea runs each call with your credentials, which never reach the machine, and your machine's own local connectors are served directly.
- **Cost per session.** The composer meter shows each session's cost and tokens, and the latest turn's, as metered by the gateway (needs Pystino 0.28.0).
- **"Always allow" covers that file only** (or that exact command), never everything; blanket exceptions saved earlier are dropped.
- **Clearer errors:** a used-up quota says so (with the reset time when known) instead of "rate limited"; a send refused because the model is gone shows the reason and a "Choose another model" button.
- **Schedules stay on when your background sign-in expires:** runs are skipped with a warning that disappears when you sign in again.
- Fixes: a table artifact's CSV download could be cut short; knowledge search on a base with a mismatched embedding width now explains itself; the sandbox mounts the current version of a restored attachment; a failed delete in a project folder restores the row; admin connectors may use an `http://` host listed in `MCP_INTERNAL_HOSTS` (0.42.2).
- **Security: headless browser and e2e image updated to Playwright 1.65.0** (Chromium 158). `PLAYWRIGHT_IMAGE` and `PLAYWRIGHT_VERSION` default to 1.65.0; a pinned older image keeps its old Chromium until you change it.

## v0.42.2 — 2026-11-05

Pins: Cerea `0.42.2` (chat and `cerea-documents`), Pystino `0.27.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. 

- Admin connectors ("Connectors for everyone") accept a plain `http://` address when its host is listed in `MCP_INTERNAL_HOSTS`, the same opening `MCP_SERVERS` already had, so a Compose-network MCP server can take each user's own key. Every other connector, and every connector a user adds for themselves, still needs https.
## v0.42.1 — 2026-11-05

Pins: Cerea `0.42.1` (chat and `cerea-documents`), Pystino `0.27.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. Coding machines need the galopin update for "Always allow" on cards for kinds of action the machine sets to always ask: re-run the install line from the Pair a machine dialog, then `systemctl --user restart galopin`.

- Coding agents: a user answering a card can always choose "Always allow", also for kinds of action the machine sets to always ask; matching requests then run for the rest of that session (shown and removable under the shield's Exceptions). The reviewer and the read-only rule still allow once only; loop alerts stay once-only; a machine's "never" still refuses. Needs the galopin update on each machine.
- New built-in skill `cerea`: asked "what can you do?", "what is Cerea?" or "how do I use this?", the assistant answers with a structured overview of its capabilities for users and administrators, lists the tools and connectors actually available in that conversation, and links the documentation. Administrators can switch it off like any bundled skill (`CHAT_SKILLS_DISABLED`).

## v0.42.0 — 2026-11-05

Pins: Cerea `0.42.0` (chat and `cerea-documents`), Pystino `0.27.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. Coding machines need the galopin update for plain reads to skip the reviewer and for the .git rule: re-run the install line from the Pair a machine dialog, then `systemctl --user restart galopin`. To get the new reviewer threshold on a deployment that saved one, set 0.85 in Admin → Agents → Auto-approval.

- Auto (coding agents): plain reads skip the reviewer. galopin recognises commands that only read workspace files or show status (`cat`, `head`, `tail`, non-recursive `grep`, `ls`, `ps`, `df`, `git status|log|diff|show`, `docker ps|logs`, `docker compose ps|logs`, `systemctl status`, `journalctl`, …) and Cerea allows them at once without asking the decision model; the transcript says "Auto-allowed: read-only". Secret paths, outside-workspace paths, wildcards, substitutions and recursive reads still take the normal route. A noise and latency reduction, not a security measure: Auto's rules are guardrails against a careless agent, not a security boundary (ADR 0107).
- Writes into a repository's `.git` directory (config, hooks) always come to the user, also in Auto.
- The reviewer's default instructions now count read-only inspection (status, ps, logs, diff, listing) as routine, and the default threshold is 0.85 (was 0.90). A deployment that saved the old default text unchanged gets the new one; a saved threshold is kept.
- A reviewer-approved call reads "Auto-allowed by reviewer model"; when the reviewer sends a request to you, the card now says why ("The reviewer wasn't sure enough (77%; it allows at 85%)").
- Admin: the "Auto-approval" tab is now "Agents", with Auto-approval as its section; the review log has its own page there, and the reviewer-provider note is gone.
- Users can see the reviewer's decisions for their own machines under Settings → Review log, also linked from the shield. On phones the log shows one stacked entry per decision.
- The device menu's opt-out reads "Never auto review requests".
- The sidebar's Projects section keeps its projects and chats when switching between Chats and Agents, and refreshes in place instead of flashing.
- /code: the shield beside the composer now shows what reaches you (a sentence for the selected step and each kind of action with its reason), plus exceptions and coordination; the permission line under the composer and the backend's rule list are gone.

## v0.41.0 — 2026-11-05

Pins: Cerea `0.41.0` (chat and `cerea-documents`), Pystino `0.26.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. Coding machines need the galopin update for the new permission model (classes and limits, the loop stop, the file editor on by default; re-enrolling now keeps your settings): re-run the install line from the Pair a machine dialog, then `systemctl --user restart galopin`. The kit now pins Pystino 0.26.0 (console access, decision models); `docker compose pull` fetches both.

- **Auto with a decision-model reviewer.** A session on Auto now has its routine asks answered by the administrator's decision model, billed to the machine owner's own quota through their background sign-in access; the rest come to the user with the reason. Needs the galopin update below and a Pystino with decision models (`POST /v1/decisions`). New optional `AUTO_REVIEW_TIMEOUT_SECONDS` and `AUTO_REVIEW_WATCHDOG_SECONDS`.
- **Auto in the /code composer, with an optional reviewer.** The third step becomes **Auto** when an administrator has set up a decision-model reviewer (Administration → Auto-approval): the asks a machine says must be asked go to the reviewer or to you, per kind of action, and a line under the control says what to expect on that machine. Each user can keep a machine's asks away from the reviewer. Nothing changes until an administrator turns the reviewer on; `CHAT_AUTO_PERMISSIONS='false'` switches the feature off (the step then reads Allow). Needs a galopin with per-kind limits for the full line; older machines work from their earlier settings. The Pair-a-machine dialog now sets limits with `--limit CLASS=VALUE` (only what you change) instead of `--permission-max`/`--permission-rule`, and a stopped loop shows as a plain "Stopped" line.
- **Machines need the galopin update** for the new permission model: the machine's permission settings are now
  eight **classes** (edit, command, web, outside, secrets, agents, tools, loop), each `never`, `ask` or `run`,
  shown by `galopin policy show` and set with `galopin enroll --limit CLASS=VALUE`. **What changes for existing
  machines: nothing** until Auto is used: on first read galopin migrates the old per-key ceiling and rules
  onto classes (the most cautious value, nothing loosened, no re-enroll; the old default spawn cap `session_spawn=ask` becomes
  `agents=run`, so subagents keep running without a card) and `policy show` says if a rule
  was dropped. Also new: **re-enrolling now keeps every setting you do not pass** (it used to reset the policy,
  see #25), `galopin enroll <cerea-url>` takes the address directly, `galopin reset` restores the defaults
  (keeping credentials and pairing), and the **file editor is on by default** (`--no-file-write` turns it off).
  `--permission-max` and `--permission-rule` keep working for one more release as aliases. Older Cerea ignores
  the new fields, and a newer Cerea reads an older machine as having no limits.
- **Shared projects list only your own chats.** Members of a shared project share its instructions, knowledge and memory, but each sees only their own chats in it (plus a count of other members' chats), instead of a list of colleagues' titles that could not be opened.
- **Chat-only users.** When a Pystino group has its new **console access** capability off, its members see no link to the
  Pystino console anywhere in the chat (the admin panel's, "Your providers and models", the usage page's), and the console
  sends them to Settings → Usage, where their quotas are. Bring your own key follows (it needs console access). The kit
  now passes the chat's address to the gateway (`GATEWAY_CHAT__URL`, `<PUBLIC_ORIGIN>/chat`) for that redirect. Needs
  Pystino ≥ the next release after 0.25.0; with an older gateway nothing changes.
- Administrators can publish a connector where **each user brings their own key** (a personal access token, say): the
  administrator sets the address, which header carries the key and a help line, and each user adds their own key under
  Workspace → Built-in connectors, so nobody has to find the endpoint themselves.

## v0.40.1 — 2026-11-04

Pins: Cerea `0.40.1` (chat and `cerea-documents`), Pystino `0.25.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. No galopin update is needed for this release.

- Agent approvals and questions now show up on every page, not only in /code: a "N need you" bar at the
  top of the page, a badge on **Agents** in the sidebar, and, in a chat that started or prompted an agent
  session, that session's asks right above the composer, where you can answer them. No galopin update
  needed.

## v0.40.0 — 2026-11-04

Pins: Cerea `0.40.0` (chat and `cerea-documents`), Pystino `0.25.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. No galopin update is needed for this release. If you added `compose.override.yaml` for the Caddy Multipath TCP hotfix, you can delete it: 0.39.0 and later carry the same settings.

- The sidebar remembers which projects are open: switching to Agents and back, or reloading, no longer
  collapses them.
- **Chats can put coding agents to work.** In a chat, the assistant can list your coding sessions, start
  one on one of your machines, send it a prompt and read what it did; each session it starts or prompts
  shows as a card with its live state and an **Open in /code** link. Starting or prompting goes through
  your approval card like any acting tool, and only your own machines can be reached. A project can name
  **your** default machine, workspace and permission (the new **Agent workspace** section of the project
  page; each member of a shared project sets their own): sessions started from that project's chats use
  it; elsewhere a new session starts on Ask, and an existing session keeps its own. What an agent writes is
  treated as untrusted content by the chat. Needs a machine paired with /code; no galopin update needed.
- Fix: approving a tool on the very first message of a new conversation sometimes did nothing and left the
  turn waiting (about one time in four). It now always resumes.

## v0.39.0 — 2026-11-04

Pins: Cerea `0.39.0` (chat and `cerea-documents`), Pystino `0.24.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. Coding machines need the galopin update for the file editor and the `--no-default-file-deny` change: re-run the install line from the Pair a machine dialog, then `systemctl --user restart galopin`.

- The sidebar's Agents tab now says when you need to sign in again, instead of showing nothing.
- **Security: CVE-2026-98432 (Linux kernel, critical). Act on the host now; this release only
  narrows the exposure.** It is a use-after-free in the kernel's IPv4 TCP code, reachable from the
  network by sending a connection request (SYN) that carries IP options, against any TCP port the
  host listens on; the published exploit goes through Multipath TCP, which Caddy (built with Go
  1.24 or later) accepts by default. The fix is a patched kernel: update the host as soon as your
  distribution ships one (Ubuntu 24.04: `linux` 6.8.0-149 or later) and reboot. Until then, drop
  IPv4 TCP packets that carry IP options, which normal traffic never uses, before Docker sees them:
  `sudo nft add table ip cve_2026_98432 && sudo nft add chain ip cve_2026_98432 prerouting '{ type
  filter hook prerouting priority raw; policy accept; }' && sudo nft add rule ip cve_2026_98432
  prerouting ip protocol tcp ip hdrlength != 5 counter drop` (not kept across a reboot: put it in
  your firewall configuration). In the kit, the proxy no longer accepts Multipath TCP
  (`GODEBUG=multipathtcp=0`, and `net.mptcp.enabled=0` in its network namespace); `docker compose
  up -d` recreates it with that.
- **Security: the headless browser is now boxed in. If you run the `fetch` profile (the `enterprise`
  preset, or `./configure --fetch`), update.** The browser that renders pages for web fetch uses a
  Chromium that has known critical bugs (fixed in Chromium 156.0.8078.73) and no Playwright release
  carries the fix yet. Until one does, the box has to hold: the browser now sits on its own `fetch`
  network (shared only with the chat), so it can no longer reach or resolve PostgreSQL, Valkey, the
  gateway, Authelia or MongoDB; Chromium's own sandbox is switched on (it was off), set by the
  browser server itself so no client can turn it off; and the container runs with a read-only
  filesystem, no privilege escalation, memory, CPU and process limits, and no capabilities except
  `SYS_CHROOT`, which the sandbox needs inside its own user namespace. No change on the host is
  needed, Ubuntu 23.10 and later included. On a host without user namespaces, where the browser
  would not start, set `PLAYWRIGHT_SANDBOX=off` in `.env`. Update with `sh get-kit.sh --upgrade`,
  then `docker compose pull && docker compose up -d --wait`; the kit now has a `playwright/` and a
  `seccomp/` directory (Playwright's own seccomp profile, Apache-2.0) next to `compose.yaml`. Until you
  update, run `./configure --no-fetch && docker compose up -d` to stop the browser: it removes the
  `fetch` profile and sets `FETCH_BACKEND=direct`, so web fetch reads pages with plain HTTPS
  requests, which works for most pages but not for pages that need JavaScript to show their text.
  (Dropping `fetch` from `COMPOSE_PROFILES` alone is not enough: `FETCH_BACKEND=playwright` stays
  set, the chat reads a page directly first and uses the browser only for pages that need it, and
  those pages come back thin or fail.)
- **The Agents panel is easier to read.** A machine shows a dot before its name (filled green when
  connected, hollow grey when not) instead of an "online" pill; a pill stays only for states that need
  words (pending approval, access revoked, credential expired). Machines that are offline sort to
  the bottom, dimmed, with when they were last seen ("offline 3h"). Each machine has one ⋯ menu
  (Add workspace, Profiles, and Remove last, in red, still confirming first) instead of a row of
  icons and a trash can. A workspace shows its folder name; the full path is its tooltip and the first
  line of its menu. A session shows a state icon in place of the dot (a spinner while it runs, an
  amber "?" when it needs you, "!" on error, nothing when idle) and how long ago it was last active.
  Delegates and subtasks sit under the session that started them, behind a thin connector, two at a
  time with "+N more" for the rest. On a computer, ＋ and ⋯ appear when you hover a row or tab to it;
  on a phone only ⋯ shows (a 44px target), and holding a row opens the same menu.
- **The Needs-you bar starts collapsed and no longer repeats the open session.** It is one line
  ("2 need you") that opens when you click it, and it remembers your choice for the browser session.
  The questions of the session you are looking at are left out, since that view already shows
  them; if they are the only ones pending, the bar is not drawn at all.
- **The code panel's file explorer can edit and save text files** (issue #69), on a machine that
  allows it. Saving is off on every machine until it is enrolled with `--allow-file-write` (the
  Pair a machine dialog has it under Advanced); `galopin policy set --no-file-write` turns it off
  again. The deployment switch `CODE_FILE_WRITE_ENABLED` is on by default; set it to `false` to
  turn saving off everywhere. **Edit** opens the editor, with **Save** (Ctrl+S or ⌘S) and
  **Discard**. A save replaces the file atomically and keeps its permissions, and only if the file
  has not changed on disk since it was opened: otherwise the editor says **Changed on disk** and
  offers **Reload** (drop the edits) or **Overwrite**. Files over 1 MiB, binary files, images and
  files on the deny list stay read-only. Each save is audited with its path and size, never its
  content. Needs the galopin update.
- **Models a user added with their own key (BYOK, ids `my/<name>`) now work in the chat.** They
  are listed in the model picker and in the Models tab with a "Your key" badge, can be selected,
  and a message on one is sent to the gateway under the user's own token (charged to their key,
  not their group's limits). They come from the user's own `/v1/models` on each request and are
  never shared with other users. The Models tab links to "Your providers and models" in the
  gateway console for users whose group allows it (`capabilities.byok` on `/v1/me`). A custom
  model cannot be based on one. Needs a Pystino that reports `byok` on `/v1/models` and
  `capabilities.byok` on `/v1/me`; an older gateway shows neither.
- **A machine enrolled with `--no-default-file-deny` no longer tells its agents to stay away from
  `.env` files.** That flag already lifted the built-in deny list; the instruction in the agents'
  prompt that listed `.env` files stayed behind and kept them refusing. Machines enrolled the
  usual way still keep `.env` files out of reach. Needs the galopin update.

## v0.38.1 — 2026-11-02

Pins: Cerea `0.38.1` (chat and `cerea-documents`), Pystino `0.23.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. On each agent machine, update galopin
(`curl -fsSL "$CEREA_BASE_URL/galopin/install.sh" | sh`, then restart its service). If you run the
backup sidecar, rebuild it (`docker compose up -d --build backup`).

- **"Used tool" instead of "Called tool"**, in the chat and in exported conversations.
- **File and code cards fit the chat column** when the side pane is open: their minimum width
  followed the window, so with a file preview open they ran under the pane. They now follow the
  chat column.
- **The Files pane tells the truth about retention.** With "Never expire" ticked under
  Administration → Storage it still said "Files are kept for 30 days": the setting did not reach
  the page and the pane fell back to its default. Files were never deleted; only the label was wrong.
- **The code panel's file explorer shows `.env` files.** They were hidden by galopin's built-in
  deny list; private keys and credential files still are. A slash command still cannot pull a
  `.env` into a prompt, and the agent still asks before reading one. Hide them again on a machine
  with `--file-deny '.env' --file-deny '.env.*'` at enroll. File contents are sent with `no-store`,
  so the browser never caches them. Needs the galopin update.
- **A file a connector returns becomes a file of the conversation.** A tool result with an MCP
  resource blob, image or audio content, or a base64 file inside its JSON (Microsoft 365
  `download-bytes`, for one) is stored in Files, mounted at `/mnt/data/<name>` in code and opened
  by the document tools by name. The model reads a short note instead of 15,000 characters of
  base64, and the saved message carries the note too.
- **galopin: an Anthropic model on the gateway no longer stops the coding agent.** Pystino 0.23
  lists Anthropic models as accepting files, and galopin copied that into opencode's config, which
  only accepts `text`, `audio`, `image`, `video` and `pdf`: opencode refused its config and did not
  start, so the machine showed online with every workspace request failing. galopin now writes
  only the values opencode accepts (`file` becomes `pdf`).
- **The backup can keep your own files too.** Mount files read-only under `/extra` in the backup
  service (for example `- ./compose.override.yaml:/extra/compose.override.yaml:ro`) and each
  snapshot keeps them as `extra/`; `restore` returns them beside the dumps. Rebuild the sidecar to
  get it: `docker compose up -d --build backup`.

## v0.38.0 — 2026-11-02

Pins: Cerea `0.38.0` (chat and `cerea-documents`), Pystino `0.23.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. No new settings required.

- **Anthropic models through your own Anthropic API key, with prompt caching** (Pystino 0.23).
  Add a provider of type **Anthropic** in the gateway console with your key and import models
  from its catalogue: the model list comes from Anthropic, priced from a built-in table (USD;
  Haiku 5.5 at its higher tier). The chat's requests reach Anthropic's own Messages API: prompt
  caching is automatic (up to four cache points; `GATEWAY_ANTHROPIC__PROMPT_CACHE=off` turns it
  off, `GATEWAY_ANTHROPIC__PROMPT_CACHE_TTL=1h` for the one-hour cache), the reasoning setting
  maps to Anthropic's thinking, and thinking carries across tool calls. Cache reads and writes are
  billed at their own rates.
- **Gateway console:** adding a provider is one **Provider** choice (a catalogue entry, or a generic
  OpenAI-compatible or Anthropic endpoint) instead of two; the administration cards show the
  sidebar's icons; quotas are reset in one place, **Quota usage**, including a user's own quota
  and shared quotas.

- **Connector scopes, and Google Workspace connectors.** A connector has an optional **Scopes** field
  (next to the client id and secret, for your own and the administrator's connectors): when set, sign-in and
  dynamic registration ask for exactly those scopes instead of everything the server advertises. Changing
  them signs everybody out of that connector. For Google, Cerea now sends `access_type=offline` and
  `prompt=consent` so the connection no longer dies after an hour, and leaves out the `resource`
  parameter Google does not use. New pages: Google Workspace and Microsoft 365 connectors (docs).

## v0.37.2 — 2026-11-02

Pins: Cerea `0.37.2` (chat and `cerea-documents`), Pystino `0.22.1`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. No new settings required.

- **Reading a site's feed works when the model guesses the slash.** `web_fetch` retries a 403, 404 or
  410 once with the path's trailing slash toggled (`/feed/` and `/feed`) and says which address
  answered; a failure now says what the status usually means and what to try next. RSS, Atom and
  RDF feeds come back as a compact list (title, date, link and a short summary per item, up to 100)
  instead of raw XML, and an HTML page that advertises a feed lists its address. Users get answers
  from sites such as Il Post, whose `/feed/` refuses automated readers but whose `/feed` does not.

## v0.37.1 — 2026-11-02

Pins: Cerea `0.37.1` (chat and `cerea-documents`), Pystino `0.22.1`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. No new settings required.

- **A schedule no longer skips a chat whose last turn was stopped.** The "still running" check
  looked at a turn record that pressing Stop does not always settle (a turn waiting on an approval
  card, a question or a timed wait, or one whose process died), so a stopped chat could skip its
  scheduled runs for up to the turn time cap. It now counts only a turn that is generating right
  now.

## v0.37.0 — 2026-11-02

Pins: Cerea `0.37.0` (chat and `cerea-documents`), Pystino `0.22.1`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. No new settings required. **Behaviour change:**
deleting a project now deletes its chats unless users tick "Keep the project's chats as regular
chats" in the confirmation.

- **On a phone the on-screen keyboard no longer pushes the top bar off screen.** The keyboard now
  resizes the app's viewport (the `interactive-widget` viewport key, with a visual-viewport fallback
  for iOS Safari and older Chrome), so the top bar, the newest message and the composer stay in
  view while users type. The composer also grows taller with a long draft — up to about 12 lines on
  a phone and 16 on wider screens, capped at 40% (45%) of the visible height, scrolling inside
  beyond that. No new settings.
- **Pages are read directly first; the browser is the fallback.** With the headless browser on
  (`FETCH_BACKEND=playwright`), `web_fetch` now fetches a page directly and renders it only when
  that comes back thin, is a consent notice or an empty JavaScript shell, or fails (a 403, a
  timeout). Most pages no longer cost a browser. The assistant can force the browser with a new
  `render` option, offered only while the renderer answers.
- **Cookie notices are rejected in the browser.** The renderer now rejects consent banners
  (DuckDuckGo's autoconsent rules, reject first), pre-sets Google's consent cookie, and removes
  an overlay that is still in the way before reading the page. When a page still shows only a
  consent or "pay or accept" wall, the assistant is told so, instead of being handed the banner
  as if it were the article. No new settings. See `docs/browser.md`.
- **Deleting a project deletes its chats.** One confirmation replaces the two
  chained prompts: it lists what goes (the chats, notes, files and the
  past-chats knowledge base, which is now always deleted) and what stays
  (attached knowledge bases; other users' chats in a shared project, which
  return to their own lists). **Keep the project's chats as regular chats**
  restores the old behaviour for your chats.

## v0.36.0 — 2026-11-01

Pins: Cerea `0.36.0` (chat and `cerea-documents`), Pystino `0.22.1`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. No new settings required. If you run the restic
backup sidecar and the chat keeps its files in S3, also update its override and rebuild it (see
below).

- **Image models are billed per image** (Pystino 0.22): Cortecs' per-image and per-extra-megapixel
  rates are imported and charged on what the provider delivered. A model the catalogue lists as
  free (stable-diffusion-xl-base-1.0) shows €0.00 per image rather than a dash; the console's
  price dialog accepts a per-image rate.
- **The assistant can make images.** With an image model granted (Admin → Images picks the
  default, `CHAT_IMAGE_MODEL` sets it from the environment), the chat offers a `generate_image`
  tool and a "Create an image" item in the "+" menu. Up to 4 images per turn; each is kept with the
  conversation's files and shown in the chat. "Ask before generating images" (on by default) has
  the assistant ask first; a user can allow it for the rest of a conversation. A model that makes
  only square images gets a square one, with a note. Billed per image by Pystino 0.22.
- **Schedules can have a dedicated chat.** A chat schedule can now post every run into one chat
  made for it, named after the schedule, instead of continuing an existing chat or starting a new
  one each time. The assistant can pick it too. No new settings.
- **The reference backup now covers the chat's files in S3.** Since 0.35.0 the files' bytes can live
  in a bucket (the bundled RustFS or your own S3) with only their index in MongoDB, and the backup
  did not take them: a restored stack had conversations with every file missing. The restic sidecar
  now syncs the bucket through the S3 API with rclone (after the Mongo dump), keeps the copy in a new
  `backup-objects` volume and stores it in the same snapshot; `restore` returns it as `objects/`. It
  is on when `CHAT_BLOB_STORE=s3` (`BACKUP_OBJECTS=auto|yes|no`) and costs a second copy of the bucket
  on the host. The manual "Backup and restore" procedure copies the bucket out and back with a
  pinned rclone container. **Existing sidecar users must rebuild and update their override**
  (`docker compose up -d --build backup`, after adding the `backup-objects` volume and the `objects`
  network as in `tools/backup/compose.override.example.yaml`); until then a run with
  `CHAT_BLOB_STORE=s3` fails at step `objects`, saying what is missing.
- **Uploaded files can be opened.** Clicking a PDF in a chat shows it in the side pane. Any other
  file without a preview (a zip, a spreadsheet, an unknown type) opens a small panel with its
  name, type and size, and a Download button; a PDF that cannot be shown falls back to it. No
  file card is a dead click any more.

## v0.35.1 — 2026-11-01

Pins: Cerea `0.35.1` (chat and `cerea-documents`), Pystino `0.21.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. No new settings required.

- **Deleting a chat from the sidebar deletes the chat you chose.** After chatting in a chat low
  in the list, its row moved to the top while its menu was open, and Delete could act on the chat
  that took its place. The menu now keeps the chat it was opened on, and the confirmation names it.
- **The migration tool says when no object store is set up in the container** (run
  `docker compose up -d` after `./configure --object-store`) instead of asking for an AWS region.

- **Audio attachments up to 25 MB** (about 25 minutes), the gateway's own limit; every other
  attachment stays at 10 MB. Audio now travels as binary form data, and the app's request limit
  (`BODY_SIZE_LIMIT`) is 40 MB. A file over its limit is refused before upload, with the limit named.
- **The composer's + menu offers "Add audio"** when a transcription model is available to the user
  ("Add text file" is now "Add file"), and Voice & audio shows whether audio works for your own
  account.

## v0.35.0 — 2026-10-31

Pins: Cerea `0.35.0` (chat and `cerea-documents`), Pystino `0.21.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. No new settings required.

- **Audio files in the chat.** Attach a recording (mp3, m4a, wav, ogg, webm, flac) and it is
  transcribed once, when it is uploaded, through the gateway with your own access and quota; the
  assistant reads the transcript, and the file's chip opens a player with the transcript. It needs
  a transcription model (Pystino 0.21.0 adds the kind; on Cortecs pick the "Transcription" type in
  Discover): choose it in Administration → Assistant → Voice & audio, or set
  `CHAT_TRANSCRIPTION_MODEL`. Recordings up to the 10 MB attachment limit (about 10 minutes).
- **Dictation with a transcription model.** Voice & audio now offers Browser, Transcription model
  or Off; with the model the microphone records (in every browser, Firefox included) and sends the
  audio through the gateway with the user's access. Existing `CHAT_DICTATION` values and the older
  `TRANSCRIPTION_BASE_URL`/`TRANSCRIPTION_MODEL` pair keep working as before (the pair still uses
  the deployment's key; it is deprecated).
- **An HTML artifact keeps its errors** when its live preview loaded before the reply finished.

- **Files can live in an S3-compatible store.** `CHAT_BLOB_STORE=s3` with `CHAT_S3_*` keeps
  attachments, generated files, knowledge uploads and previews in a bucket (AWS S3, Cloudflare R2,
  Backblaze B2, MinIO, Ceph) instead of MongoDB; MongoDB (GridFS) stays the default and nothing
  changes unless you opt in. New optional `rustfs` profile with a bundled RustFS
  (`./configure --object-store`), pinned by version and digest, on an internal-only network. An
  existing install keeps MongoDB until its files are copied with `scripts/blobs-migrate.mjs`
  (dry run, verification, optional deletion of the MongoDB copy); see `docs/storage.md`.

## v0.34.2 — 2026-10-31

Pins: Cerea `0.34.2` (chat and `cerea-documents`), Pystino `0.20.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. No new settings required.

- **Code runs survive the phone being locked.** When the page goes to the background while
  the assistant's Python is starting or running, the turn waits for it (up to 15 minutes,
  `CODE_PAUSED_WAIT_MS`) instead of giving up after a couple of minutes; a warm-up cut off by
  the lock starts again when the page is back, and the assistant gets the real output. The code
  card says "Runs in this browser — keep the page open until it finishes" on longer runs, and
  the screen stays on while code runs.
- **New admin setting `CHAT_CODE_EXECUTION`** (`browser`, the default, or `off`). `off` turns
  off every way the assistant runs code. It prepares a server-side sandbox, which is not
  available yet (`server` currently behaves as `off` and logs a warning). The older
  `CHAT_CODE_TOOL_ENABLED` keeps its meaning under `browser`.
- **Installing packages from PyPI is on by default.** Code may now fetch pure-Python packages
  from the public PyPI index unless a user turns it off in Settings, so users who never touched
  the setting get it on. The administrator switch `CHAT_PYODIDE_PYPI_DISABLED=true` still turns it
  off for everyone, and then the setting is no longer shown.
- **The files pane states the real retention.** It said files are kept for 30 days whatever
  Administration → Storage was set to; it now shows the configured period, or nothing when files
  never expire, and the assistant is told the same.

## v0.34.1 — 2026-10-30

Pins: Cerea `0.34.1` (chat and `cerea-documents`), Pystino `0.20.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. No new settings required.

- **Each area shows its own schedules.** The Schedules row in the chat sidebar lists and
  creates chat schedules only, and the one in the agents tree lists and creates agent schedules
  only; the editor no longer offers a switch between the two kinds.

## v0.34.0 — 2026-10-30

Pins: Cerea `0.34.0` (chat and `cerea-documents`), Pystino `0.20.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`, then
`docker compose up -d --force-recreate authelia` (see below).

- **Scheduled chats.** Any chat can run on a schedule: from a conversation's menu ("Schedule…")
  or the new Schedules row at the top of the sidebar, or by asking the assistant ("every Monday,
  summarise…"), which proposes the schedule on a confirmation card. Each schedule continues the
  same chat (default) or starts a new chat each time, and has its own Ask/Allow setting, never
  looser than your own approval setting: Ask refuses tools that need approval, Allow uses them as
  you would. Scheduled runs have no Python sandbox. A finished run marks the chat unread and
  can send a push notification. Schedules run as you, with your quota, model access and
  redaction rules, through the background access below.

- **Scheduled chats need background access.** The chat now asks the identity provider for
  `offline_access` on a browser's first sign-in (when the issuer lists it) and keeps one refresh
  token per person, which browser sessions and scheduled chats refresh through. The bundled Authelia
  chat client allows `offline_access`, the refresh-token grant and a 90-day refresh lifetime, and
  remembers the ordinary sign-in's consent for 90 days (Authelia cannot remember a consent that
  includes `offline_access`, so that one is asked once per browser). **To update**, after pulling:
  `docker compose up -d --force-recreate authelia` (the config is a mounted file); a chat that asks
  for `offline_access` before that gets `invalid_scope` once and signs in again without it. An
  external IdP must allow refresh tokens for the chat client (as galopin's already does);
  `OIDC_CHAT_OFFLINE_ACCESS=off` stops the chat asking.
  **Every user sees one extra consent screen at their first chat sign-in after the upgrade** (and once on each
  new browser): Authelia asks for consent whenever `offline_access` is requested and cannot remember it.
  A sign-in that is refused or fails while asking for it falls back to a plain sign-in, once per browser.

## v0.33.0 — 2026-10-30

Pins: Cerea `0.33.0` (chat and `cerea-documents`), Pystino `0.20.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. No new settings required. On
first start the chat builds a text index over conversations in the background
(minutes on a large install); until it is ready, chat search matches titles
only.

- **Redaction keeps working through tools and reasoning (Pystino 0.20.0).**
  With "anonymise and restore", the real values now come back in the
  assistant's thinking and inside tool-call arguments, so a form filled through
  the document tools gets the real fiscal code instead of a placeholder. What
  a follow-up request sends back (tool arguments, reasoning, tool results) is
  screened again on the way out, and a value caught once is replaced
  everywhere in the request. A short system note, identical on every turn so
  prompt caching keeps working, tells the model what the placeholders are and
  to use them as real values. Entity types can now use **same-length
  placeholders** (`#K3QF…#`) for fixed-width form fields.
- **File versions follow the conversation branch.** Editing an earlier prompt
  or regenerating a reply no longer shows files produced on the other branch,
  and re-sending an attachment makes it current again.
- **Scanned PDFs.** The document outline measures a scan's tilt and finds its
  blank lines, `place_text` can write along a sloping line (`along`,
  `rotate`), and `look_doc` can zoom into a region with a coordinate grid, so a
  scanned form is filled in a handful of steps with text that follows the
  printed lines.
- **Form text fits its field.** Filled values are sized to the field's height
  and a value that cannot fit is reported. When the document tools cannot do
  something (a tick in a printed box, an image), the assistant may draw an
  overlay in the sandbox, saved as the next version of the same file.
- **Search chat content.** `/chats` searches message text as well as titles
  (whole words, quoted phrases), with highlighted snippets; the search box
  stays pinned while the list scrolls.
- **Projects.** The project settings page is one column grouped in the order
  the assistant reads it, with a section index on wide screens; clicking a
  project in the sidebar opens its chats.

## v0.32.6 — 2026-10-29

Pins: Cerea `0.32.6` (chat and `cerea-documents`), Pystino `0.19.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. No new settings required.

- **The code card speaks plainly.** It says "Ran code", "Running code" and
  "Getting ready to run code" instead of naming Python.
- **A failed run no longer shows its traceback until you open it.** The folded
  card says "Failed" in its header; opening it shows the code and the full
  error as before. The assistant still receives the error.

## v0.32.5 — 2026-10-29

Pins: Cerea `0.32.5` (chat and `cerea-documents`), Pystino `0.19.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. No new settings required.

- **The sandbox sees the conversation's files again.** On deployments served
  under a base path, the sandbox's downloads dropped that base path, every
  mount was silently skipped and `/mnt/data` looked empty. Attachments,
  produced files and knowledge mounts are mounted again — a code step after a
  document step finds the document, on a fresh page load and in a
  conversation reopened later.
- **Flattened PDFs report their values at the right positions.** The text
  extraction now applies the placement in effect when a form's flattened
  content is drawn (values were reported at the page's bottom-left corner),
  so the assistant can check a filled form against the real layout instead
  of inventing a caveat.
- **PDF forms: two answers ready.** The filled values are vector text
  (Helvetica), sharp in the file; macOS Preview shows them soft until the
  field is clicked — a viewer quirk, not the file. If the form will be sent
  or printed and must look the same everywhere, ask for the flattened copy.
- **The admin screens consolidate from nine tabs to six** — Knowledge, Web,
  Connectors, Skills, Assistant, Storage — with the five old addresses
  redirecting to their sections (bookmarks keep working) and a Console
  button in the title row when the console is enabled.
- **Artifacts preview during the turn.** A preview appears as soon as the
  artifact's content is complete, not only at the end of the turn; markdown,
  SVG, mermaid and HTML update live while the assistant writes, each at its
  own pace (HTML in its sandboxed iframe, only when the stream pauses).

## v0.32.4 — 2026-10-29

Pins: Cerea `0.32.4` (chat and `cerea-documents`), Pystino `0.19.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. No new settings required.

- **Document versions.** Files a conversation produces or uploads are kept as
  versions per name: the doc tools take a version number (or "previous"),
  `doc_outline` lists a name's versions, an edit with a version and no
  operations restores it, and the version list marks the current one. A file
  re-uploaded under a name that already has versions becomes the newest
  version and the default edit source; the sandbox mounts the current version
  of every name at /mnt/data.
- **PDF forms, round 2.** `look_doc` shows a form's pages with its fields
  drawn; `doc_outline` lists each field's rectangle, label and options plus a
  page's lines, within a page and time budget; a new `doc_edit place_text`
  writes text at a position (shrinking to fit, floor 6 pt, reporting what was
  clipped) for forms without fields; flattening saves a `-flattened.pdf`
  copy and never touches the original; the pdf-tools skill's rules say to
  match fields by label and position, never to flatten unasked and never to
  rebuild an official form.
- **Security hardening (CVE-2026-111497, Brotli decoder).** The chat's Node
  base images are pinned at the fixed versions (24.22.1 / 22.23.4-slim), the
  kit's MCP image is pinned by digest, and the web-fetch browser no longer
  advertises Brotli. A `SECURITY.md` note documents it.
- **Wide embedding models.** When a provider ignores the requested vector
  width and answers wider than the store indexes (as Cortecs does for
  qwen3-embedding-8b, 4096 against 3072), the chat now cuts the vectors to
  the store's width for models documented as Matryoshka-trained (Qwen3
  Embedding, OpenAI text-embedding-3, Nomic v1.5/v2, Jina v3/v4,
  mxbai-embed-large, Snowflake Arctic L v2), for documents and searches
  alike; other too-wide models fail with a message naming the model and the
  known families.
- **Delete in the chats lists.** The row menu on a project's chats and on the
  Chats page offers Delete, through the same confirmation as the sidebar's.
- **Maps skills use fewer tools.** A venue's address comes from the web,
  routes, distances and map links from OpenStreetMap, instead of calling
  Geoapify for each.
- **An example of the administrator's instructions** is in the docs
  (Administration page), covering maps, documents, web and general conduct.
- **Note on downgrades:** this release replaces the deliverables'
  `(conversationId, sha256)` uniqueness with `(conversationId, name, sha256)`
  and adds `(conversationId, name, version)`; a database restored into an
  older chat leaves those indexes non-unique and dedupes less.

## v0.32.3 — 2026-10-28

Pins: Cerea `0.32.3` (chat and `cerea-documents`), Pystino `0.19.0`.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. No new settings required.
Pystino 0.19.0 runs two database migrations on start (0073, 0074).

- **The assistant can look at documents.** A new tool shows a model that reads
  images the pages or slides of a Word, Excel, PowerPoint or PDF file in the
  chat (up to 6 at a time), so it can check the layout of what it made and fix
  broken slides or pages, or read a scanned PDF as it looks. Office files are
  rendered by LibreOffice through the kit's converter, so fonts can differ
  slightly from Microsoft Office.
- **Images in tool results, per model.** In the Pystino console each model has
  an "Images in tool results" capability, on by default for models that accept
  images; turn it off for a model that ignores or mishandles them. A standalone
  chat uses `toolImages: false` in `MODELS`. If a provider refuses a request
  because of its images, the chat retries once without them instead of failing.
- **Protection against instructions hidden in content.** Web pages, documents,
  page images, connector results and passages retrieved from knowledge bases
  or past chats are now marked as content from outside, in the tool
  descriptions, around each result and in the system prompt, so the assistant
  reports instructions it finds there instead of following them. In our tests
  no model obeyed planted instructions with this in place; tools that act still
  ask for approval as before.
- **Per-user quota resets and a Quota usage page** (Pystino console): reset one
  user's consumption of a per-user quota without resetting everyone, and see,
  per user, every quota that applies, how much is used and when it resets.
- **A back link in project chats:** a chat in a project shows "← project name"
  at the top, back to the project's chat list.
- **PDF forms without fields** (drawn blanks, scans) are written onto the
  original page or rebuilt, on request, instead of being declared impossible;
  the assistant also finds the sandbox's PDF library (reportlab) reliably.
- **Document service:** new render endpoint; redeploy `cerea-documents` with the
  chat (the kit does this with `docker compose pull`).

## v0.32.2 — 2026-10-28

Pins: Cerea `0.32.2` (chat and `cerea-documents`), Pystino `0.18.1` (unchanged).
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. No new settings required.

- **Assistant instructions for the whole deployment.** Administrators can
  write one set of instructions that every chat follows, under Administration →
  Assistant instructions (up to 4,000 characters). They come first, before each
  user's own instructions, and reach sub-agents too, so style rules such as
  "keep answers short" also shorten research reports. A switch decides whether
  users can read them in Settings; when it is off they still apply. Coding
  agents on users' machines are not affected.
- **Filling PDF forms.** Upload a fillable PDF and ask the assistant to fill
  it: it lists the form's fields (every type, on every page, with the values
  each accepts), fills them, and checks each value first: a value a field
  doesn't accept is refused with what it takes, and nothing is written. The
  filled file is saved as a new version, shows its values in every viewer,
  and can be flattened on request. Digitally signed PDFs are refused (filling
  would break the signature), as are XFA forms and encrypted files; characters
  the form's font can't show are refused by name (Italian accents and € work).
- **Map skills avoid OpenStreetMap's place search.** Both example skills now
  send place searches to Geoapify or a web search, because the public Overpass
  servers time out. The kit README shows how to hide those tools with
  `OSM_DENY_TOOLS` in the `mcp-osm` service.
- **Document service:** PDF can now be outlined and edited (form filling only);
  new limits `CEREA_DOCUMENTS_MAX_PDF_PAGES` and `CEREA_DOCUMENTS_MAX_PDF_FIELDS`.

## v0.32.1 — 2026-10-27

Pins: Cerea `0.32.1` (chat and `cerea-documents`), Pystino `0.18.1` (unchanged).
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. No new settings.

- **Connectors the deployment provides are configured only in Admin →
  Connectors.** In Workspace everyone sees them read-only, administrators
  included, with the same card for every connector: its status, how many tools
  it has, and the list of tools. Admin → Connectors can now edit a connector you
  added (name, address, a description the assistant reads, the shared key), and
  repair one that uses sign-in (Re-check, and the app's client id and secret).
  Changing a connector's address signs everybody out of it.
- **Tools are checked when a connector is added** or its address or key
  changes, and every card says how many tools it has, that they haven't been
  checked yet, or why they couldn't be listed. A connector whose tools aren't
  known is still named to the assistant with its address, so it can be found.
  Error details, and addresses carrying a key, are shown only to
  administrators; Admin warns when a key is written into an address.
- **A sent message no longer comes back as a draft.** It happened when the
  reply was cut off (a dropped connection, a phone going to sleep), and in the
  agents composer when you switched agent while a message or a command was
  sending. A message the server refuses (a rate limit, a server error) now goes
  back into the box instead of being lost.
- **The agent panel no longer flashes.** It keeps your machines and sessions
  between visits and refreshes them in the background, changing only what
  changed.
- **The plan stays current.** The assistant updates its plan after every
  finished step, not only at the start.
- **No PDF just to preview a file.** The assistant no longer converts a deck
  or document it made to PDF to show it: the chat already previews it. It makes
  a PDF when you ask for one.
- **Phones:** tapping Off, On or On, locked in Admin → Connectors no longer
  scrolls the page away; pills ("Built-in", "Remembered for you") stay on one
  line with a large text size; memory and project cards put their buttons
  under the text.
- **Geoapify in the kit's MCP example.** The kit README shows the
  `MCP_SERVERS` entry for Geoapify's hosted MCP server, with a placeholder for
  your key (there is no container to run; every call costs Geoapify credits),
  or add it under Admin → Connectors with a shared key.
- **Two example map skills:** `tools/mcp/skills/maps-routing` for the
  OpenStreetMap server alone, and `tools/mcp/skills/maps-routing-geoapify` for
  OpenStreetMap with Geoapify, including how to pick a Geoapify place category.
  Add one of them in Admin → Skills.

## v0.32.0 — 2026-10-27

Pins: Cerea `0.32.0` (chat and `cerea-documents`), Pystino `0.18.1` (unchanged).
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. No new settings.

**After updating, check Admin → Connectors.** Every connector, including the
ones in `MCP_SERVERS`, starts **On**, and every person has them all on,
their own connectors too. Choices kept in old browsers are lost. Set anything
people shouldn't have to **Off**, and mark connectors used in nearly every chat
as **Always loaded**.

- **Connectors are switched in one place: Workspace → Connectors.** The
  composer no longer lists them, and chats no longer have their own selection.
  Administrators set each deployment connector to Off, On (people may switch it
  off) or On, locked, under Admin → Connectors.
- **Tools load when they're needed.** The assistant sees each connector as one
  line and loads its tools only when a request needs them; a short "Loaded
  Maps" line shows when it does. Conversations that don't use a connector no
  longer pay for its tool descriptions (in our measurement, about 5,700 tokens
  of tool definitions dropped to about 2,300 with search and maps enabled). A
  connector marked "Always loaded" is there from the start.
- **Retired: a project's connector defaults.** They are ignored, and the
  section is gone from the project page.
- **PowerPoint: fix one slide without rebuilding the deck.** The assistant can
  replace a slide, add one, or move or resize a shape. It reads the deck's look
  back from the file and leaves every other part of the file unchanged.
- **PowerPoint: fewer false "will not fit" warnings.** The note now appears only
  when text runs off the slide, out of its card, or onto other text, and says
  how much room it needs.
- **PowerPoint: more room for design.** Up to 40 shapes per slide, text down to
  8 pt, a text colour per shape and a size per run. Slide titles follow the
  theme's heading size, and `slide_numbers` numbers every slide but the first.
  Limit errors are one short sentence.
- **New screenshots** in the README and the documentation.

## v0.31.1 — 2026-10-27

Pins: Cerea `0.31.1` (chat and `cerea-documents`), Pystino `0.18.1` (unchanged).
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. No new settings.

- **Decorative shapes can run off the slide edge.** A circle or band without
  text may extend past the edge, as long as part of it stays on the slide; it is
  clipped there when presenting. Shapes with text must still be fully on the
  slide. In 0.31.0 any shape past the edge made the whole deck fail.
- **Clearer errors from the document tools.** A value out of range now says the
  field, the value and the allowed range, without a list of unrelated settings.
- **The tool card shows the whole request.** A document's content (and any
  other structured input) now appears under the card's Input, pretty-printed and
  shortened visibly when very long; before, it was missing.
- **A maps skill in the kit.** `tools/mcp/skills/maps-routing/SKILL.md`, beside
  the OpenStreetMap example, tells the assistant which map tool answers which
  question and to use a web search when the place search doesn't answer, without
  retrying it. Add it in Admin → Skills. The kit README also explains how to
  order `OVERPASS_BASE_URL` (the server that answers first, the ones that tend
  to hang last).
- **Documentation for Word, Excel, PowerPoint and PDF files**, rewritten: what
  to ask for, styling, templates, designed slides, versions, previews and
  limits, plus the administrator notes and a mention in the README.

## v0.31.0 — 2026-10-27

Pins: Cerea `0.31.0` (chat and `cerea-documents`), Pystino `0.18.1` (unchanged).
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. No new settings.

- **Decks the assistant creates can now be designed.** A slide can have a
  background (a colour, a two-colour gradient, or a picture cropped to fill the
  slide) and up to 30 shapes placed where you want them: rectangles, rounded
  cards, circles, lines, arrows, chevrons and text boxes, each with its own text.
  Every shape is kept on the slide, shapes sit behind the title and body unless
  asked otherwise, and you are warned about text that won't fit, shapes over the
  slide's text, and text that is hard to read on its background. Word, Excel and
  PDF files are unchanged.
- **A custom design when you ask for one.** Ordinary decks are still made with
  the document tools. If you explicitly ask for a custom visual design the tools
  can't express, the assistant may build the deck in the sandbox instead, and
  says so. When it is unclear which you want ("make it look great"), it asks you
  first.

## v0.30.1 — 2026-10-26

Pins: Cerea `0.30.1` (chat and `cerea-documents`), Pystino `0.18.1` (unchanged).
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. (From 0.29.x, run `./configure`
once first, as for 0.30.0.)

- **Decks the assistant creates are laid out properly.** In 0.30.0 most content
  slides had their title cut off at the top, text and tables overlapping it, and
  two-column slides squeezed into the left half; dense slides shrank to 12 pt.
  The built-in 16:9 layouts are now built for that size, tables, pictures and
  charts sit below the title, text uses 20–24 pt and shrinks no further than
  14 pt (the assistant is told to split the slide instead). Decks made from your
  own template were not affected.
- **Pictures taller than the page** no longer break a PDF or run off a Word page.
- **A chat answer can no longer run forever.** Under load, a model could stop
  sending halfway through an answer without closing the connection; the chat
  then waited indefinitely and the conversation kept its "answering" dot. Now an
  answer is stopped when the model sends nothing for 5 minutes ("The model
  stopped responding, so this answer was stopped. Try again."), and any one
  answer is stopped after 30 minutes. What was already written is kept. Waiting
  for your approval or your answer to a question doesn't count. Operators can
  change both with `CHAT_STREAM_IDLE_TIMEOUT_MS` (at least 30000) and
  `CHAT_TURN_MAX_MINUTES` (at least 1).

## v0.30.0 — 2026-10-26

Pins: Cerea `0.30.0` (chat and the new `cerea-documents` service), Pystino `0.18.1` (unchanged), Authelia 4.39.22 (unchanged).

**To update, once:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
**`./configure`** (it keeps your answers and adds the document service's secret,
`CHAT_DOCUMENTS_SECRET`), then `docker compose pull && docker compose up -d`.
Without the `./configure` step the new `documents` container does not start and
the document tools stay off; the chat itself is unaffected. No database migration.

- **The assistant creates and edits Word, Excel, PowerPoint and PDF files on the
  server, with dedicated tools instead of writing code.** A new service,
  `cerea-documents` (released with Cerea, on by default with the chat, on an
  internal network with no internet access, read-only and resource-limited),
  does the work:
  - **Creating:** reports, letters, workbooks, decks and PDFs from a structured
    description: headings, lists, tables, images, page setup, headers and
    footers, formulas, slides with layouts and notes. Styling follows what you
    ask for (fonts, colours, accent); to use your own look, upload a template
    in the chat and ask for it.
  - **Charts:** native (editable in Word, Excel and PowerPoint) or as a picture;
    PDFs get a picture.
  - **Templates:** upload a Word, PowerPoint or Excel template with
    `{{placeholders}}` and the assistant fills it.
  - **Editing a file you supply** changes only what was asked (text, cells,
    tables, slides, images); everything else stays exactly as it was, and Word
    edits can be tracked changes. Each edit is saved as a new version, and the
    assistant tells you what changed.
  - Settings: `CHAT_DOCUMENTS_URL` (empty turns the tools off),
    `DOCUMENTS_MEM_LIMIT`, `DOCUMENTS_CPUS`.
- **The OpenStreetMap example server works.** If you run it from
  `tools/mcp/`, edit your `compose.override.yaml` by hand: the `mcp-osm`
  service now runs `osm-mcp` 0.3.2 instead of `osm-mcp-server` 0.1.1, which
  failed (Overpass and Nominatim answered 406 because it sent no identifying
  User-Agent, and its walking routes were car routes). In your override:
  - `command:` → `[--port=8096, --host=0.0.0.0, --stateless, --pass-environment, --, npx, -y, osm-mcp@0.3.2]`
  - `environment:` → add `NPM_CONFIG_CACHE: /cache/npm` and
    `OSM_USER_AGENT: "cerea (+your contact address)"` (required by Nominatim's
    usage policy; a value containing `example.org` is refused); the `UV_*`
    entries can go.
  - `healthcheck:` → `start_period: 120s`.

  Then `docker compose up -d --build mcp-osm` (the proxy image now includes
  Node 22). The service name, port, `MCP_SERVERS` and `MCP_INTERNAL_HOSTS` are
  unchanged; other servers in the override keep working.

## v0.29.0 — 2026-10-26

Pins: Cerea `0.29.0`, **Pystino `0.18.1`**, Authelia 4.39.22 (unchanged).
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. No database migration.

- **Large documents are read again.** A long PDF (tens of pages) could fail with
  "the document reader failed": the gateway gave the local extractor only 10
  seconds. Document extraction now has its own limit, 180 s by default
  (`GATEWAY_EXTRACTOR__TIMEOUT_SECONDS` on the gateway, `CHAT_OCR_TIMEOUT_MS` in
  the chat), and says which setting to raise if it is ever reached.
- **Attached files survive a stopped code run.** When a run in the browser
  sandbox hit its time limit, the attachments disappeared for the rest of the
  chat. They are now restored whenever the sandbox restarts, and the assistant is
  told so. The time limit is 60 s (was 20), adjustable with
  `CHAT_CODE_RUN_TIMEOUT_SECONDS` (5 to 300).
- **Only real deliverables are offered as downloads.** Files the code saves in
  `/mnt/output` become download cards; scratch files no longer do.
- **Editing your own Office files keeps everything else intact.** The Excel,
  Word and PowerPoint skills now edit a workbook, document or deck you supply
  precisely: only the cells, text, tables, placeholders or slides asked for
  change, formatting and other sheets stay as they were, and Word edits can be
  tracked changes you accept or reject. The assistant checks the result and tells
  you what changed.
- **Pystino 0.18.1:** the console's sidebar stays put on every page (form pages
  narrow only their content); usage and summary pages use the full width.

## v0.28.0 — 2026-10-26

Pins: Cerea `0.28.0`, **Pystino `0.18.0`**, Authelia 4.39.22 (unchanged).
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. The gateway runs one database
migration on start (0072, additive).

- **Web searches can be priced per request.** On the console's Web search page,
  set a price per search backend (in your billing currency or another); 0 means
  "billed out of band". Searches show their cost in the usage tables and reports,
  and count towards cost limits. Every backend starts **unpriced** after the
  update, so nothing is billed until you set a price; reports note unpriced
  searches. Past searches are not repriced.
- **A clearer redaction rule page.** Name first, then who it applies to, what to
  hide (only the kinds of data the rule changes, in a compact table), your own
  patterns and the never-hide list; a live summary of what the rule does and a
  test box that shows what a provider would receive, before you save.
- **A project's chat memory is no longer offered as a knowledge base.** It can't
  be attached to a project or a chat (which allowed a project to include its own
  memory); the Knowledge page lists it apart, under "Project chat memory", and
  admins can still reindex it.
- The console's Providers page drops the read-only catalogue list; the provider
  catalogue itself is unchanged.

## v0.27.0 — 2026-10-25

Pins: Cerea `0.27.0`, Pystino `0.17.2` (unchanged), Authelia 4.39.22 (unchanged).
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`.

- **A reply always comes.** When the assistant uses many tools, a turn no longer
  ends with no answer: if it runs out of steps, or finishes with nothing written,
  it is asked once more, without tools, to answer with what it found and say what
  it couldn't do. The step limit per turn is now 20 (was 10).
- **A broken connector can't eat the turn.** After a tool fails the same way twice,
  it is set aside for the rest of that turn and the assistant carries on without it.
- **New built-in skill: Weather.** Forecasts, rain, wind and air quality for any
  place from Open-Meteo (no API key; free for non-commercial use), with several
  forecast models compared for rain.
- Fix: the assistant's thinking no longer risks leaking into the code that shows
  replies; the think tag now lives in one place in the source.

## v0.26.1 — 2026-10-25

Pins: Cerea `0.26.1`, Pystino `0.17.2` (unchanged), Authelia 4.39.22 (unchanged).
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. (From 0.23.x, read the MongoDB note
under v0.24.0 first. No galopin update on machines: none of this touches the
agent.)

This is the release to use: v0.26.0 was tagged but never published — its image
build failed before anything was pushed, so it shipped no image, no GitHub
release, and `stable` never moved to it. Everything below was written for
v0.26.0 and ships in this one.

- **The image build has more room.** The builder heap defaults to 6144 MB
  instead of 3072: building the client bundle outgrew 3 GB, and the v0.26.0
  image build stopped with an out-of-memory abort. The running server keeps
  Node's default.
- **The connectors pill explains itself.** When the model you are talking to
  can't use connectors, the pill above the composer is dimmed, and tapping,
  hovering or focusing it (or opening the connectors menu) says why — instead of
  the old crossed-out pill that said nothing.
- **The whole interface takes its words from one message file.** Every screen —
  chat, connectors, projects, models, skills, knowledge, memory, admin, settings
  and the /code agents panel — now reads its labels, buttons, toasts and errors
  from the chat's message catalogue, all 2,384 of them in English. Nothing
  changes on the surface; this is what makes adding another language a matter of
  filling in one file. Long numbers, like a token count, now show with thousands
  separators.
- **Message actions stay through a turn, and a slash command reads like a
  sentence.** Copy and Fork remain on every finished message while a reply
  streams (only the streaming message hides its actions), a `/command`'s own
  text is no longer drawn in the code font, and a question whose options
  already include "Something else" shows one free-text entry instead of two.
  Edit and Retry still wait for the turn to end.
- Test-side only: a long-session end-to-end test scrolls with the wheel the
  way a reader does, and a couple of test helpers were tightened.

## v0.26.0 — 2026-10-25

Pins: Cerea `0.26.0`, Pystino `0.17.2` (unchanged), Authelia 4.39.22 (unchanged).
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. (From 0.23.x, read the MongoDB note
under v0.24.0 first. No galopin update on machines: none of this touches the
agent.)

- **The connectors pill explains itself.** When the model you are talking to
  can't use connectors, the pill above the composer is dimmed, and tapping,
  hovering or focusing it (or opening the connectors menu) says why — instead of
  the old crossed-out pill that said nothing.
- **The whole interface takes its words from one message file.** Every screen —
  chat, connectors, projects, models, skills, knowledge, memory, admin, settings
  and the /code agents panel — now reads its labels, buttons, toasts and errors
  from the chat's message catalogue, all 2,384 of them in English. Nothing
  changes on the surface; this is what makes adding another language a matter of
  filling in one file. Long numbers, like a token count, now show with thousands
  separators.
- **Message actions stay through a turn, and a slash command reads like a
  sentence.** Copy and Fork remain on every finished message while a reply
  streams (only the streaming message hides its actions), a `/command`'s own
  text is no longer drawn in the code font, and a question whose options
  already include "Something else" shows one free-text entry instead of two.
  Edit and Retry still wait for the turn to end.
- Test-side only: a long-session end-to-end test scrolls with the wheel the
  way a reader does, and a couple of test helpers were tightened.

## v0.25.0 — 2026-10-25

Pins: Cerea `0.25.0`, Pystino `0.17.2` (unchanged), Authelia 4.39.22 (unchanged).
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. (From 0.23.x, read the MongoDB note
under v0.24.0 first.)

- **Plainer wording throughout.** MCP servers are now **Connectors**, the ones
  everyone gets are **Built-in connectors**, artifacts are **Files**, system prompts
  are **Instructions**, and error messages say what happened and what to do. The
  agent area and Local connectors keep their technical terms. Connector cards no
  longer change colour with their state; only the status label does. The
  wording rules are in `docs/writing.md`.
- **A project's default connectors include the built-in ones**, and a new chat in
  the project starts with them on.
- **Groundwork for translations**: the interface text is moving into message
  files (Settings first). English is the only language; nothing changes for
  people using it.
- **Security: headless browser image updated to Playwright 1.64.1** (Node 24.22.1,
  Brotli decoder fix, CVE-2026-111497). `PLAYWRIGHT_IMAGE` and `PLAYWRIGHT_VERSION`
  default to 1.64.1; a pinned older image keeps its old Node until you change it.

## v0.24.0 — 2026-10-24

Pins: Cerea `0.24.0`, **Pystino `0.17.2`**, Authelia 4.39.22 (unchanged).
**To update:** first read the MongoDB note below, then `cd ~/cerea/kit && git pull`
(or `./get-kit.sh`), then `docker compose pull && docker compose up -d`.

**Upgrading from 0.23.x: if your `.env` has no `MONGO_IMAGE` and your data is on
MongoDB 4.4, add `MONGO_IMAGE='mongo:4.4.30'` to `.env` BEFORE you pull the new
kit** (or `./configure --set MONGO_IMAGE=mongo:4.4.30`), or move the data with
`tools/mongo-upgrade`. Without the pin the chat database would start on MongoDB 8,
which cannot open data left by 4.4.

- **MongoDB 8 is the default everywhere.** `compose.yaml` now defaults
  `MONGO_IMAGE` to `mongo:8.0.34`; 4.4 runs only when `MONGO_IMAGE` pins it. A fresh
  install still gets the host-based choice written by `./configure` (4.4 on a host
  without AVX or on a Linux 6.19 to 7.0.13 kernel). `./configure` on an existing
  `.env` with no `MONGO_IMAGE` writes nothing and prints the note above;
  `./configure --check` treats a missing `MONGO_IMAGE` as MongoDB 8 (an error on a
  host that cannot run it, with the image to use instead).
- **Move chats into, between and out of projects**: "Move to project…" in the
  menu of every chat (sidebar, chats list, project page), with a project picker;
  on desktop, drag a chat onto a project folder, or out to Chats. Only the
  person who started a chat moves it into a project; a project's owner can still
  take a chat out. The project's memory follows: a chat moved in is indexed into
  it (its earlier messages included), one moved out leaves it. On a phone the
  project page keeps chat titles readable and the top bar shows the project.
- **New background tones: Neutral, Cool and Warm** replace Gray, Slate and Stone
  (a saved choice carries over: Gray → Neutral, Slate → Cool, Stone → Warm),
  with a clear step from page to sidebar to cards to composer in dark mode, and
  secondary text that meets WCAG AA contrast everywhere it was faint.
- **"Provided by this deployment"**: the `MCP_SERVERS` servers from `.env` and
  the connectors an admin adds in the app now appear together in one group, for
  everyone, in Workspace → MCP and in the composer's menu; the admin MCP page
  lists the `.env` servers read-only.
- Removed: the upstream prompt-example bar above an empty chat, and the favicon
  stack in the composer's MCP pill.
- Fixes: a question card no longer loses the option you picked or text you were
  typing when it redraws; a Thinking block you opened stays open when the reply
  ends; the Projects sidebar no longer shows a folder's chats from before a move,
  and a folder that failed to load says so and retries; no white band around
  the composer on tinted backgrounds.
- **Pystino 0.17.2:** the console dims Presidio-only redaction settings when
  Presidio is not the engine in force, and long values (redirect URIs, ids,
  tokens) wrap on a phone.

## v0.23.1 — 2026-10-23

Pins: Cerea `0.23.1`, **Pystino `0.17.1`**, Authelia 4.39.22 (unchanged).
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. Update galopin on machines that
serve local connectors (faster connectors, clearer logs, `--mcp-config`).

- **Local connectors are much faster.** Each server keeps one shared
  connection instead of one per conversation (a new chat no longer starts a new
  server process on the machine), and the protocol a server speaks is
  remembered, with a 10-second probe instead of the SDK's 60 seconds. galopin
  logs each server process it starts and stops, with the reason.
- **`galopin run --mcp-config <path>`** (or `GALOPIN_MCP_CONFIG`) reads the
  connectors from any file, e.g. an existing Claude Desktop or Claude Code
  config; only its `mcpServers` is read.
- **Server-side MCP servers**: `tools/mcp/` is an example override that runs
  stdio MCP servers (`uvx` ones: web search, OpenStreetMap) as containers on the
  stack's network through `mcp-proxy`, offered to everyone as Base Servers. The
  chat reads `MCP_SERVERS` from `.env`, and the new `MCP_INTERNAL_HOSTS` names
  the exact service hostnames allowed over plain http on that network; nothing
  else is opened. Shared by everyone who signs in: no personal credentials (use
  local connectors for those). See the README, "Server-side MCP servers".
- **Pystino 0.17.1:** every built-in provider states where it processes data,
  its retention, zero-retention and training terms from dated primary sources
  (routers say "Various"); Nebius moves to its Token Factory endpoint and
  Mistral to its EU endpoint (EU inference, billed at 1.1x by Mistral), with a
  "Use catalogue endpoint" button for existing providers whose address differs;
  the console uses one type scale on every page.
- Fixes: `kit/dev/build.sh` builds origin's commit and every image the profiles
  need; galopin explains why Cerea refused its connection, and a call in flight
  when the link drops is reported as dropped, not unreachable; the setup guide
  says to sign in to Cerea once before running galopin.

## v0.23.0 — 2026-10-23

Pins: Cerea `0.23.0`, **Pystino `0.17.0`**, Authelia 4.39.22 (unchanged).
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then
`docker compose pull && docker compose up -d`. The gateway runs two database
migrations on start (0070, 0071). Update galopin on machines to use local
connectors; existing agent machines keep working without the update.

**Upgrade notes**

- **Conversation sharing is removed**, with the HuggingChat mode it came from
  (no Cerea user could create a share link). Old `/r/<id>` links stop working;
  stored share rows stay in the database, are still erased with an account and
  swept with their conversation.
- **Dictation** now needs `TRANSCRIPTION_BASE_URL` as well as
  `TRANSCRIPTION_MODEL` (with only the model set, the microphone used to send
  the person's token to the Hugging Face router).
- Gone with the hard fork: the Omni router and every `LLM_ROUTER_*` setting,
  the `HF_*` settings and the `HF_TOKEN` alias of `OPENAI_API_KEY`, the legacy
  v1 API routes, MongoDB IAM (`MONGODB-AWS`) authentication, and the unused
  `assistants` collection (its data is left in place). `.env` is rewritten:
  `OPENAI_BASE_URL` and `OPENID_PROVIDER_URL` have no default (the kit sets
  both).
- **Keycloak** is an ordinary external OIDC provider now, no longer a bundled
  kind: providers of kind `keycloak` become `generic`, and the Keycloak admin
  sync adapter is withdrawn (SCIM is unchanged). `GATEWAY_OIDC__KIND=keycloak`
  still boots.
- **Code agents and the new Local connectors capability** are group
  capabilities shown and enforced only on a deployment with the chat
  (`GATEWAY_CHAT__ENABLED`, which the kit sets). On a standalone Pystino they
  are hidden. Local connectors is on for existing and new groups.

**New**

- **Local MCP connectors** (ADR 0102): run MCP servers on your own machine and
  use them from your chats, with nothing exposed to the internet. A
  connectors-only galopin (`galopin enroll --connectors-only`, then
  `galopin run`) reads a Claude-format `mcp.json`, dials out to Cerea, and
  passes MCP through unchanged. Approve the machine in Workspace → **Local
  connectors**, where the setup guide is; its servers appear in the MCP panel
  as "<server> · on <machine>". The machine's `allowedTools` is a ceiling the
  chat cannot raise, every tool asks for approval, and a server's OAuth sign-in
  is started from the chat with the tokens kept on the machine. Such a machine
  never appears in the Agents panel. `LOCAL_CONNECTORS_ENABLED` (on in the kit).
- **One card for every produced file**, live and after a reload: the run shows
  as one "Ran Python" row with its status, files as rows inside it with names
  that keep their extension, a file whose save failed says so (with Retry), and
  PDFs and converted Office files preview in the page with pdf.js on every
  device, phones included.
- Agent-made schedules can stop after a number of runs.
- Pystino 0.17.0: console tables are denser and list pages wider, row actions
  sit in a "⋯" menu, and the console's API types are generated from the
  gateway's schema.

**Fixes**

- `pystino idp check` and `./configure` recognise GitLab's device flow (as
  galopin always did), and configure shows why the check failed.
- The chat image builds on a small host (`BUILD_HEAP_MB`, default 3072); the
  kit's `dev/build.sh` builds origin's commit of a branch, and every image the
  profiles need.
- Loading older messages keeps the visible one in place and leaves the messages
  on screen untouched; markdown renders faster after a view change.
- Delegate profile names typed on a phone are accepted; the new-session dialog
  names the machine's backend instead of a one-item list.
- galopin: a sign-in no longer reads as "needs sign-in" for a moment; it logs
  why Cerea refused it; it writes the protocol's null and empty fields (five
  fixes found by the new shared protocol fixtures).

## v0.22.2 — 2026-10-22

Pins: Cerea `0.22.2`, **Pystino `0.16.0`**, Authelia 4.39.22 (unchanged).
**To update:** `docker compose pull && docker compose up -d`. Machines do not
need the galopin update.

- **Security hardening** from an architecture review:
  - with a sign-in configured, a signed-out visitor can only read what the
    landing page, the sign-in redirect and a share link need; every other
    route now answers 401 or sends them to sign in. Among what was reachable
    before: the page-fetching proxy (`/api/fetch-url`), the list of the
    deployment's MCP servers, and `/metrics` on the app port (the separate
    `METRICS_PORT` is unchanged);
  - `ADMIN_CLI_LOGIN` is off by default and always off when OpenID is
    configured;
  - the app may no longer be framed by other sites by default
    (`ALLOW_IFRAME=true` restores it), and the huggingface.co framing
    allowance is gone;
  - the anonymous `__debug/openai` route is removed;
  - the headless browser behind page fetching checks every request it makes,
    not only the first address.
- **Take photo** in the composer's attach menu on phones and tablets opens the
  camera directly.
- A share link to a chat with an assistant reply failed and redirected home;
  it opens again.
- A message whose markdown worker crashed stayed raw text with unformatted
  code blocks; it is rendered anyway.
- **Pystino 0.16.0:** decision models (a metered model kind that answers typed
  questions with probabilities), a fix for a startup race when several
  gateway workers seed the bundled directory at once, and capability defaults
  for new groups in the console, with "turn on/off for all" buttons.

## v0.22.1 — 2026-10-22

Pins: Cerea `0.22.1`, Pystino `0.15.0`, Authelia 4.39.22 (unchanged).
**Use this release, not v0.22.0.** v0.22.0 was tagged and its image published
while CI was red on it; `stable` never moved to it and there is no GitHub
release for it. Everything v0.22.0 describes below ships here.
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`) so the new
`providers.d/` directory exists, then `docker compose pull && docker compose up -d`.
Machines do not need the galopin update.

- A sub-agent could fail on its first tool call if it ran in the first
  moments after the chat started (before the database connection was up): the
  log of its steps is now best-effort and never stops it.
- The release script no longer treats "no CI run on this commit" as a pass.

## v0.22.0 — 2026-10-22

**Superseded by v0.22.1; do not deploy v0.22.0.**

Pins: Cerea `0.22.0`, **Pystino `0.15.0`**, Authelia 4.39.22 (unchanged).
**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`) so the new
`providers.d/` directory exists, then `docker compose pull && docker compose up -d`.
Machines do not need the galopin update.

- **Sub-agents in the chat.** The assistant can hand a self-contained task
  to a sub-agent (`delegate`) that works in its own context and returns only
  its answer, so long reading never fills the conversation. A **research**
  preset does web research and answers with cited sources. Up to 3 run at
  once and 10 per turn; each has a step, token and time limit and is billed to
  you like any turn; Stop cancels them all. A sub-agent may use your MCP
  connectors only for tools already approved in the conversation (or all of
  them when the chat auto-accepts tools); it never runs code or delegates
  again. It uses the conversation's model unless the assistant picks another
  one you can use. Each sub-agent is its own card in the reply. On by
  default; Administration → Sub-agents turns it off.
- **Plans.** In chats whose model has tools, the assistant can keep a visible
  plan for multi-step work, updated as it goes.
- **The ML Assistant mode is removed** (an upstream leftover that was off by
  default). Conversations started in it continue as ordinary chats.
- **Pystino 0.15.0:**
  - **Provider catalogue in YAML.** Provider descriptions (endpoint, plugin,
    region, data retention, dated price hints) ship with the gateway, and an
    operator can override any field, or add a provider, with YAML files in the
    kit's new `providers.d/` directory (read at gateway start; no secrets
    there). The console shows where each value comes from.
  - **Usage charts** in the console (spend, tokens and requests over time, by
    group, user, model or provider) and a per-provider breakdown in the
    reports. A person's own usage page shows only their own figures.
- Test reliability: the end-to-end harness starts its own database again, and
  tests that failed on busy machines are fixed at the cause.

## v0.21.1 — 2026-10-22

Pins: Cerea `0.21.1`, **Pystino `0.14.0`**, Authelia 4.39.22 (unchanged).
Update the deployment (`docker compose pull && docker compose up -d`). Machines
do not need the galopin update.

- **Pystino 0.14.0** (the gateway):
  - **Routing policies.** An alias can have up to 16 targets with a selection
    rule (first available, weighted, or cheapest, with input and output price
    weights), fallback to the next target when one fails (unreachable,
    timeout, 429, 5xx, or the provider refusing our own key or balance), at
    most three attempts, and session stickiness (agents stay on one target).
    Configured in the console's Routing tab.
  - **Everyone's own ceiling.** A global quota rule can cap each person
    separately, and a rule for one person can override it (higher or lower).
    The chat's usage page shows it as the person's own budget.
  - Background jobs stop cleanly at shutdown, and a leaked database
    connection in the tests is fixed.
- **Internal networks and the assistant's fetching.** Web fetch and "Attach
  from URL" now refuse 10.0.0.0/8 and 100.64.0.0/10 (the range mesh VPNs such
  as Tailscale and NetBird use), as they already refused the other private
  ranges, so a model or a page cannot point them at internal services.
  `CHAT_FETCH_ALLOW_INTERNAL_NETWORKS=true` allows them for a deployment that
  needs it. **MCP connectors** may reach both networks (an MCP server on your
  mesh VPN now works), and `MCP_ALLOW_INSECURE_URLS` covers the mesh range for
  plain-http local servers. Alibaba Cloud's metadata address stays blocked
  everywhere.
- **Converted files show in the chat**: a PDF made by the convert tool
  appears as a file card in the message, not only in the Artifacts pane.
- **Dictation fixes:** Android no longer writes the text twice; Safari now
  asks for the microphone instead of failing, and says when Siri or Dictation
  must be turned on in macOS.
- The Location setting is a dropdown like the other Application settings.

## v0.21.0 — 2026-10-22

Pins: Cerea `0.21.0`, Pystino `0.13.0` (unchanged), Authelia 4.39.22 (unchanged).
Machines do not need the galopin update.

**To update:** `cd ~/cerea/kit && git pull` (or `./get-kit.sh`), then **run
`./configure` once** — it generates the deployment's push keys
(`CHAT_VAPID_*`, kept from then on) — then
`docker compose pull && docker compose up -d`. Without the keys everything
works and the Notifications page says push is not set up.

- **Push notifications** (Settings → Notifications), opt-in per device, with a
  switch per event: an agent needs you, a long agent turn finished, a scheduled
  run finished or failed, a background task failed, and (off by default) a long
  chat reply finished. A notification carries a title, one line and a link —
  never message text or prompts — and is skipped while the app is in front.
  On iPhone and iPad it needs the app added to the Home Screen (iOS 16.4+).
- **Voice dictation in the composer**, using the browser's own speech
  recognition (Chrome, Edge and Safari; may send audio to the browser vendor's
  cloud; Firefox has none and shows no button). Administration → Voice sets
  whether it is offered: always, never, or only when the deployment has no
  server-side voice model (the default).
- **Opt-in location** (Settings → Application → Location): off, a place you
  type, or this device's location (rounded to about 1 km, never stored on the
  server). While on, one line with it goes to the model with each message, so
  weather and other local answers fit.
- **Agent screenshots stay visible**: a tool call that returned images is no
  longer folded into "Called N tools" when the turn ends.
- The usage page shows a quota that applies to each person separately (coming
  in Pystino 0.14.0) as the person's own budget, with its figures.
- A terminal test that failed on busy machines is fixed at the cause.

## v0.20.0 — 2026-10-21

Pins: Cerea `0.20.0`, Pystino `0.13.0` (unchanged), Authelia 4.39.22 (unchanged).
Update the deployment (`docker compose pull && docker compose up -d`).
**Machines need the galopin update** for profiles (re-run the install line from
the pairing dialog, then `systemctl --user restart galopin`); with an older
galopin the Profiles menu says so and stays disabled.

- **Delegate profiles per machine, edited in the agents panel.** Each machine
  row's menu (···) has **Profiles**: a list of named profiles, each tied to a
  model that machine offers, with one default. When an agent delegates work it
  can name a profile; without one it uses the default profile's model, and
  with no default the spawning session's model, as before. Profiles choose
  the model only and never change permissions.
- **Changed from v0.19.0:** profiles no longer carry a permission mode or
  notes, and the built-in `worker`, `reviewer` and `explorer` profiles are
  gone. A read-only delegate uses plan mode instead (committees now take a
  mode too). An existing `profiles.json` keeps the entries that name a model
  and is rewritten in the new format on the next save.
- An agent integration test that could miss a fast event on slow machines is
  fixed at the cause.

## v0.19.1 — 2026-10-21

Pins: Cerea `0.19.1`, Pystino `0.13.0` (unchanged), Authelia 4.39.22 (unchanged).
Update the deployment (`docker compose pull && docker compose up -d`). Machines
do not need the galopin update.

- **Fixes a regression from v0.18.2:** produced files showed as plain file
  cards instead of artifact cards, and artifacts (including earlier ones)
  read "This edit couldn't be linked to an artifact". A code comment made the
  production build drop the setup both rely on; a test now guards against it.

## v0.19.0 — 2026-10-21

Pins: Cerea `0.19.0`, Pystino `0.13.0` (unchanged), Authelia 4.39.22 (unchanged).
Update the deployment (`docker compose pull && docker compose up -d`).
**Machines need the galopin update** for the new agent features (re-run the
install line from the pairing dialog, then `systemctl --user restart galopin`);
an older galopin keeps working without them.

- **galopin: delegate profiles.** A session handing work to another can pick
  a profile: a named preset of model, permission mode and notes. Three ship
  built in (`worker`, `reviewer` and `explorer`, the last two read-only); add
  or replace them in `profiles.json` in galopin's state directory. A profile
  can only make a delegate stricter than the session that spawns it, never
  looser, and the machine's rules still apply. The approval card shows the
  profile.
- **galopin: recipes.** The agent is taught when to hand off work, when to ask
  for a second opinion, and a new committee tool: 2 to 3 delegates answer the
  same question and their answers come back together in one message (or what
  has arrived when the time limit passes). Under Ask, each member has its own
  approval card.
- **galopin: coordination tools over MCP** for agents other than opencode
  that galopin runs over ACP and that support HTTP MCP servers: listing,
  reading, spawning and messaging sessions, schedules, profiles and
  committees, through a per-session endpoint and token on the loopback
  interface only, with the same approvals as opencode. opencode keeps its
  existing route. Not yet tried with a real ACP agent.

## v0.18.2 — 2026-10-21

Pins: Cerea `0.18.2`, Pystino `0.13.0` (unchanged), Authelia 4.39.22 (unchanged).
Update the deployment (`docker compose pull && docker compose up -d`). Machines
do not need the galopin update.

- **Security: server error logs no longer contain credentials.** Until now a
  server error logged the request's whole session, including the signed-in
  user's access token, session id and email. Errors now log only the user id
  and name, the route and the error, and the logger masks token, cookie and
  authorization fields wherever they appear. Logs written by earlier versions
  may contain tokens: delete or rotate them if they are kept or shipped
  anywhere.
- **Reloading a conversation with produced files no longer fails with 500.**
- **PDF previews fit the pane** and re-fit when the side pane or the artifact
  panel is resized.

## v0.18.1 — 2026-10-21

Pins: Cerea `0.18.1`, Pystino `0.13.0` (unchanged), Authelia 4.39.22 (unchanged).
Update the deployment (`docker compose pull && docker compose up -d`). Machines
do not need the galopin update.

- **Better Word previews without the office profile.**
  - Bullets show as bullets: Word's Symbol and Wingdings bullet characters no
    longer render as missing-glyph boxes.
  - Calibri, Arial, Times New Roman, Cambria and similar fonts are drawn with
    the metric-compatible open fonts the PowerPoint preview already ships
    (Carlito, Liberation), so lines wrap as in Word. Only the fonts a document
    uses are loaded.
  - Pages shrink to fit the pane instead of being cut off with a sideways
    scrollbar.

## v0.18.0 — 2026-10-21

Pins: Cerea `0.18.0`, Pystino `0.13.0` (unchanged), Authelia 4.39.22 (unchanged).
Update the deployment (`docker compose pull && docker compose up -d`). Nothing
changes unless you opt in to the office profile below.

- **Office previews and document conversion (optional).**
  `./configure --office-preview && docker compose up -d` adds Gotenberg, which
  turns Word, Excel, PowerPoint and OpenDocument files into PDF previews in the
  chat, and gives models a `convert_document` tool (a conversation's file, or
  Markdown or HTML the model writes, to PDF).
  - **Isolation:** it runs on an internal-only network with no internet access
    and no published ports, read-only, with CPU, memory and time limits.
  - **Previews:** cached by file content and kept as long as a file uses them.
    Files the model generates are converted straight away.
  - **Off by default;** `--no-office-preview` removes it. The Gotenberg image
    is about 1.5 GB.
- **Without the office profile, PowerPoint decks now preview in the browser**
  (approximately: the preview says so), with the fonts loaded only when a deck
  is opened.
- Two tests that failed on slower machines are fixed at the cause.

## v0.17.0 — 2026-10-21

Pins: Cerea `0.17.0`, Pystino `0.13.0`, Authelia 4.39.22 (unchanged). Update the
deployment (`docker compose pull && docker compose up -d`), **but read the two
upgrade notes below first.**

**Upgrade notes**

- **The chat refuses to start on a mixed model setup.** It runs either in
  Pystino mode (each person's own token against the gateway, no shared key, no
  model endpoint other than the gateway) or in standalone mode (one shared key
  against one endpoint, the `generic` preset). If your `.env` sets
  `CHAT_OPENAI_API_KEY` on a gateway preset, or a `MODELS` entry has its own
  endpoint or key, run `./configure` before `docker compose up -d`: it says
  what is mixed and offers the fix. `./configure --check` reports it too, and
  the startup error names the setting to change. A standalone deployment with
  no key (a local endpoint) is still allowed.
- **MongoDB.** New installs get `mongo:8.0.34` when the host has AVX and its
  Linux kernel is outside 6.19–7.0.13 (where MongoDB 8 does not start), else
  `mongo:4.4.30`; `./configure` says which and why, and `./configure --check`
  reports an image the host cannot run. **Existing installs are not changed**:
  a `.env` without `MONGO_IMAGE` keeps running 4.4. `tools/mongo-upgrade`
  moves an existing install to MongoDB 8 on an AVX host (backup first, then
  4.4 → 5.0 → 6.0 → 7.0 → 8.0, resumable; `--plan` shows what it would do).
  **It is experimental:** it has not been run against real MongoDB 5–8 data
  yet. Take your own backup before using it.

**Changes**

- **Pystino 0.13.0:**
  - A **request log**: one line per request, never any prompt or reply text,
    for administrators (Usage & limits → Requests) and for each person (Your
    requests), with filters and CSV export.
  - An **audit log** of administrators' changes (models, prices, aliases,
    grants, providers, quota rules), with before and after values and never a
    secret.
  - **Image prices by size.**
  - A quota admission race under concurrency is fixed.
  - The console's shared components are translatable.
- **web_fetch keeps what it read across turns**, per conversation: a later
  turn that needs the same PDF or page reuses its text instead of downloading
  and extracting it again (and paying again for OCR). New, optional:
  `CHAT_WEBFETCH_CACHE_DAYS` (default 7, `0` turns it off) and
  `CHAT_WEBFETCH_FRESH_MINUTES` (default 10).
- **galopin:**
  - When you stop a session, the background tasks it cancelled are reported
    with your next message, and the /code panel marks them "cancelled".
  - opencode is pinned to 1.19.3.
  - opencode's temporary files leave galopin's config directory (they go to
    `$XDG_RUNTIME_DIR/galopin` or the user cache).
  - The agent card's "Always allow" on a file edit now reads "Always allow
    edits (this session)", which is what it does.
  - The docs say that skills installed on the machine (including Claude
    Code's) reach agent sessions.
- The release check keeps its full log, and its seed lines are printed.

## v0.16.2 — 2026-10-20

Pins: Cerea `0.16.2`, Pystino `0.12.0`, Authelia 4.39.22 (unchanged). Update the
deployment (`docker compose pull && docker compose up -d`).

- **The gateway console's navigation is a collapsible sidebar.** The bar
  carried twelve administration links on one row and the wordmark beside
  them; it now keeps only the title — "Pystino LLM gateway" — and the
  account, and the sections move to a sidebar that collapses to an icon rail
  and slides in as a drawer on a phone (ships with gateway 0.12.0).
- **The administration landing page groups its sections.** The ten cards sit
  under five categories — Usage & limits, Serving, Privacy, People,
  Deployment — and the sidebar carries the same grouping; both read one
  shared list, so they cannot drift apart (ships with gateway 0.12.0).

## v0.16.1 — 2026-10-20

Pins: Cerea `0.16.1`, Pystino `0.11.1`, Authelia 4.39.22 (unchanged). Update the
deployment (`docker compose pull && docker compose up -d`).

- **Pairing a machine bills your default group by default.** The
  pair-a-machine dialog's "Bill to my default group" checkbox is now ticked:
  a machine paired through the panel follows the group you pick in the
  Pystino console, instead of fixing one group at pairing time. Untick it to
  pin a group as before. Machines already enrolled are unchanged, and the
  `galopin enroll` command itself still requires an explicit
  `--default-group`.
- **The gateway console's landing page includes Routing.** The alias
  management surface is reachable from the administration overview like the
  other sections (ships with gateway 0.11.1).
- **The billing-group rule is documented** for the people it governs: what
  the model list shows, where the choice lives, and what the usage page
  reports.

## v0.16.0 — 2026-10-20

Pins: Cerea `0.16.0`, Pystino `0.11.0`, Authelia 4.39.22 (unchanged). Update the
deployment (`docker compose pull && docker compose up -d`).

- **The model list follows the billing group.** A person sees exactly the
  models their current billing group can use, and switching group in the
  chat's settings updates the list at once. Before, models from every group
  they belonged to were listed, and the other groups' models were refused on
  use.
- **The settings usage page shows only personal figures.** Your spend, your
  limits and your share of per-member group limits. Shared group and
  deployment limits are listed without figures.
- **galopin:**
  - `galopin auth login` signs a machine in again without re-enrolling. It
    keeps the machine id, so there's no new device to confirm.
  - `galopin auth status` shows who the machine is signed in as and when the
    token expires.
  - `galopin auth group NAME` changes the billing group, and
    `galopin auth group --default` makes a machine follow your console
    default group.
  - `galopin enroll --default-group` sets that mode when enrolling, and the
    pair-a-machine dialog offers it under Advanced.
  - A running `galopin run` picks up a new sign-in or a new group without a
    restart. A new model list still needs a restart.

## v0.15.13 — 2026-10-19

Pins: Cerea `0.15.13`, Pystino `0.10.0`, Authelia 4.39.22 (unchanged). Update the
deployment (`docker compose pull && docker compose up -d`).

- **Pystino 0.10.0 ships model aliases.**
  An alias is a name you choose that resolves to a model, so you can offer a
  model under terms different from the model's own — everyone may use `fast`,
  while only one group may call the model behind it. Access is granted on the
  alias and is independent of the target; billing follows the target, and
  reports carry a "via alias" count so you can see how much of a model's
  spend arrived under a name callers chose. An alias you cannot serve — its
  target deleted, deactivated, or behind a deactivated provider — answers
  `503 alias_unavailable` and disappears from the model list rather than
  quietly pointing at something else. Aliases live under a new **Routing** tab
  in the console; the model screens stay about served models, with an "Aliases
  pointing here" section so you can see which names a delete would affect. An
  alias arrives in the chat as an ordinary model card, and a conversation
  keeps the alias name, so retargeting changes what new turns run on.
- **The chat accepts model cards with empty fields.** The gateway sends
  `null` for a field it has no value for, such as the description of a model
  nobody described, and the chat refused the whole model list on it and
  failed to start. Every optional field of a card now accepts `null`. This is
  why v0.15.12 was tagged but never released: its release check caught the
  failure against Pystino 0.10.0.

## v0.15.11 — 2026-10-18

Pins: Cerea `0.15.11`, Pystino `0.9.6`, Authelia 4.39.22. Update the
deployment (`docker compose pull && docker compose up -d`).

- **galopin: `galopin models refresh` re-discovers the gateway's models
  without re-enrolling**, and `galopin run` does the same at start
  (`--no-refresh-models` skips it). A model added to the gateway used to
  appear only to a freshly enrolled machine, and re-enrolling re-asked every
  option and minted a new machine id. The refresh signs in with the stored
  credential and rewrites only the model list in the recorded opencode.json;
  re-running `galopin enroll` now reuses the issuer, gateway, group and other
  settings recorded in the existing credentials, so only the login is asked.
- **Removing a machine no longer leaves the confirmation stuck.** Revoking
  waited for a fresh device list with no timeout, so a hung re-read kept the
  dialog busy for ever, and an in-flight poll could put a revoked machine
  back on the list. The card now goes at once on success and the list
  re-reads in the background (a stale answer is discarded), list, confirm and
  revoke calls get a 20 s timeout, and the server cleans up a revoked
  machine's attachments and schedules after answering instead of before.

## v0.15.10 — 2026-10-18

Pins: Cerea `0.15.10`, Pystino `0.9.6`, Authelia 4.39.22. Update the
deployment (`docker compose pull && docker compose up -d`).

- **A price typed by hand can be in any currency the ECB publishes a rate
  for** (Pystino 0.9.6). At import and on a model's page, a price in USD
  (say) used to be refused when the gateway bills in EUR; it is now stored
  as typed and converted at the day's rate, the same as a catalogue price.
  Only a currency with no exchange rate is refused. A skipped import row no
  longer shows its reason twice.

## v0.15.9 — 2026-10-18

Pins: Cerea `0.15.9`, Pystino `0.9.5`, Authelia 4.39.22. Update the
deployment (`docker compose pull && docker compose up -d`).

- **Imported models get their context window and output limit from the
  provider's catalogue** (Pystino 0.9.5). A provider that lists
  `max_input_tokens` and `max_output_tokens` (Entrim, for one) now has them
  read, including for models it publishes no price for, so a model imported
  with a hand-typed price is no longer created with blank limits. Your own
  input cap on a model is never filled from a catalogue. Models imported
  earlier keep their blank limits: set them on the model's page, or delete
  and re-import.

## v0.15.8 — 2026-10-18

Pins: Cerea `0.15.8`, Pystino `0.9.4`, Authelia 4.39.22. Update the
deployment (`docker compose pull && docker compose up -d`).

- **A price typed at import can include cache rates** (Pystino 0.9.4). In
  **Models → Discover**, the manual price for a chat or embedding model now
  takes optional **cache read** and **cache write** rates per million tokens.
  Left empty, cached tokens are billed at the input rate, as before. This
  matters for providers that report cached tokens without publishing
  prices: Entrim, for example, reports `cached_tokens` on its chat models.
- `gateway seed` (a setup and development command) no longer creates the
  default provider without its upstream key.

## v0.15.7 — 2026-10-18

Pins: Cerea `0.15.7`, Pystino `0.9.3`, Authelia 4.39.22. Update the
deployment (`docker compose pull && docker compose up -d`).

- **Models with no published price can be imported with a price typed in
  the dialog** (Pystino 0.9.3). In the console, **Models → Discover** now
  offers price fields for each unpriced row it lists (input and output per
  million tokens, or per page for OCR). An "apply to all ticked" control
  helps with a provider that charges one rate for many models. The price is
  recorded in the model's price history as entered by hand. A price the
  provider publishes, or one from the community file, always wins over a
  typed one, and the result says so.
- **The console is ready for translation.** Every console text now comes
  from a message catalogue instead of being written into the screens.
  English is still the only language and looks exactly as before. Dates and
  numbers still follow your browser's locale.
- The release check now starts the chat against a model with no display
  name, so a startup failure like 0.15.5's blocks a release.

## v0.15.6 — 2026-10-17

Pins: Cerea `0.15.6`, Pystino `0.9.2`, Authelia 4.39.22. Update the
deployment (`docker compose pull && docker compose up -d`).

- **Fixes 0.15.5's boot loop: the chat restarted endlessly.** The gateway
  lists a model with no display name as `display_name: null`, and 0.15.5's
  catalogue refused the whole list over it, so the chat could not start on
  any deployment with an unnamed chat model. A missing, null or blank display
  name now just falls back to the model's id. If you pinned back to 0.15.4,
  remove the pin (or set `CEREA_VERSION=0.15.6`) and update.

## v0.15.5 — 2026-10-17

Pins: Cerea `0.15.5`, Pystino `0.9.2`, Authelia 4.39.22. Update the
deployment (`docker compose pull && docker compose up -d`).

- **Models can have a friendly name.** In the console, a model's page has a
  **Display name** field next to the name callers send (Pystino 0.9.2). The
  models list shows the display name first, with the id beneath it when they
  differ. The chat's model picker shows the display name and falls back to
  the id. The id itself doesn't change, so existing conversations, custom
  models and API clients are unaffected. A rename reaches the chat at the
  catalogue's next refresh.

## v0.15.4 — 2026-10-17

Pins: Cerea `0.15.4`, Pystino `0.9.1`, Authelia 4.39.22. Update the
deployment (`docker compose pull && docker compose up -d`).

- **The app recovers on its own instead of needing a reload.**
  - An open agent chat whose connection dropped (a server restart, a deploy,
    a network change, a laptop waking up) now reconnects by itself instead of
    staying dead until the page was reloaded.
  - Coming back to the tab or the installed app, or getting the network back,
    refreshes what is on screen at once.
  - A sign-in that lapsed while the page was open now leads to the sign-in
    page instead of a frozen machine list.
- **A reload button in the sidebar footer** (the circular arrow next to the
  theme switch and sign-out), the only way to refresh the installed app. When
  a new version is deployed, a small banner offers to reload.
- **Invited people stop showing as "Invited" once they sign in** (Pystino
  0.9.1). Claiming an invitation now consumes it, and the upgrade clears the
  badge from accounts that were already claimed.

## v0.15.3 — 2026-10-16

Pins: Cerea `0.15.3`, Pystino `0.9.0`, Authelia 4.39.22. Update the
deployment (`docker compose pull && docker compose up -d`).

- **Installed Android PWA no longer cuts the composer off after login.**
  Returning from the Authelia screen could leave the viewport height stuck
  at the taller in-tab value, pushing the chat input below the fold with no
  way to scroll it back short of restarting the app. The shell now tracks
  the window's measured height (re-read on every return to the page) and
  clears the system gesture bar, so the composer stays visible.

## v0.15.2 — 2026-10-16

Pins: Cerea `0.15.2`, Pystino `0.9.0`, Authelia 4.39.22. Update the
deployment (`docker compose pull && docker compose up -d`).

- **The model can read PDFs from the web.** A PDF (or a Word, Excel,
  PowerPoint, OpenDocument or e-book file) that `web_fetch` reaches is now
  read by the document reader, the same one an attached file uses, instead
  of arriving as binary. It is recognised by its type or its bytes, also
  when the server calls it `octet-stream`, and with either fetch backend.
  It is read once per turn, however many times the model pages through it.
  A fetch approved from a card is read with the approver's access. If the
  reader can't read it, the model is told why.
- **Long pages arrive in chunks.** `web_fetch` takes an `offset`, and each
  chunk ends with where to continue, so a long article or paper can be
  read to the end instead of stopping at the first 24,000 characters.
  Paging within a turn neither refetches the page nor counts toward the
  20-page limit.
- **Direct fetches keep the article, not the page around it.** With
  `FETCH_BACKEND=direct`, HTML goes through Readability before the model
  sees it, so navigation, headers and footers no longer use up the budget.

## v0.15.1 — 2026-10-16

Pins: Cerea `0.15.1`, Pystino `0.9.0`, Authelia 4.39.22. Update the
deployment (`docker compose pull && docker compose up -d`).

- **Web search on by default for new accounts.** New settings documents
  start with web search on, so new chats inherit it through the existing
  chain (per-chat state, then the project default, then the app setting,
  then off). Existing accounts keep whatever they set — an unset field
  still resolves as off — and the toggle stays in Settings → Application.
  The tool itself is still only offered when the gateway grants the caller
  a search backend, so deployments without search are unaffected.

## v0.15.0 — 2026-10-16

Pins: Cerea `0.15.0`, Pystino `0.9.0`, Authelia 4.39.22. Update the
deployment (`docker compose pull && docker compose up -d`), then
**machines need the galopin update** (install step only, then
`systemctl --user restart galopin`).

- **galopin answers permission requests instead of writing rules into
  opencode (ADR 0097).** Every tool call now asks, and galopin answers it
  — refused, allowed once, or a card — from the machine's ceiling, the
  session's mode and its exceptions. Nothing is written into a session any
  more, so sessions stop growing thousands of rules and a new subagent no
  longer inherits a stale deny. "Allow always" is kept by galopin, not by
  opencode. The machine ceiling is unchanged and still set only on the
  machine (`galopin enroll` / `galopin policy set`), which now warn when
  edits or the web are capped but `bash` is not (a command can do either).
  Until an OS sandbox exists the ceiling is advisory against `bash`; the
  docs say so.
- **The session selector reads Plan · Ask · Allow.** Deny is folded into
  Plan: the plan agent, and galopin refuses anything that would change
  something; reading still works. Ask and Allow run the build agent. The
  agent picker now lists only your own custom agents. Existing Deny
  sessions and schedules read as Plan.
- **Upgrade note: sessions from before this release** get one final
  "everything asks" rule the first time galopin sees them. A stale deny
  already stored in them can still refuse their new subagents (the "An
  earlier Deny is stuck" banner stays for those sessions only): start a new
  session.
- **Delegated sessions report back (ADR 0099).** A session started with
  `session_spawn` is a delegate: its spawner reads it and the two message
  each other without a card (the machine's own rules still win). When a
  turn the spawner started ends, galopin hands the delegate's final message
  back to the spawner, plus one notice if it fails or waits on your
  approval; reports wait while the spawner is busy and survive a restart.
  `report: false` turns it off. The delegation skill is rewritten around
  situations, with a briefing template.
- **A document reader closed to someone falls back to the local one.** When
  the reader chosen on the Knowledge screen (or `CHAT_OCR_MODEL`) is
  restricted to groups a person is not in, their PDFs are read by the local
  reader when there is one, and otherwise the file is stored without text
  with a plain reason instead of the gateway's refusal.
- **Knowledge bases accept documents and text only.** The type is read from
  the file's bytes: PDF, Word, Excel, PowerPoint, OpenDocument, e-books and
  text (UTF-8 or Windows-1252, as Excel exports CSV) are accepted; images,
  archives and other binaries are refused with a message saying what is
  accepted. A binary file already in a knowledge base fails its own
  reindex with that reason instead of being indexed as garbage.
- **`./configure --fetch` / `--no-fetch` adds or removes the headless
  browser on any preset.** Before, the `fetch` profile came only with the
  enterprise preset or by editing `COMPOSE_PROFILES` by hand. On an existing
  deployment, `./configure --fetch && docker compose up -d` adds the profile,
  sets `FETCH_BACKEND=playwright` and the renderer address; `--no-fetch`
  removes them (a renderer you pointed at elsewhere is left alone, and said
  so). Without the flag nothing changes. The summary shows whether the
  browser is on.

## v0.14.0 — 2026-10-15

Pins: Cerea `0.14.0`, Pystino `0.9.0`, Authelia 4.39.22. Update the
deployment (`docker compose pull && docker compose up -d`).

- **Group quotas can apply to the group's total or to each member.**
  Console → Quotas offers **"Applies to"** when a rule targets a group:
  the group's total (today's behaviour — every existing rule stays "total")
  or each member, in which case a member's cap counts only what *they* had
  billed to the group. A group may hold both kinds at once — e.g. a €500
  total and a €50 per member — and a request must pass every rule that
  matches it. The rules list prints the mode with the limit ("€50/month per
  member"), the health table reports one row per member with their name, and
  a 429 says whose budget ran out: the member's share or the group's total,
  never anyone else's usage.
- **The usage page labels per-member bars.** A per-member rule appears to a
  person as their own limit and their own consumption, marked "per member",
  beside the group's aggregate bar (`applies_to` on the usage document,
  additive).

## v0.13.3 — 2026-10-15

Pins: Cerea `0.13.3`, Pystino `0.8.2`, Authelia 4.39.22. Update the
deployment (`docker compose pull && docker compose up -d`).

- **Pystino 0.8.2: the usage page's notes collapse to one line.** The
  console's usage disclosures — the caveats above the figures on Your usage
  and the admin chargeback screen — start collapsed to a single warn-toned
  line naming the count and carrying the first note, opening onto the notes
  exactly as before. The notes stay in the page behind `hidden`, and the
  open-or-closed choice is remembered per page.

## v0.13.2 — 2026-10-15

Pins: Cerea `0.13.2`, Pystino `0.8.1`, Authelia 4.39.22. Update the
deployment (`docker compose pull && docker compose up -d`).

- **The Chats/Agents switch follows the person's capability.** The sidebar
  switch and every `/code` entry point are now decided per person, from the
  gateway's `/v1/me` `capabilities.code_agents` (ADR 0096): the client's
  feature-flags answer used to be the deployment-wide
  `CODE_AGENTS_ENABLED`, so a person the gateway denies still saw the
  switch, and every click 404'd. The decision now denies until the gateway
  says true — no token, a refusal, or a capabilities block that does not
  grant the flag all hide the switch and 404 the routes as before — and,
  when the gateway cannot be asked, rides the person's last valid answer
  for five minutes (the machine link's grace) before hiding, so one blip
  no longer hides /code from everyone for the length of the `/v1/me`
  cache. An older gateway (a `/v1/me` body carrying no `capabilities` key
  at all) still reads as allowed, so an upgrade locks nobody out. Without
  a gateway the env switch alone decides, unchanged.
- **No welcome screen.** The first-visit modal is gone — it marked `#app`
  inert until dismissed and every test had to seed around it — with its
  `welcomeModalSeen` settings plumbing end to end. Stored settings
  documents may keep a stray `welcomeModalSeenAt`: it is ignored, no
  migration.

## v0.13.1 — 2026-10-14

Pins: Cerea `0.13.1`, Pystino `0.8.1`, Authelia 4.39.22. Update the
deployment (`docker compose pull && docker compose up -d`).

- **Capabilities are per group.** A person holds coding agents or API keys
  as an administrator, or through an active membership in a group carrying
  the flag — the old everyone/groups setting is gone as a rule.
  **Console → Settings** sets what *new* groups start with (`ACCESS_*`,
  now `on`/`off`; the old spellings still parse for one release) and offers
  **Turn on/off for all groups** with a preview of how many people gain or
  lose it; **Console → Groups** carries the two toggles. Keys are refused,
  not deleted; machines close and reconnect when access returns. The
  upgrade keeps everyone's access: migration 0060 turns the flag on for
  every existing group where "everyone" was in force, and leaves flags
  alone where "groups" was. The kit passes the two `ACCESS_*` variables to
  the migrate service for exactly that fold.
- **Failure banners in /code.** After a reload every failed turn shows its
  banner again (older ones collapsed to one line); previously only the last
  survived. The "check the provider's credit" hint still appears only on a
  live failure, not after a reload.
- **Docs.** Copyable commands use `$GATEWAY_BASE_URL`, `$CEREA_BASE_URL`
  and `$OIDC_ISSUER` instead of example hosts (already on `main` as
  `b53a0df7`; Pystino's docs as `1fa9d64`).
- **Fixed:** the Groups page's capability checkboxes always showed off
  after a refetch, even when a flag was set — the group list answered both
  flags as `false` regardless of the stored value.
- **Fixed:** on a fresh install the default group now gets the deployment's
  capability defaults when it is created (Pystino `0.8.1`), so new people
  are no longer chat-only.
- **CI:** the boot specs no longer start an in-memory Mongo (it crashed on
  runners without AVX); they use the test Mongo.
- v0.13.0 was tagged and its image published, but never released: its kit
  pinned Pystino 0.8.0, whose default group made new people chat-only.

## v0.12.0 — 2026-10-14

Pins: Cerea `0.12.0`, Pystino `0.7.1`, Authelia 4.39.22. Update the
deployment (`docker compose pull && docker compose up -d`).

(Pystino `0.7.0` was tagged but never released — its stack caught a
startup refusal the capability check tripped on the compose default; that
check is semantic now, and `0.7.1` is the release.)

- **Chat-only people.** The gateway can now restrict who may use coding
  agents and who may hold API keys: **Console → Identity** sets each
  capability to everyone or to flagged groups (with a preview of who would
  lose it), and **Console → Groups** carries the two toggles. A person with
  neither is badged **Chat only** on Users; their chat keeps working while
  `/code` reads as hidden. Keys are refused, not deleted — regaining the
  capability restores them — and a machine whose owner loses the capability
  closes and reconnects by itself when access returns, never revoked.
- **New variables, both defaulting to open.** `ACCESS_CODE_AGENTS` and
  `ACCESS_API_KEYS` (`everyone`, or `groups` for flagged groups only); the
  console's decision wins once it saves. The kit passes the machine client
  through to the gateway now, so a renamed client (a GitLab app uid) matches
  instead of silently passing chat-only machines.

## v0.11.2 — 2026-10-13

Pins: Cerea `0.11.2`, Pystino `0.6.0`, Authelia 4.39.22. Update the
deployment (`docker compose pull && docker compose up -d`).

- **A fork always carries the conversation.** The fork dialog's "Carry the
  conversation up to here" toggle is gone: "Fork from here" now always
  seeds the new session with the conversation up to the chosen message —
  a fork without it would just be a brand-new session, which is not what
  the action promises. The route's `carry` flag stays optional for other
  callers.

## v0.11.1 — 2026-10-13

Pins: Cerea `0.11.1`, Pystino `0.6.0`, Authelia 4.39.22. Update the
deployment (`docker compose pull && docker compose up -d`), then
**machines need the galopin update** (install step only, then
`systemctl --user restart galopin`).

- **IdP groups reach local groups only through a mapping.** A group name
  from a token resolves through the console's group mappings and nothing
  else — an unmapped name resolves to nothing, even when a local group
  carries the same name (IdP group namespaces are user-writable; a
  same-name claim is not a vouch). **"Import" is now "Map"**: the Groups
  page's Map dialog asks what the name means here — a new group with the
  same name, a new group under another name, or an existing group — and
  the mapping is what the token resolves through. Migration 0058 keeps
  existing memberships by adding self-mappings (name → the same group),
  except where a mapping already exists (a key, or a target: those came
  through the mapping) or group mode requires a hand-made group; review
  them in **Console → Groups**. A mapping trusts the IdP name, so remove
  it if the IdP group is deleted — if the real IdP group is deleted and
  someone else re-creates that name there, the mapping trusts the new
  one.
- **Agents can find their own subagents again.** `session_list` skipped
  every session with a parent id, including the caller's own task
  subagents — a session with five finished children told the person it
  had launched none. A caller now sees the subagents at or below itself
  in its own tree, with the subagent type, the last-activity time and the
  `task_id` resume handle; `session_send` to an own-tree id stays
  refused.
- **Older failure banners collapse.** When several turns failed, every
  failed-turn banner started expanded and stacked into a wall; only the
  most recent one starts open now, older ones fold to one line with a
  chevron.
- **Drag and drop files onto the agent composer.** The /code panel's
  composer takes dropped files through the same allowlist and upload flow
  as the chat composer's picker.

## v0.11.0 — 2026-10-13

Pins: Cerea `0.11.0`, Pystino `0.5.0`, Authelia 4.39.22. Update the
deployment (`docker compose pull && docker compose up -d`), then
**machines need the galopin update** (install step only, then
`systemctl --user restart galopin`).

- **"Who may join" is one setting, for any identity provider.** The
  gateway's four join modes (`open`, `approval`, `invite`, `group`) replace
  the provisioning checkbox and refusal rule; the console's Identity page
  asks as a radio group and previews a group gate ("N people will lose
  access") before saving. `./configure` asks the question for an external
  IdP — `approval` is a new install's default, an existing `.env` keeps its
  behaviour — and `group` mode also asks for the local group names and the
  fallback, refusing to write a gate that would refuse to start. New env
  keys `OIDC_JOIN_MODE`, `OIDC_REQUIRED_GROUPS`, `OIDC_GROUP_FALLBACK`
  (documented in the kit README's identity section).
- **Invitations for every provider.** The console invites a person by
  email for any IdP that creates no logins — a pending account claimed at
  first sign-in by verified email, invitations expiring after 14 days with
  re-issue, optional delivery through the configured SMTP (a failed send
  leaves the invitation standing). A person the directory pushes is claimed
  the same way instead of duplicated.
- **The approval queue on the Users page.** Filter chips with counts
  (Awaiting approval, Invited, Active, Disabled); an invited row is badged —
  with an expiry marker and re-issue — and an awaiting row carries Approve
  (Reject is Delete).
- **One group-mapping surface.** The Groups page's panel lists every seen
  IdP name with one decision — import, map to an existing group, or ignore —
  with the current mappings and their Unmap; Settings points there.
- **A machine survives losing its group.** The gateway refuses `/v1` with
  `403 outside_access_groups` (never the 401 that would make the chat
  revoke the device), Cerea closes the link with a new `4404` close code
  and the machine retries; regaining the group reconnects it. galopin and
  the protocol document the code.
- **`pystino idp check` fails loudly when the issuer cannot run the device
  flow** (no `device_authorization_endpoint`, or a grant list omitting it —
  Infomaniak, 2026-10-10), names the effective join mode, and warns in
  invite mode when the provider's tokens carry no `email_verified`.
  `./configure` makes the same check a blocking warning with an explicit
  continue-without-agent-machines choice.
- **The group gate holds on every sign-in and every API call.** The
  gateway admits only members of the required groups — strangers refused,
  people who lost their last required group refused with `403
  outside_access_groups` (never a 401), administrators exempt everywhere —
  and the console's Identity page previews who loses access before saving.
- **The README and the docs home read as one shelf.** The README places
  Cerea beside Pystino before calling it the gateway, and the docs home
  places Pystino beside Cerea; each links the other's context.
- **The agent transcript no longer runs Python fences.** Fenced code in
  the agent view renders as text — nothing executes there.

## v0.10.17 — 2026-10-12

Pins: Cerea `0.10.17`, Pystino `0.4.2`, Authelia 4.39.22. No galopin update —
the changes are Cerea-only.

- **The top tab selector is more compact on phones.** Workspace, Settings,
  Admin and the project page's bar all run smaller text, tighter padding
  and smaller gap below `sm`. The Workspace page's tabs now read two rows
  on a 390px phone (133px down to 66px); the tab once called Customize
  models reads **Custom models**, with memory moved ahead of MCP Servers.
  The `?tab=custom` address is unchanged. Cerea only.
- **Attached pictures sit as thumbnails above the agent composer's input.**
  An image rendered at full preview size inside the input's row squeezed
  the textarea to a sliver; pending attachments now render on their own
  line at the top left — small tiles for images, the existing cards for
  everything else — so the text keeps its width. Cerea only.
- **The agents panel leads with Schedules and drops the machine gutter.**
  Schedules moved from under the devices to the top of the list. Machine
  rows read bolder and a touch larger with no gutter under them:
  workspaces start at the left edge, machines are separated by vertical
  space, and the workspace rail opens a chevron slot wider so a session's
  marker starts clearly right of its workspace's folder icon. Cerea only.

## v0.10.16 — 2026-10-12

Pins: Cerea `0.10.16`, Pystino `0.4.2`, Authelia 4.39.22. Update the
deployment (`docker compose pull && docker compose up -d`), then **machines
need the galopin update** (install step only, then
`systemctl --user restart galopin`).

- **A GitLab machine no longer has to re-enroll after its first token
  refresh.** Two bugs met. galopin's renewal at 70% of the token's life
  pushed the *same* token, found the renewal still due and pushed it again
  with no wait, thousands of frames until the token's last minute; and when
  it finally refreshed, GitLab revoked the old token at once, the chat's
  minute check still held it, the gateway refused it, and the chat revoked
  the device. galopin now rotates the token when renewal is due and pushes
  it once (at most once a minute), and the chat tells a refused token from a
  refused account: a token that no longer validates closes the link with
  4401 so the machine renews and reconnects, and only a still-valid token the
  gateway refuses revokes the device.
- **A revoked machine can be removed from the list.** A machine the gateway
  refused stayed in the panel as **access revoked** with no way to remove
  it; it now has a bin icon, which takes it off the list.

## v0.10.15 — 2026-10-12

Pins: Cerea `0.10.15`, Pystino `0.4.2`, Authelia 4.39.22. Only the chat
changes: `docker compose pull && docker compose up -d`; machines need no
galopin update.

- **Administration → Storage: how long produced files are kept.** Files the
  assistant's code writes (documents, spreadsheets, charts) were kept a fixed
  30 days. The new **Storage** tab sets the period, or **Never expire**, and
  says how many files a shorter period would delete before it is saved.
  `CHAT_FILE_RETENTION_DAYS` sets the default from the environment (empty: 30).
- **Expired produced files now free their bytes.** The fixed 30 days was
  enforced twice, by a database TTL on the files' records and by an hourly
  sweep that finds the files through those records; the TTL usually won, so
  the bytes were left in GridFS for good. The sweep alone expires files now,
  bytes and records together, and also frees the bytes already orphaned (on
  the first start, after an hour's grace for uploads in flight).

## v0.10.14 — 2026-10-12

Pins: Cerea `0.10.14`, Pystino `0.4.2`, Authelia 4.39.22. Only the chat
changes: `docker compose pull && docker compose up -d`; machines need no
galopin update.

- **A GitLab-enrolled machine connects.** After a successful enroll, the
  machine's link to the chat was refused with HTTP 401 on every attempt: the
  chat checked the machine's access token as a JWT, and GitLab's are opaque.
  The chat now checks an opaque token at GitLab's `/oauth/token/info` with
  the token itself, at an issuer whose introspection endpoint is
  Doorkeeper's: the token must belong to the machine client
  (`OIDC_MACHINE_CLIENT_ID`) and expire, and its subject is userinfo's. Only
  the chat changes: `docker compose pull && docker compose up -d`; no
  galopin update.

## v0.10.13 — 2026-10-12

Pins: Cerea `0.10.13`, Pystino `0.4.2`, Authelia 4.39.22. **Machines need the
galopin update** (install step only, then `systemctl --user restart galopin`)
and the deployment needs the new gateway (`docker compose pull && docker
compose up -d`) for these fixes.

- **Agent machines enroll with GitLab.** GitLab's discovery lists the device
  grant but not its device endpoint, so a headless `galopin enroll` stopped at
  *no device endpoint advertised*. galopin now uses GitLab's
  `<issuer>/oauth/authorize_device` when the device grant is listed and the
  authorization endpoint is Doorkeeper's, says so, and takes
  `--device-endpoint URL` for any other provider that leaves it out.
- **The gateway accepts galopin's GitLab tokens** (Pystino 0.4.2). They are
  opaque and issued to a public application, so introspection could never
  vouch for them; the gateway now asks GitLab's `/oauth/token/info` with the
  token itself, for accepted clients that are neither the console nor the
  chat. Set `OIDC_MACHINE_CLIENT_ID` to the GitLab application's id; the
  default `opencode-enrollment` cannot exist on GitLab.

## v0.10.12 — 2026-10-12

Pins: Cerea `0.10.12`, Pystino `0.4.1`, Authelia 4.39.22. **Machines need the
galopin update** for the sync-sweep fix: update the deployment first (the
install line downloads galopin from it), then re-run the install line from
the pairing dialog, then `systemctl --user restart galopin`.

- **A sync sweeping a Deny session's seeded asks rejects each once.** The
  sweep consulted the same pre-filter a live ask takes, which consumes an
  ask and sends its rejection from its own goroutine — and then rejected
  the same ask again, synchronously: two replies, two audit rows, per ask
  of a Deny root whose view a sync rebuilt. The flake that had been
  failing the suite's Deny-sweep test at roughly one run in fifty, and
  three CI runs today. The sweep now only withdraws the card; the
  rejection goes out once, through the filter. Needs the galopin update.
- **The phone terminal's key bar is three full rows.** It broke nine keys,
  then eight, then a lone Type pill on an empty row. It now fills three
  rows of nine: modifiers and motion first (Esc, Tab, Ctrl, Alt, the
  arrows, `|`); a shell punctuation row — `$ > " ' * &`, six keys the bar
  never had; and the actions row, where `^U` (kill line) joins `^C` and
  `^D` beside Paste and the font steps, with the typing-mode toggle
  anchoring the row's right side under the thumb. Cerea only.

## v0.10.11 — 2026-10-11

Pins: Cerea `0.10.11`, Pystino `0.4.1`, Authelia 4.39.22. **Machines need the
galopin update** for the model-capability fix, in this order: update the
deployment first (the install line downloads galopin from it), then re-run
the install line from the pairing dialog, then
`systemctl --user restart galopin`.

- **The machine now reports which models take images.** galopin read the
  image claim out of opencode's `/config/providers` answer at the wrong
  shape — the resolved entry nests it under `capabilities` (the boolean
  `attachment` beside the input modality `input.image`), and the reader
  looked at the top level — so no model ever arrived at Cerea claiming
  images, and v0.10.10's composer affordance failed closed everywhere:
  no session ever saw "Add image(s)". The reader now takes any affirmative
  claim from the resolved shape (and keeps the older top-level shape for a
  backend that still serves it), pinned against the real opencode by a new
  integration test. Needs the galopin update; the Cerea side needs nothing.

## v0.10.10 — 2026-10-11

Pins: Cerea `0.10.10`, Pystino `0.4.1`, Authelia 4.39.22. No galopin update —
the change is Cerea-only.

- **Pictures can be attached to agent sessions.** The whole path existed and
  was never offered: the upload route, the wire's `session.prompt`
  attachments, galopin and opencode all take images — but the composer's
  "Add image(s)" item is gated on the session's model claiming them, and
  nothing agent-side passed that, so the + menu showed only text files and
  documents. The provider list now carries the machine's per-model
  `images` flag and the composer reads the session's own model (or the
  backend's default): the picker item and a paste that keeps screenshots
  as chips appear when the backend takes images and the model claims them,
  and stay hidden otherwise. The transcript already renders the
  attachments a user message carries, images included. Cerea only.

## v0.10.9 — 2026-10-11

Pins: Cerea `0.10.9`, Pystino `0.4.1`, Authelia 4.39.22. No galopin update —
the changes are Cerea-only.

- **The /code terminal copies and pastes.** xterm's defaults swallowed the
  browser's clipboard machinery: Ctrl+C always reached the shell as SIGINT
  even over a selection, and Ctrl+V reached it as `^V`, so the only working
  paths were the undiscoverable right-click menu and, by accident, macOS's
  Cmd chords. Now copy wins over SIGINT while a selection exists, Ctrl+V
  pastes (bracketed-paste aware), and Ctrl+Shift+C writes the clipboard
  itself instead of opening DevTools. The phone key bar gains a Paste
  button. Copying out of the terminal on a phone is unchanged — canvas
  rendering has no touch selection. Cerea only.
- **The project page is two tabs.** Conversations — the count strip, New
  chat and the chat list — open by default on `/projects/<id>`; Settings
  (`?tab=settings`) carries everything that configures the project: the five
  context levels, the fields, knowledge bases, the defaults for new chats,
  sharing and delete. Addressed like the workspace panel, and a tab switch
  never remounts the page, so the loaded project and unsaved edits survive
  it. `/projects/new` has no tab bar. Cerea only.

## v0.10.8 — 2026-10-11

Pins: Cerea `0.10.8`, Pystino `0.4.1`, Authelia 4.39.22. No galopin update —
the change is Cerea-only.

- **The web app manifest is built from the deployment's base path, and
  carries what an install sheet scores.** The static manifest hardcoded
  `/chat` into its start URL and every icon source — correct only for a
  deployment built with that base — and had no `id`, `scope`,
  `theme_color`, `description`, `shortcuts` or `categories`. It now comes
  from a route (`/manifest.webmanifest`): every URL derives from the
  compile-time base, the `id` resolves to the address browsers already
  derived from the old start URL (already-installed apps keep their
  identity), the theme colours match the page, and the shortcuts list
  Chats, Projects and Agents — Agents only when the deployment serves the
  code panel. The route answers with no session, as the static file did.
  Cerea only.

## v0.10.7 — 2026-10-11

Pins: Cerea `0.10.7`, Pystino `0.4.1`, Authelia 4.39.22. No galopin update —
the change is Cerea-only.

- **Thinking is collapsed by default.** A streaming turn auto-expanded its
  thinking section and folded it again when the answer began, so the
  reasoning scrolled by whether the reader wanted it or not. The section
  starts closed now and only a click opens it — streaming included; the
  shimmering "Thinking" header stays the live indicator, and a section
  expanded by hand during streaming keeps the tail-following view with its
  fade. Cerea only.

## v0.10.6 — 2026-10-11

Pins: Cerea `0.10.6`, Pystino `0.4.1`, Authelia 4.39.22. **Machines need the
galopin update** for this fix: the install step only (no re-enroll), then
`systemctl --user restart galopin`.

- **A task subagent reports to its parent in its final message; galopin now
  cards every other send it makes.** A background subagent that
  tried to `session_send` its parent was refused (correctly — same tree),
  then picked the only other session its `session_list` showed and
  auto-sent that session a file's contents, because its root was on Allow.
  Now: `session_list` marks the parent's row "report to it in your final
  message; it is delivered automatically, do not session_send it"; the
  `session_send` tool and the delegation skill say the same; and a send from
  a task subagent (a session with a parent in the tree — a `session_spawn`
  child is a root and is unaffected) is never auto-approved: it always shows
  the card, marked `fromSubagent` with the parent's title, whatever the
  rules, the Allow word or a schedule's coordination grant say. The card
  shows the sender as "a task subagent of \<parent\>". Audited as before.

## v0.10.5 — 2026-10-11

Pins: Cerea `0.10.5`, Pystino `0.4.1`, Authelia 4.39.22. **Machines need the
galopin update** for these fixes: re-run the install line from the pairing
dialog (not the pairing line itself), then `systemctl --user restart
galopin`.

- **A session that was once on Deny no longer poisons its subagents.**
  In Deny mode the session's rules now say ask and galopin itself refuses
  every call with a message naming the word and the way out — no card is
  ever shown — so a parent that was on Deny and back on Ask or Allow spawns
  subagents whose first turn runs instead of being refused. A Deny chosen
  mid-turn takes effect at once, from the next ask. Needs the galopin
  update.
- **Sessions stuck with an earlier Deny or machine policy say so.** A
  session whose stored rules still carry an old Deny block (or a deny the
  ceiling no longer imposes) shows a one-line banner: subagents started
  from it have their first turn refused — start a new session. If a task
  subagent reports its tools refused on its first turn, the model now
  resumes it once with the same `task_id`. Needs the galopin update.
- **opencode models pinned outside the gateway are reported.** A global
  agent file or config key pinning a non-Pystino model bypasses the
  gateway — and breaks background subagent results once its provider is
  unreachable. galopin scans those sources at every start and warns (log,
  audit, status file and device card) without editing them. With
  `--allow-free-models` the generated config now allows the `pystino` and
  `opencode` providers. Needs the galopin update.

## v0.10.4 — 2026-10-11

Pins: Cerea `0.10.4`, Pystino `0.4.1`, Authelia 4.39.22. **Machines need the
galopin update** for this fix: re-run the install line from the pairing
dialog, then `systemctl --user restart galopin`.

- **A deleted subagent no longer lingers in its session's permissions or
  subagent count.** Deleting a subagent session in opencode left it in
  galopin's memory: every later permission change on the parent session
  failed with "a subagent under it could not be given them" — one 404 per
  deleted child — and the panel kept showing the deleted subagents under
  the session. galopin now forgets a child opencode answers 404 for when it
  re-applies a session's rules, and drops the child edges its memory holds
  for children opencode's own listing no longer has, so the count drops
  with the deletions. Needs the galopin update.
- **Schedules can stop after N occurrences instead of running for ever.**
  An optional "Stop after N runs" on a schedule switches it off once that
  many scheduled fires have happened — a run that sent or failed counts;
  skipped and missed runs, and a manual Run now, do not. The list row shows
  how far it has got, agents can set the cap through schedule.create and
  schedule.update, and clearing it runs the schedule for ever again.
  Cerea only.

## v0.10.3 — 2026-10-10

Pins: Cerea `0.10.3`, Pystino `0.4.1`, Authelia 4.39.22. No galopin update —
the change is Cerea-only.

- **Word documents in the preview keep their formatting** (fonts, styles,
  lists, tables, headers and footers). A .docx preview rendered with no
  fonts, sizes, paragraph styles, list numbering, table borders or page
  geometry: DOMPurify dropped the `<style>` block docx-preview leads its
  output with (a fragment that begins with `<style>` parses into `<head>`,
  which a body-fragment sanitizer discards). The shared render now sanitizes
  with `FORCE_BODY`, renders headers, footers and footnotes, and the side
  pane's docx preview gained the fit-to-width script the artifact panel
  already had.

## v0.10.2 — 2026-10-10

Pins: Cerea `0.10.2`, Pystino `0.4.1`, Authelia 4.39.22. **Machines need the
galopin update** for steering and for subagents keeping their tools: re-run
the install line from the pairing dialog, then
`systemctl --user restart galopin`.

- **Sending while a turn runs (steer) works again: galopin never advertised
  it.** `buildHello` omitted `steer` and `agentTools` from the capabilities
  it sends, so Cerea read both as false and the composer never offered Send
  beside Stop on a running turn. It sends every capability the backend
  reports now, checked by a test that walks the capability struct. Needs the
  galopin update.
- **Subagents keep their tools when the session was once on Deny.** opencode
  starts a task subagent with only its parent's deny rules, and session rules
  only ever grow, so a session switched to Deny even once (for a second) gave
  every later subagent a first step with **no tools at all**: the model could
  only answer in text, and a background subagent ended there. galopin now
  opens every rule block with a deny that can never apply, which keeps the
  children's tools visible without changing any decision; sessions affected
  before this release recover on their next message. Upstream:
  anomalyco/opencode#45078. Needs the galopin update.
- **A subagent's model line names the model it actually runs on**, instead of
  the machine's default model ("Claude Sonnet 4 · Default"): galopin reports
  it from the subagent's own messages. Needs the galopin update.
- A server test that hung in CI (the account-erasure test for chat
  attachments listened for its second upload only after awaiting the first)
  is fixed.
- **Pystino 0.4.1:** the Identity page's "Create an account on first
  sign-in" hint describes the state the box is in — On said what Off does,
  and pointed to a rule the ticked box hides. Cerea only.
- The user and developer guides are aligned with what shipped: the shield
  button, the named build caches as safe directories, session paging, the
  in-memory session cache, the mountain, the plan card, fork and the retry
  notice, the delegation skill's long-waits rule, and a Skills link in the
  index; the developer docs now match the code at the capability list, the
  policy examples, the spawn inheritance and the default ceiling, and the
  known-failures list is current.
- **The agent's task plan lives in the Tasks pane only.** The plan card that
  closed each agent turn is gone from the transcript — the pane showed the
  same list — and the `todowrite` row stays in the "Called N tools" group as
  the record that the plan changed. A chat's own plan card is untouched.
  Cerea only.
- **The side pane opens at about a third of the window.** It used to take
  60% of the area right of the sidebar; on a 1440 screen it now opens around
  480px instead of 660px. A dragged width still wins, the phone drawer is
  unchanged. Cerea only.
- **The inline progress mark is a little larger on desktop.** The mark that
  rides at the bottom of a working turn is 16px on a desktop and the
  previous 12px on a phone; the waiting mark at the start of a turn keeps
  its size. Cerea only.
- **Word documents fit the side pane's width.** A .docx opened in the
  artifact pane kept its print width (A4 ≈ 794px) and was cut off on the
  right; the pages now scale down to the pane's width like a PDF viewer
  does, recompute when the pane is dragged, never enlarge past their real
  size, and centre in a wide pane. The page layout is kept (no reflow), and
  the sanitising and the sandbox are unchanged. Cerea only.

## v0.10.1 — 2026-10-10

Pins: Cerea `0.10.1`, Pystino `0.4.0`, Authelia 4.39.22. **Machines need the
galopin update** for the retry notice (re-run the install line from the
pairing dialog, then `systemctl --user restart galopin`); everything else
is Cerea only.

- **Going back to a session shows it at once.** The last 8 sessions you had
  open are kept in memory (never on disk); reopening one shows it straight
  away instead of the loading skeleton, and the fresh replay replaces it in
  the background without moving what you were reading. Until then the
  copy is display only (paging, retry and fork wait for the refresh).
  Cerea only.
- **A background subagent no longer makes the parent look busy.** When a
  session ended its turn with a background subagent still working, the
  child's next permission card opened a new answer with no end, so the
  view showed dots and Stop as if the parent were running again. The card
  now joins the last answer. Cerea only.
- **The mountain is the progress mark.** The three dots are gone: while a
  turn works, the animated mountain shows on its own (no empty bubble) and
  then inline where the dots were; answers use the whole row on desktop as
  they already did on a phone; your message's Edit/Copy row sits right,
  under it. Cerea only.
- **The desktop sidebar is wider** (340px, from 300), so a session's title
  is no longer cut short beside its state and menu. Cerea only.
- **A session waiting on a refusing model provider says so.** When the
  provider rate-limits or is overloaded, opencode keeps retrying with
  backoff; the agent view now shows "Retrying — Rate limit exceeded
  (attempt 3, next try in 20 s)" with a live countdown, beside Stop,
  instead of a silent running turn that read as a hang. Needs the galopin
  update; Cerea alone keeps the old look.
- **The agent's task plan stays out of the thinking.** At most one plan card
  per message, after its thinking and tool steps and before the answer; it
  no longer splits the "Thought / Called N tools" group, and it no longer
  reappears on the newest message when nothing changed (on every page open,
  or when opencode re-sent an unchanged list). Cerea only.
- **Documented: a long session's permission list grows.** opencode 1.18.34
  only appends session rules, so each change of a session's word,
  exceptions, grant or the machine ceiling adds one composed block (the
  newest always wins). Measured cost is record size, not speed (about
  100 KB at 1,300 rules); see the agent protocol, section 6. No behaviour
  change.

## v0.10.0 — 2026-10-10

Pins: Cerea `0.10.0`, Pystino `0.4.0`, Authelia 4.39.22. **Machines need the
galopin update** for paged transcripts, provider errors on the failed turn,
the safe directories and the background-wait guidance: re-run the install
line from the pairing dialog, then `systemctl --user restart galopin`. With
only the new Cerea (or only the new galopin) a session still opens the old
way, behind the loading skeleton.

- **A long agent session opens in about a second.** The opening snapshot
  carries only the newest 40 messages; scrolling near the top fetches the
  previous pages (`session.history`, capability `historyPaging`) with the
  visible message held where it was — a loading row while a page is in
  flight, a quiet marker at the start of the session. While a session loads
  it shows a "Loading conversation…" skeleton and lands on its newest
  message instead of rendering itself from the top. Needs the galopin
  update for the paging; older machines keep sending the whole log behind
  the skeleton.
- **A few safe directories outside the workspace never ask.** `/tmp`, the
  temp directory and the toolchain caches a build or test run needs
  (`~/.cache/go-build`, `~/.cache/pip`, `~/.cache/uv`, `~/.cache/pnpm`,
  `~/.cache/node-gyp`, `~/go/pkg/mod`, `~/.npm`, `~/.local/share/pnpm`) no
  longer raise the external_directory card — in any session, under any
  Deny / Ask / Allow setting, subagents included. Never the whole
  `~/.cache`, which also holds programs other tools run. The machine's
  policy holds the list (`enroll --safe-dir PATH` replaces the default,
  `--no-safe-dirs` empties it; `galopin policy set --no-safe-dir PATH` may
  only remove), the ceiling still caps it, and the Permissions dialog names
  it in the _Work outside the project folder_ row. A machine enrolled
  before gets the default list with the update. A safe directory is one the
  agent may write into, so the list stays short. Needs the galopin update.
- **A session can coordinate without a card each time.** The Permissions
  dialog's new Coordination section lets a session's agent find, read and
  message other sessions in the workspace, and start new ones, from its next
  turn; sessions it spawns inherit the grant. Another workspace, a send past
  three hops and anything the machine caps still ask. Works with the
  current galopin.
- **Permissions belong to the session, visibly.** The sidebar's Permissions
  item read as machine-wide but was the selected session's; it is gone. A
  session's ⋯ menu now has **Permissions…** (not on subagents), and the
  composer has a shield button beside the Deny · Ask · Allow selector that
  carries the exceptions count. Both open the dialog for that session,
  titled _Permissions — ‹session title›_.
- **A failed agent turn says why, on the turn itself.** When a provider
  refuses a turn (Cortecs answering `Insufficient Balance.` with HTTP 401,
  for example), the provider's own text now appears on the failed turn,
  with a hint to check the credit or key for the auth/payment statuses.
  Needs the galopin update; without it the generic error stays.
- **Agents stop blocking their turn on long waits.** opencode's bash has no
  background mode, so an agent waiting on CI, a full test suite or a release
  wrote foreground sleep-and-poll loops that held the whole turn. galopin's
  delegation skill now says to hand any such wait to a background task
  (`task` with `background: true`), end the turn, and pick up when the
  result arrives. Ships with the galopin update.
- "Fork from here" is back on finished agent messages.

## v0.9.4 — 2026-10-09

Pins: Cerea `0.9.4`, Pystino `0.4.0`, Authelia 4.39.22. **Machines need the
galopin update** (spawned sessions inherit exceptions).

- **Spawned sessions inherit the spawner's "always" answers.** A spawned
  session used to start without the spawner's permission exceptions and
  re-asked for things the person had already allowed (external directories
  above all). The spawner's exceptions are copied to the child as they are,
  still capped by the machine's ceiling; later changes do not propagate.
- `docker compose pull` no longer fails on a kit with restic backups: the
  `backup` service now carries `pull_policy: never`, since
  `cerea-backup:1` is built on the machine and published nowhere. An
  override copied from an older kit needs the two words added by hand.
## v0.9.3 — 2026-10-09

Pins: Cerea `0.9.3`, Pystino `0.4.0`, Authelia 4.39.22.

- Opening a generated image (PNG, SVG, …) in the side panel shows it
  instead of hanging on "Loading preview…": the preview re-downloaded the
  image in a loop.

## v0.9.2 — 2026-10-09

Pins: Cerea `0.9.2`, Pystino `0.4.0`, Authelia 4.39.22.

- The agents panel no longer asks for a password when the chat sign-in
  merely expired: an open tab whose session died (the ordinary hourly
  expiry) now says "You were signed out" and goes through a plain sign-in
  that the identity provider's own SSO session answers silently — the
  forced re-login stays for the 7-day staleness only.
- **Compact now works with opencode.** Galopin sent no body to opencode's
  summarize call, which requires the model to summarize with, so "Compact
  now" always failed with a 400. It sends the session's model now. Machines
  need the galopin update.
- Agent tool cards show their input while the call runs, not only after a
  reload.

## v0.9.1 — 2026-10-09

Pins: Cerea `0.9.1`, Pystino `0.4.0`, Authelia 4.39.22.

- **Permissions in the sidebar, not over the chat.** The /code panel's
  Permissions row moved into the Agents sidebar beside Schedules: it shows
  the session's Deny/Ask/Allow word and its exceptions count (or an amber
  warning on a machine enrolled before ceilings), and opens the capability
  rows, exceptions with Remove, and the raw rules in a dialog that keeps the
  transcript and its approval cards in view. Nothing else about permissions
  changed. Machines need no galopin update for this one.
- **Spawned sessions inherit their spawner's word and grant.** An Allow
  session's blanket now covers spawning and messaging too (reads stay
  grant-gated), so coordinating through spawned sessions stops asking for
  every command — still under the machine's ceiling, which caps the child
  exactly as it caps the caller. Fresh machines enroll with `session_spawn`
  uncapped; machines enrolled before this keep `session_spawn=ask` in their
  own file until re-enrolled. **`bash` stays capped at `ask`**: unattended
  commands still need a deliberate `--permission-max bash=allow` per
  machine, because a command that may run can read the agent's own server
  password and widen its rules past the ceiling. This release **does** need
  the galopin update on every machine (re-run the install line from the
  pairing dialog, then `systemctl --user restart galopin`) — mixed versions
  work, but only updated machines spawn and message without the extra cards.

## v0.9.0 — 2026-10-09

Pins: Cerea `0.9.0`, Pystino `0.4.0`, Authelia 4.39.22.

- **Built-in office skills.** The chat now ships twelve deployment-wide skills
  the assistant loads when a request matches: Word, Excel, PDF, PDF tools,
  PowerPoint, charts, data analysis, business writing and themes (plus the
  existing csv/json shaping and report writing). They produce real files —
  .docx, .xlsx, .pdf, .pptx, images — from the browser sandbox, with the
  packages they need (reportlab, seaborn joining the already-vendored document
  wheels, ~2 MB more in `static/pyodide/`) served same-origin. Skills are
  visible to everyone on the Workspace → Skills tab; administrators can edit
  or disable them there, and a shipped skill updates itself on upgrade unless
  an administrator has edited it. `CHAT_SKILLS_DISABLED` (comma-separated
  names) turns any of them off deployment-wide. Machines need no galopin
  update. See docs/skills.md for what each skill does — and what it honestly
  cannot (no formula recalculation, no rendered previews, RC4-only PDF
  encryption).

## v0.8.0 — 2026-10-08

Pins: Cerea `0.8.0`, Pystino `0.4.0`, Authelia 4.39.22.

- **GitLab works for the chat.** The gateway checks identity-provider access tokens that
  are not JWTs (GitLab's) with the provider's introspection endpoint, using the chat
  client's credentials, and caches the answer for up to 60 s. Every refused token is now
  logged by the gateway with its reason (`docker compose logs gateway`). The chat
  application in GitLab needs the scopes `openid profile email`.

- **Groups from an external identity provider are imported by hand by default.** A sign-in
  no longer creates a group for every name the IdP reports (one GitLab sign-in made 67):
  the console's Groups page lists them under "Seen from your identity provider", with
  Import and Dismiss. `./configure` asks, or takes `--group-import manual|auto`
  (`OIDC_GROUP_IMPORT`, default `manual`). **On upgrade an existing install becomes
  `manual`**: groups that already exist keep being granted from the claim, only new names
  stop becoming groups. To keep the old behaviour: `./configure --group-import auto`.
  Groups created before can be deleted in the console; under `manual` they are not
  recreated. No effect with the bundled Authelia.
- **Everyone joins `users`.** `OIDC_DEFAULT_GROUP` (default `users`, empty turns it off):
  every person joins it once, at their first sign-in (existing people at their next),
  with any IdP, so a new account can bill and use the public models. It grants no model
  by itself. With the bundled Authelia it is the same `users` group as before.
- `OIDC_GROUP_ALLOWLIST` (advanced, optional): only these IdP group names are considered.
- The gateway now receives the chat client's secret (`OIDC_CHAT_CLIENT_SECRET`, already in
  `.env`) to introspect opaque access tokens (GitLab).
- No galopin update needed.

## v0.7.2 — 2026-10-08

Pins: Cerea `0.7.2`, Pystino `0.3.2`, Authelia 4.39.22.

- Settings → Application settings shows the running version ("Cerea 0.7.2 · <commit>"),
  linking to its GitHub release. No galopin update needed.

## v0.7.1 — 2026-10-08

Pins: Cerea `0.7.1`, Pystino `0.3.2`, Authelia 4.39.22.

- Corrected texts: galopin's built-in delegation skill no longer tells agents that
  background subagents need a flag (they are on by default); `galopin policy -h` and
  `galopin enroll -h` state the real defaults; the pairing dialog's "No agent tools" option
  names the schedule tools too.
- Documentation checked page by page against the code, and a handoff guide for maintainers
  (`MAINTAINING.md`).
- If you are updating galopin for v0.7.0, take this one instead: re-run the install line,
  then `systemctl --user restart galopin`.

## v0.7.0 — 2026-10-08

Pins: Cerea `0.7.0`, Pystino `0.3.2`, Authelia 4.39.22.

- **Agents can schedule work.** A coding session can list, create, change, pause and
  delete your scheduled actions on its own machine with four new tools (`schedule_list`,
  `schedule_create`, `schedule_update`, `schedule_delete`). What it creates is never broader
  than the session itself: same machine, a permission word no looser than its own, no
  coordination options it does not have, and at most 5 active agent-made schedules per
  machine. The Schedules list marks them "Created by an agent in ‹session›", with a link.
- **When it asks:** creating a schedule follows the session's Deny / Ask / Allow word
  (Allow creates without a card). A scheduled run that wants to create another schedule
  always asks. A run may always pause or delete its own schedule without a card ("stop when
  done"). Any other change or deletion asks. A new machine limit, `schedule`, caps all of it.
- Agent-made schedules run in build mode by default (`agentMode`).
- **Update galopin on your machines** to get the tools: re-run the install line from the
  pairing dialog, then `systemctl --user restart galopin`. An older galopin keeps working
  without them.
- The release machinery now lives in the repository (`scripts/release/`).

## v0.6.3 — 2026-10-08

Pins: Cerea `0.6.3`, Pystino `0.3.2`, Authelia 4.39.22.

- Fixed: after a model used tools, its final answer could show twice in the chat, and
  reloading did not help. The saved text was always right (exports were unaffected); the
  page now shows the answer once.

## v0.6.2 — 2026-10-08

Pins: Cerea `0.6.2`, Pystino `0.3.2`, Authelia 4.39.22.

- **Scheduled runs know they are scheduled.** Each scheduled prompt now starts with one line
  naming the schedule, its timetable, when it last ran and which coordination tools it was
  granted, e.g. `[Scheduled run of "Nightly", every day at 02:00 (Europe/Rome); previous run
  3 h ago; coordination: session_list, session_read, session_send]`, followed by your prompt
  unchanged.
- galopin's built-in delegation skill gains a "When you run on a schedule" section: nobody
  is watching live, look at other sessions before acting, do not repeat a message already
  sent, reuse an existing session before starting a new one, and end with a short summary.
  Update galopin on your machines to get it (re-run the install line, then
  `systemctl --user restart galopin`).

## v0.6.1 — 2026-10-08

Pins: Cerea `0.6.1`, Pystino `0.3.2`, Authelia 4.39.22.

- **Schedules can coordinate other sessions.** A schedule has two new options, both off by
  default: "Can find, read and message other sessions" and "Can start new sessions". With
  them a run can look at what other sessions on the machine are doing and steer them
  without stopping at an approval card. The machine's own limits still apply: a session in
  another workspace, a long chain of agent messages, and anything the machine caps at Ask
  still ask in the Needs-you inbox.
- New agent tool `session_read`: an agent can read the recent messages of another session
  on its machine (text only), gated like `session_send`; it is a new row in the pairing
  dialog's limits.
- **Update galopin on your machines** to use these: re-run the install line from the
  pairing dialog, then `systemctl --user restart galopin` (or restart `galopin run`). An
  older galopin keeps working; schedules then run without the grant and say so.

## v0.6.0 — 2026-10-08

Pins: Cerea `0.6.0`, Pystino `0.3.2`, Authelia 4.39.22.

- **Scheduled actions for agents.** In the /code panel, **Schedules** (or "Schedule this…" in
  a session's menu) sends a prompt to a coding session on one of your machines on a
  timetable: every N hours, daily, weekdays, weekly, or a cron expression, in your timezone,
  at most every 15 minutes. You pick the machine, the workspace (or create one) and a new
  session each run or one existing session, plus the agent mode, model and Deny/Ask/Allow.
  The machine pays with its own credential, as for any session. Each run is recorded:
  sent, skipped (the previous run is still going), missed (machine offline, or Cerea was
  down; at most one catch-up), or failed; three failures in a row switch it off, and so
  does revoking the machine. On Ask a run waits for your approvals in the Needs-you inbox.
- New settings: `CHAT_SCHEDULES_ENABLED` (on unless `false`) and
  `CHAT_SCHEDULES_MAX_PER_USER` (20).

## v0.5.2 — 2026-10-08

Pins: Cerea `0.5.2`, Pystino `0.3.2`, Authelia 4.39.22.

- The Workspace, Settings and Administration pages no longer have a description line
  under their title; Administration keeps its link to the Pystino console.

## v0.5.1 — 2026-10-07

Pins: Cerea `0.5.1`, Pystino `0.3.2`, Authelia 4.39.22.

- **A wider sidebar on desktop** (300px instead of 260px), so chat titles and /code
  sessions with subagents read better at the larger text size.
- **Clicking "Projects"** in the sidebar opens the list of projects; **clicking "Chats"**
  opens a new full-screen list of every chat, with a search on titles (case- and
  accent-insensitive). The small arrow next to each still expands and collapses it.
- The conversations index gains the title (rebuilt once at first start; the old
  index is dropped after the new one is built).

## v0.5.0 — 2026-10-07

Pins: Cerea `0.5.0`, Pystino `0.3.2`, Authelia 4.39.22.

- **Customize models** (a new Workspace tab): a **global system prompt** for every chat,
  and **custom models**: a name, a base model and a system prompt of your own, private
  to you, listed in the model picker next to the base models. They inherit everything
  from the base (vision, tools, reasoning, effort); requests always go to the base.
  Prompt order: global, then the custom model's, then the project's.
- **The per-model system prompt is gone.** Prompts saved per model are dropped at
  startup and never applied again; a conversation keeps the prompt it was created with.
- Agents: the Allow selector no longer claims new subagents ask on their first turn
  (they follow the session's setting since 0.3.10).
- A Development guide (`CONTRIBUTING.md`, and a page on the docs site), and a pass over
  every docs page.

- **The kit now lives in the Cerea repository**, in `kit/`, with its history. One Cerea
  tag `vX.Y.Z` is the kit's version, and `stable` (a branch of the Cerea repository, moved
  to a release only after its fresh-install test passes) is what operators follow; never
  `main`. The `cerea-deploy` repository is frozen at v0.4.8.
- **`kit/get-kit.sh`** installs the kit as a shallow, sparse checkout of just `kit/`
  (needs only `git` and `sh`): `curl -fsSL https://raw.githubusercontent.com/paoloviviani/Cerea/stable/kit/get-kit.sh | sh`.
  You work in `cerea/kit`. `--upgrade` moves a checkout to a newer release and keeps `.env`,
  `compose.override.yaml`, `proxy.d/*.caddy`, `first-sign-in.txt` and backups.
- **Moving from a `cerea-deploy` clone:** `get-kit.sh --from /path/to/cerea-deploy --dir /path/to/cerea`
  copies your operator files and pins the compose project name, so the same volumes
  are reused and no data is lost; then `docker compose down` (no `-v`) in the old
  directory and `docker compose up -d --wait` in the new `kit/`. See "Moving from a
  `cerea-deploy` install" in the README.
- `tools/diagnose`'s report names the "deploy kit release" instead of "cerea-deploy describe".

## v0.4.8 — 2026-10-07

Pins: Cerea `0.4.8`, Pystino `0.3.2`, Authelia 4.39.22.

- **Palettes:** Settings → Appearance offers an accent colour (Blue, Violet, Teal,
  Green, Rose, Orange) and a background tone (Gray, Slate, Stone), saved on the
  account and applied before the page draws. Every combination keeps text and
  buttons at 4.5:1 contrast or better, in light and dark.
- Project chats no longer show up under Chats after switching a chat's model
  (or another in-app list refresh).

## v0.4.7 — 2026-10-07

Pins: Cerea `0.4.7`, Pystino `0.3.2`, Authelia 4.39.22.

- Cerea 0.4.7: the image ships only runtime dependencies, 1.75 GB instead of
  2.15 GB on disk. No behaviour change.

## v0.4.6 — 2026-10-07

Pins: Cerea `0.4.6`, Pystino `0.3.2`, Authelia 4.39.22.

- Cerea 0.4.6: your messages are right-aligned in a light blue bubble (deep navy in
  dark mode), so your turns and the replies are easy to tell apart when scrolling.

## v0.4.5 — 2026-10-06

Pins: Cerea `0.4.5`, Pystino `0.3.2`, Authelia 4.39.22.

- **Look:** Inter replaces Roboto in the chat and the console, and every text size
  is 1px larger (chat text 16px, menus and sidebar 13–15px). Chat replies are
  denser (line height 1.5) and the reply bubble is slimmer, so a phone line gains
  about 30px.
- **Reasons are optional everywhere:** resetting a quota, merging users, the sign-in
  policy, the redaction engine and break-glass no longer require one. A reason you
  give is still stored in the audit log. `./configure --break-glass --reason` is
  optional too.

## v0.4.4 — 2026-10-06

Pins: Cerea `0.4.4`, Pystino `0.3.1`, Authelia 4.39.22.

- **Quota counters match the spend again** (Pystino 0.3.1). A gateway restart
  after the first quota rule was created could add the month's ledger total on
  top of the counter, so the quota showed more than was spent. A rebuild now
  replaces the counter with the ledger. Console → Quotas → **Quota health**
  shows counter against ledger per rule, and **Reconcile** corrects an existing
  gap (press it once after updating if yours differs).
- **`tools/diagnose`** writes one report (`diagnose-<date>.txt`, secrets,
  tokens and emails masked) to send when something goes wrong; see "Reporting
  a problem" in the README.
- **A final answer after a tool is no longer shown twice** (Cerea 0.4.4): for
  reasoning models the answer could be appended a second time.

## v0.4.3 — 2026-10-06

Pins: Cerea `0.4.3`, Pystino `0.3.0`, Authelia 4.39.22.

- Cerea 0.4.3: a project chat's title appears in the sidebar as soon as the
  first answer names it (it used to need a reload); the sidebar shows the
  pixel mark alone, larger and bolder, a little further from the edge.

## v0.4.2 — 2026-10-06

Pins: Cerea `0.4.2`, Pystino `0.3.0`, Authelia 4.39.22.

- Cerea 0.4.2: the project page is two columns on a desktop and no longer
  scrolls sideways; the project row's menu says Settings.

## v0.4.1 — 2026-10-06

Pins: Cerea `0.4.1`, Pystino `0.3.0`, Authelia 4.39.22.

- **Projects are a page** (`/projects/<id>`, `/projects/new`) instead of an
  overlay: the sidebar's ⋯ has Project settings and Delete. On the page:
  standing instructions, context documents, project memory, knowledge bases
  (attachable and detachable at any time), the project's chats (each removable
  from the project), sharing, and every option the overlay had.
- **Context documents:** files whose text goes into every prompt of the
  project, in full. Individual files only (no folders), extracted once at
  upload; 100,000 characters per project, with a warning above 50,000.
- A project's prompt is built in five levels, in this order: instructions,
  documents, project memory (in full), knowledge bases, past chats (searched).

## v0.4.0 — 2026-10-06

Pins: Cerea `0.4.0`, Pystino `0.3.0`, Authelia 4.39.22.

- **Project memory.** Notes kept per project, shared by everyone who can see
  it, added to that project's chats only (after personal memory). Members add,
  edit and delete them in the project's Memory section; the model has
  `remember_for_project` / `forget_for_project`. A deleted account's notes
  stay, shown as "deleted user". Follows `CHAT_MEMORY_ENABLED`.
- **Web search is chosen in Admin → Web search**, from the gateway's search
  backends (`WEB_SEARCH_MODEL` overrides it). With no backend set up, the
  web search switches are disabled and say so instead of doing nothing.
  Pystino 0.3.0: `/v1/search` accepts the chosen backend when the caller is
  granted it.
- **Code sandbox:** a file that could not be copied to `/mnt/data` shows as
  "not available" with the reason, and runs wait for copies in flight.

## v0.3.18 — 2026-10-06

Pins: Cerea `0.3.11`, Pystino `0.2.6`, Authelia 4.39.22.

- Cerea 0.3.11: a message retried, edited or resent after a stop keeps its
  attachments' extracted text. It used to carry the file by reference only, and
  the model was told no text could be read "and the reason was not recorded"
  while the text was stored under the earlier message.

## v0.3.17 — 2026-10-05

Pins: Cerea `0.3.10`, Pystino `0.2.6`, Authelia 4.39.22.

- Cerea 0.3.10: a subagent follows its session's Allow from its first turn
  (galopin answers the ask the session's rules allow; the machine's limit still
  asks, e.g. `bash=ask` by default). An ask that has already gone settles as
  "Already answered" instead of an opencode 404. In the agent view, approval
  rows never split the reply's text, a long subagent name no longer runs off a
  phone screen, and "A subagent is still running in the background" clears when
  it finishes. **Update galopin on each machine:** re-run the install line from
  the pairing dialog (`curl -fsSL <origin>/chat/galopin/install.sh | sh`) and
  restart `galopin run`; no re-enroll.

## v0.3.16 — 2026-10-05

Pins: Cerea `0.3.9`, Pystino `0.2.6`, Authelia 4.39.22.

- Cerea 0.3.9: a chat's attachments are available to code runs at
  `/mnt/data/<name>`, with their extracted text beside them as `<name>.md`
  (20 MB per file, 100 MB in total), and the model is told where. Code that
  opened an upload used to find nothing.

## v0.3.15 — 2026-10-05

Pins: Cerea `0.3.8`, Pystino `0.2.6`, Authelia 4.39.22.

- `./configure --terminal` turns on the browser terminal for agent machines
  (`CODE_TERMINAL_ENABLED`, off unless set; it needs `--agents`). A fresh
  install had no way to ask for it, so the terminal entry never showed. On an
  existing install: `./configure --terminal`, then `docker compose up -d`.
- Cerea 0.3.8: the pairing dialog says when the deployment has the terminal
  off; an agent follow-up that fails to send keeps its draft; the connector
  list no longer flips to "Could not load connectors" when two refreshes cross;
  account erasure also removes a run's file records.

## v0.3.14 — 2026-10-05

Pins: Cerea `0.3.7`, Pystino `0.2.6`, Authelia 4.39.22.

- Cerea 0.3.7: the Knowledge screen stores the embedding model it shows. With
  none stored it pre-selected the first one, and Save stored nothing, so
  knowledge kept reporting "no embedding model". After updating, open admin
  Knowledge and press Save once.

## v0.3.13 — 2026-10-05

Pins: Cerea `0.3.6`, Pystino `0.2.6`, Authelia 4.39.22.

- **Documents.** Old Word `.doc` files are read, even saved as `.docx`; Word,
  Excel and PowerPoint always go to the local reader; a PDF whose OCR model
  fails (a rate limit, say) is read by the local reader; the chat says why a
  file could not be read instead of "no readable text".
- **Scanned PDFs.** Pages without text become images, stored with the
  conversation and sent to models that read images (`CHAT_PDF_IMAGE_PAGES`,
  default 20, 0 turns it off).
- **The `homelab` preset runs the local document reader** (the new
  `documents` profile), so Office files are read there too. Re-run
  `./configure` on a homelab install to pick it up.
- **Knowledge bases index again.** They counted as ready only with a stored
  flag the Knowledge screen never set; now the embedding model decides. The
  extractor change no longer asks for a reason, and the setting says it covers
  chat uploads too.
- **Storage.** Deleting a conversation deletes its shared copies; deleting a
  project returns its chats to the list; "delete all" includes project chats;
  a daily sweep removes orphaned files after 24h. The gateway clears stored
  reply text after `GATEWAY_TRANSCRIPT_RETENTION_HOURS` (default 24).
- **Chat.** The current date and time in your timezone in every prompt, and a
  marker on a message sent after a long gap; long user messages fold behind
  "Show more"; the mobile terminal key bar is always shown and stays above the
  keyboard.
- **Identity.** The console can remove a previous identity provider nobody
  signed in through (README, Switching the identity provider).

## v0.3.12 — 2026-10-05

Pins: Cerea `0.3.5`, Pystino `0.2.5`, Authelia 4.39.22.

- Cerea 0.3.5: the model pill lists every model when there are ten or fewer,
  with no "More models" entry; beyond ten, the short list of recent picks and
  "More models" stay.

## v0.3.11 — 2026-10-05

Pins: Cerea `0.3.4`, Pystino `0.2.5`, Authelia 4.39.22.

- External IdPs that reject an unknown scope (Infomaniak answers `invalid_scope`
  to `groups`) can sign in: `./configure` asks the issuer's discovery which
  scopes it offers and writes `OIDC_SCOPES` (the chat) and `OIDC_SCOPES_JSON`
  (the gateway, which was hardcoded). `./configure --check` warns about a scope
  the issuer does not list; `--oidc-scopes` sets them by hand. The bundled
  Authelia is unchanged.
- Cerea 0.3.4: galopin enrollment asks only for the scopes the identity provider advertises, and refuses an enrollment that got no refresh token.

## v0.3.10 — 2026-10-04

Pins: Cerea `0.3.3`, Pystino `0.2.5`, Authelia 4.39.22.

- Relicensed to Apache-2.0. The licence file is now `LICENSE`;
  earlier releases keep the licence they were published under.
- Pystino 0.2.5 is the same code as 0.2.4 under Apache-2.0, its comments made organisation-neutral.

## v0.3.9 — 2026-10-04

Pins: Cerea `0.3.3`, Pystino `0.2.4`, Authelia 4.39.22.

### Gateway and console (Pystino 0.2.4)
- The console's "How it works" link (Configure opencode) opens the
  published documentation on GitHub Pages.
- Pystino's release manifest now names the Cerea release it was tested
  with (0.3.3) and pins every upstream image by digest; its release checks
  and full-stack CI run green on public images.
- Proven again from a fresh copy of the kit with an empty Docker login:
  configure, pull, up, sign in.

## v0.3.8 — 2026-10-04

Pins: Cerea `0.3.3`, Pystino `0.2.3` (published images), Authelia 4.39.22.

### Deployment
- **Public images.** The repositories are public, and the images are
  published on the GitHub Container Registry: `ghcr.io/paoloviviani/cerea`,
  `pystino-gateway` and `pystino-redaction`. `compose.yaml` now pins release
  versions (`0.3.3`, `0.2.3`) instead of commit tags, and `docker compose
  pull` needs no login. Proven on a fresh copy of the kit with an empty
  Docker login: configure, pull, up, sign in.
- Building the images yourself (`dev/build.sh`) is now only for development
  or unreleased commits. The README's "while the project is private" notes
  are gone.
- Documentation is published on GitHub Pages:
  https://paoloviviani.github.io/Cerea/ and
  https://paoloviviani.github.io/Pystino/.

## v0.3.7 — 2026-10-04

Pins unchanged from v0.3.6. Opt-in; nothing changes until you add the override.

### Deployment
- **Restic backups, as an override.** `tools/backup/` ships a `backup`
  service for `compose.override.yaml`: on a cron schedule it takes `.env`, a
  `pg_dumpall`, a `mongodump` and the two Authelia volumes in one pass (over
  the stack's network: no Docker socket, read-only mounts, the dumps in RAM)
  and stores them as one encrypted restic snapshot, on any restic backend or
  through rclone, configured by `RESTIC_*` variables in `.env`. Retention,
  `restic init` on first use, a periodic `restic check`, a healthcheck, and
  a `restore` command. README: "Example: backups with restic".
- **README, Backup and restore:** the manual backup tarred the Authelia
  volumes under `c/` and `d/` while the restore expected `authelia-config/`
  and `authelia-data/`; the backup now writes what the restore reads. Volume
  names take the project name (`P=`).

## v0.3.6 — 2026-10-04

Pins unchanged from v0.3.5. Documentation and `.gitignore` only; no restart
needed.

### Deployment
- **Your own services go in `compose.override.yaml`**, which Compose merges
  automatically and git now ignores, so `git pull` and `./configure` never
  touch it. The README's new "Adding your own services" section says which
  file belongs to whom, with a worked example: a NetBird client in the
  stack, the proxy in its network namespace, and no port published on the
  host. Proven on a throwaway stack with a stand-in for the NetBird client,
  through to a full sign-in.

## v0.3.5 — 2026-10-04

Pins: Cerea `sha-77d49f6` (unchanged, v0.3.3), Pystino `sha-39c4d51` (Pystino
v0.2.3), Authelia 4.39.22.

### Console and docs
- **"Configure opencode with Pystino"**: the console's Overview shows the
  opencode one-liner, filled in with this deployment's own address, next to
  the API keys, and again right after a key is minted. The docs home lists
  it first under "Where to go next".
- The documentation sites on `/docs/cerea/` and `/docs/pystino/` are
  rebuilt with every release (they had not been since 2026-09-29).

## v0.3.4 — 2026-10-04

Pins: Cerea `sha-77d49f6` (unchanged, v0.3.3), Pystino `sha-38a7b0f` (Pystino
v0.2.2), Authelia 4.39.22.

### Gateway
- **opencode without Cerea**: `curl -fsSL https://<your-host>/opencode/install.sh | bash`
  points a plain opencode at the gateway with an API key minted in the
  console. It merges into your global opencode config (other providers
  and settings kept, a backup written), lists the gateway's chat models
  with their limits, image input and reasoning levels, never takes the key
  on the command line, and can keep it out of the file entirely
  (`--key-in-env`). `--install-opencode` installs the tested opencode
  release (1.18.34). The gateway serves the script itself, so it always
  matches the gateway it points at.

## v0.3.3 — 2026-10-04

Pins: Cerea `sha-77d49f6` (Cerea v0.3.3), Pystino `sha-5f9a870`, Authelia
4.39.22.

### Agent machines (/code)
- **opencode is pinned to 1.18.34** (was 1.18.32). The release testing
  pipeline ran galopin's full real-opencode suite (421 tests) green on it.
  The pairing dialog's "Install opencode" line now installs 1.18.34;
  machines keep whatever opencode they have until that line is run again.

## v0.3.2 — 2026-10-04

Pins: Cerea `sha-ae67826` (Cerea v0.3.2), Pystino `sha-5f9a870`, Authelia
4.39.22.

### Agent machines (/code)
- **The agent composer's pills match chat's**: one shared style for both
  composers, so they cannot drift apart again. On a phone the Deny / Ask /
  Allow selector becomes three compact icons, like chat's toggles, and the
  whole row fits at 360px (before, "Allow" was cut off). Blue now means the
  active choice in both.
- **opencode releases are tested automatically.** The full real-opencode
  suite now runs in CI on the pinned release (on every galopin change and
  weekly) and daily on opencode's newest release, opening an issue when a
  release breaks galopin or is ready to adopt. The pinned version lives in
  one file, `agent/packaging/opencode-version`.

## v0.3.1 — 2026-10-04

Pins: Cerea `sha-ecacd73` (Cerea v0.3.1), Pystino `sha-5f9a870`, Authelia
4.39.22.

### Agent machines (/code)
- **An agent's thinking shows as a collapsible Thinking block**, the same
  as in chat, while it streams and after a reload. Before, it was printed
  as part of the answer while streaming and vanished on reload.
- **The pairing dialog's "Install opencode" line pins the opencode release
  galopin is tested against** (`--version 1.18.32`) instead of installing
  the newest one. Machines that already installed a newer opencode keep
  it until that line is run again.

## v0.3.0 — 2026-10-04

Pins: Cerea `sha-5069d60` (Cerea v0.3.0), Pystino `sha-5f9a870`, Authelia
4.39.22. Shipped in place on the live deployment: backed up, pinned, built,
sign-in checked.

### Upgrade: re-run the install and enroll lines on each agent machine
The Pair-a-machine dialog prints them. Re-enrolling gives the machine the
new galopin and the new defaults below, and fixes "The daemon lists no
models" (see the agent-machines section). Afterwards a stray `opencode.json`
left in the folder you enrolled from can be deleted. A machine that is not
re-enrolled keeps working with its old settings.

### Agent machines (/code)
- **Deny / Ask / Allow** replaces auto-accept: one setting per session in
  the composer, starting on Ask, including on machines enrolled earlier,
  with no re-enroll needed. "Always allow" on a card now means this session
  only, and can be removed.
- **Under Deny the model is told why** commands, edits, web access and
  subagents are unavailable (as a system instruction for the turn), so it
  says what it would run instead of reaching for other tools.
- **The Permissions line speaks plainly**: one row per capability (edit
  files, run commands, use the web, read files, work outside the project,
  ask questions…) with the answer that actually applies, a note where the
  machine's limit holds it down, and your "Always allow" grants with
  Remove. The raw opencode rules sit behind a troubleshooting toggle.
- **Pairing dialog**:
  - the machine's limit is three pills for all tools at once, with
    per-tool rows under Advanced;
  - terminals, slash commands that run shell, and background subagents
    are **on by default** (`--no-terminal`, `--no-command-shell` and
    `--no-background-subagents` turn them off);
  - two plain checkboxes replace the free-form rules: work outside the
    project folder, and read secret files, without asking;
  - the command prints one step and one flag per line.
- **The model list is no longer empty**: `enroll` writes `opencode.json`
  next to its credentials and records where, and `run` uses it. Before,
  the file landed in whatever folder you enrolled from and `run` never
  found it.
- Retry no longer brings back the turn it rolled back. An expanded
  Permissions panel scrolls instead of covering the composer.
- All of /code needs a sign-in within the last 7 days; the machine's own
  link is unaffected.

### Look
- The send button carries the accent colour, the composer is a raised
  card, the active chat is marked in the sidebar, and assistant replies
  have a visible edge.
- Faint text in dark mode reaches 4.5:1 contrast, in the chat and the
  console.

### Deployment
- **The bundled Authelia works on an IP address** (with `--tls internal`),
  with or without a port. Only single-word names such as `myserver` are
  refused, because Authelia itself rejects them. For an IP, `./configure`
  writes `DEFAULT_SNI_DIRECTIVE` so Caddy serves its certificate to
  browsers, which send no server name to an IP.
- The README explains how agent machines trust a `--tls internal`
  certificate, and suggests `<ip-with-dashes>.sslip.io` for anyone who
  prefers a name.

## v0.2.1 — 2026-10-02

UX follow-ups on top of v0.2.0. Pins: Cerea `sha-3e562ce9`,
Pystino `sha-0a03823` (unchanged, stays v0.2.0).

- A failed fresh send puts its text back in the composer for
  editing; retries, elicitation resumes and aborts never restore
  (their content lives in the thread with its retry).
- Signing out in a second tab clears this tab's matching draft;
  newer typing in this tab survives the event.
- MCP health checks and tool listings reuse pooled connections
  instead of a cold handshake every time (per-credential keys, so a
  check never borrows another caller's connection).
- The orphan sweep removes document rows whose base is gone,
  through `deleteDerived` like everything else.

## v0.2.0 — 2026-10-02

The first published release of the code. Pins: Cerea `sha-11327fc9`,
Pystino `sha-0a03823`, Authelia 4.39.22. Everything below shipped
in-place on the live deployment first, each wave backed up, pinned,
and live-checked before the next.

### Chat
- Composer drafts persist per conversation, and per device and agent
  in the /code panel (this device only; cleared on sign-out). A
  `?prompt=` link replaces a home-screen draft.
- The person's own messages render at full text contrast (they were
  the dimmest text on the page).

### Knowledge and projects
- Document ingestion is asynchronous: uploads return immediately and
  the document list follows the progress. A failed row shows its
  reason; a restart interrupts pending ingests, which read as failed —
  re-upload the file or press Reindex.
- One deletion path (`deleteDerived`) for everything derived from a
  source — conversation, document, base, erasure — plus a daily orphan
  sweep as the backstop.
- Memory lifecycle: a conversation deleted while its first indexing
  is in flight no longer resurrects its transcript; orphaned passages
  are never served by search; deleting a message clears the project
  transcript, which rebuilds on the next turn.
- The base's Delete button sits in the header beside Reindex.

### /code panel (agent machines)
- **Needs-you inbox**: every pending approval and question across
  machines, answerable inline at the top of /code with the same cards;
  answers anywhere make the ask vanish everywhere.
- **Background subagents**, opt-in per machine
  (`--allow-background-subagents`, denied by default, fail-closed):
  parent markers for running and completed background tasks, a
  still-running banner while the parent reads idle, and honest
  follow-up vs automatic labels.
- Enrollment and policy: the install one-liner prints the installed
  path; an **Install opencode** checkbox; a repo's own opencode
  config is **ignored by default** (`--allow-project-config` opts in)
  so a cloned repository cannot redirect the gateway or smuggle
  commands, agents or MCP servers; opencode's own providers stay off
  (`--allow-opencode-provider`).
- The terminal step-up window is 7 days (was 12 hours): opening a
  terminal requires a sign-in within the last 7 days.

### Known issues
- MongoDB 4.4 (the reference host CPU has no AVX; 5.0+ needs it) —
  the database port is not published.
- Two pre-existing WebKit scroll-anchoring test failures (Safari-only,
  reproduced on a clean tree).

## v0.1.0 — 2026-09-29 (tagged, not announced)

The first release: one stack, four components, tagged together. The kit
pins the images by sha; the component repos are tagged `v0.1.0` at exactly
the pinned commits.

**What shipped in this cycle** (the deployment's first two weeks of
in-place waves, each one backed up, pinned and live-checked):

### Identity and accounts
- OIDC-only sign-in, one identity provider for the console and the chat;
  a bundled Authelia operated from the Pystino console (Users page: add,
  create sign-in for users with no login, reset, disable, enable, delete);
  account link-by-email (off by default, never for administrators);
  merge and erasure; break-glass recovery; the last-admin guard serialized
  by a transaction advisory lock; an append-only identity audit trail;
  machine credentials for agent enrollment (long-lived refresh tokens,
  revoked on revalidation; a disabled account ends its machines' access
  within about a minute).
- The Users page fixes: renamed User sync, hidden for bundled/disabled
  rows, the Create-sign-in duplicate bug, row actions in the edit panel.

### The `/code` panel (agent machines)
- Pairing: the install one-liner prints the binary by its installed path;
  checkboxes for **Install opencode**, **Allow terminal** and **Allow
  auto-accept**; the machine policy table (files read-only with redaction
  defaults, terminals behind a veto, commandShell default denied,
  tighten-only changes); revoking a device confirms first.
- Native opencode **slash commands** through galopin: the `/` menu with
  panel, project, machine, skill and MCP groups; the machine-side gates
  (template expanded and scanned machine-side, the template never crossing
  the wire, first-run confirmation per (device, command, templateHash),
  plan-mode escalation refused, content-proven origins) — nine security
  review rounds' worth of hardening, all proven by live integration tests
  against opencode 1.18.32.
- **Images**: matplotlib figures captured automatically from chat code
  runs; the /code explorer renders raster images; agent tool-output images
  (screenshots included) render inline in the tool card, judged by their
  bytes in Cerea, nothing persisted server-side; oversized SSE lines skip
  and resync instead of killing the event stream.
- opencode models discovered at enroll carry their image capabilities
  (attachment + modalities) so vision models accept image reads.

### The chat
- Artifacts: inline file-artifact cards, versioned by content, the library
  panel; in-browser Python (Pyodide) with automatic package resolution and
  office libraries; knowledge bases and projects (pgvector retrieval that
  never fails a turn); MCP connectors with per-call approvals; web search
  through the deployment's backends, metered per person.

### The gateway (Pystino)
- Accounting, quotas and per-caller model access; the console; redaction;
  the identity section above; the Postgres-backed concurrency behaviors
  (last-admin advisory lock, merge `FOR UPDATE`, erasure `SKIP LOCKED`,
  append-only triggers) verified against a real Postgres in this cycle.
- A backup + **restore rehearsal performed end to end** (this cycle): the
  four parts restored into a scratch stack, provider credentials decrypted
  with the same secrets, a full sign-in completed against the restored
  identity provider.

### Operations and documentation
- The in-place deploy discipline (backup → pin → build → up → probes),
  the runbook in this README.
- Documentation sites for both Cerea and Pystino (mkdocs, strict builds),
  served at `/docs/cerea/` and `/docs/pystino/` by the stack's proxy, and
  publishable to GitHub Pages by workflow.

### Pins at the tag
- Pystino `sha-0a03823`, Cerea `sha-80b28f4` — exactly what this deployment
  runs. (The component repos' tips have moved past the pins by
  documentation-and-test commits only: the docs workflows, the docs voice
  pass, and the Postgres test fixture — none of it ships in the images.)
