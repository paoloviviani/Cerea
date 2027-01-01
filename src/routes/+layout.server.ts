/**
 * The gateway's answer to "is this person an administrator", for the
 * sidebar's Admin link.
 *
 * Asked here, once per navigation, rather than remembered on the chat's own
 * user record: the chat's `user.isAdmin` comes from a HuggingFace
 * organisation claim and means nothing in this deployment — the admin panel's
 * gate is the gateway's answer (`GET /v1/me`, via `callerIdentity`), and the
 * link should open only for the people that same answer admits. Signed-out
 * visitors and sessions the gateway refuses both get `false`, which hides
 * the link and nothing else — the panel's own gate still decides.
 */
import { editorLooksUp } from "#lib/server/euroOffice/health.ts";
import { callerIdentity } from "#lib/server/admin.ts";
import { ownModelsAllowed } from "#lib/server/code/ownModels.ts";
import {
	byokAllowedFor,
	codeAgentsAllowedFor,
	codeFilesEnabled,
	codeFileWriteEnabled,
	codeRelayedCoordinationEnabled,
	codeSchedulesEnabled,
	codeTerminalEnabled,
	localConnectorsAccessFor,
	localConnectorsEnabled,
} from "#lib/server/codeEnabled.ts";
import { schedulesEnabled } from "#lib/server/schedules/limits.ts";
import { fileRetentionDays } from "#lib/server/execution/deliverables.ts";
import { isGotenbergEnabled } from "#lib/server/office/gotenberg.ts";
import { resolveWebSearchFor } from "#lib/server/webSearch/config.ts";
import { starterSuggestionsEnabled } from "#lib/server/starterSuggestions.ts";
import { pseudoLocaleEnabled } from "#lib/server/localeSettings.ts";
import { baseLocale } from "#lib/i18n/resolve.ts";
import { slideDefaults } from "#lib/server/slideDefaults.ts";
import { publicOrgDefaults } from "#lib/utils/slides/themes.ts";
import { browserEnabled } from "#lib/server/browser/settings.ts";
import type { LayoutServerLoad } from "./$types";

export const load: LayoutServerLoad = async ({ locals }) => {
	const identity = await callerIdentity(locals);
	// Whether web search can work for *this* caller: their billing group has a
	// search backend (an older gateway: any granted one). Cached briefly per token; a gateway that cannot be asked
	// reads as unavailable, so the composer never offers a switch that does
	// nothing. Not asked for visitors without a token.
	const webSearchAvailable = locals.token
		? (await resolveWebSearchFor(locals.token).catch(() => null))?.available === true
		: false;
	// ADR 0096: the sidebar's /code row is per-person, not per-deployment —
	// a person without the capability never sees the switch, and the tab
	// switches below fold with it so nothing offered 404s on first click.
	// The decision awaits the session check itself (a cold cache fetches
	// rather than reads as "not allowed yet"), so a first page load decides
	// from the gateway's fresh answer, not from an empty cache — and a
	// gateway that cannot be asked rides the person's last valid answer for
	// five minutes before it hides the row.
	const codeAllowed = await codeAgentsAllowedFor(locals);
	return {
		// The language this request was rendered in (hooks.server.ts decided it): the
		// browser adopts it before its first render so hydration matches the HTML.
		locale: locals.locale ?? baseLocale,
		// Whether the pseudo-locale may be offered in the language selector.
		pseudoLocaleEnabled: pseudoLocaleEnabled(),
		webSearchAvailable,
		// The organisation's default look for slide decks (empty when the admin set none)
		slideDefaults: publicOrgDefaults(slideDefaults()),
		// The empty chat shows its starter chips only when the administrator turned them on.
		starterSuggestionsEnabled: starterSuggestionsEnabled(),
		gatewayIsAdmin: identity?.isAdmin === true,
		// Threaded the same way `gatewayIsAdmin` is (see +layout.ts): the
		// sidebar's `/code` row reads it, and the route's guard re-checks it
		// server-side rather than trusting the prop.
		codeAgentsEnabled: codeAllowed,
		// "Allow models outside Pystino" (ADR 0180): whether the Pair dialog may untick
		// "Force Pystino models".
		codeOwnModels: codeAllowed && (await ownModelsAllowed()),
		// The /code file explorer's deployment switch (the route 404s anyway).
		codeFilesEnabled: codeAllowed && codeFilesEnabled(),
		// Saving from the /code editor: the deployment half (default on); the
		// machine's policy and capability are the other two, read per device.
		codeFileWriteEnabled: codeAllowed && codeFileWriteEnabled(),
		// Relayed coordination (ADR 0121): the deployment half; the Agents settings switch reads it.
		codeRelayedCoordinationEnabled: codeAllowed && codeRelayedCoordinationEnabled(),
		// The /code terminal's deployment switch (default off, ADR 0090 §6.1);
		// the Terminal tab reads it to hide entirely rather than show vetoed.
		codeTerminalEnabled: codeAllowed && codeTerminalEnabled(),
		// Scheduled actions (the kill switch is `CHAT_SCHEDULES_ENABLED=false`): the
		// sidebar's Schedules row reads it, and the API answers 404 when it is off.
		codeSchedulesEnabled: codeAllowed && codeSchedulesEnabled(),
		// Scheduled chats are for everyone signed in (the same kill switch): the sidebar's
		// Schedules row and a conversation's "Schedule…" read it.
		chatSchedulesEnabled: Boolean(locals.user) && schedulesEnabled(),
		// How long files the assistant produces are kept (Administration → Storage), 0 for no
		// expiry: the files pane says it rather than a fixed number.
		fileRetentionDays: fileRetentionDays(),
		// Local MCP connectors (ADR 0102): Resources > Local connectors. A deployment
		// switch of its own, independent of the Agents panel's per-person one.
		localConnectorsEnabled: localConnectorsEnabled(),
		// Per person (Pystino's `local_connectors` capability): null when granted, else why not,
		// and then Resources does not offer the Local connectors screen.
		// Browser use (ADR 0116) is switched on: Local connectors then offers the browser extension.
		browserUseEnabled: browserEnabled(),
		localConnectorsDenied: await localConnectorsAccessFor(locals).then((a) =>
			a === "ok" ? null : a
		),
		// Gateway BYOK: the person may add their own providers and models (links to the console).
		byokAllowed: await byokAllowedFor(locals),
		// Office files preview as PDF through Gotenberg (the kit's `office` profile); off, a
		// PowerPoint deck previews in the browser and the rest keep today's behaviour.
		officePreviewEnabled: isGotenbergEnabled(),
		// An Office editor server is connected and not known to be down: Word, Excel and PowerPoint
		// files of the user's own chats open in its editor. While it is down the page shows the
		// ordinary preview straight away (the state is cached, never waited for here).
		euroOfficeEnabled: editorLooksUp(),
	};
};
