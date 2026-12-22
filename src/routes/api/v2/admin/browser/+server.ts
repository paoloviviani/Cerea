/**
 * Browser use (ADR 0116): the switch, the browser model, the budgets and the site lists.
 * Site-wide, administrator only, off by default.
 *
 * Stored in the chat's own `config` collection like the sub-agent switch. Who may change it is
 * the gateway's answer (`requireAdmin`); with `ENABLE_CONFIG_MANAGER` off the values can only be
 * set in the environment.
 */
import { error, json, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import { config } from "#lib/server/config.ts";
import { logger } from "#lib/server/logger.ts";
import { requireAdmin } from "#lib/server/admin.ts";
import { BROWSER_FILE_MB, browserSettings } from "#lib/server/browser/settings.ts";
import { isPublicSuffix, parseSiteList } from "#lib/server/browser/siteRules.ts";
import { appConfig } from "#lib/server/appConfig.ts";

async function status() {
	const settings = browserSettings();
	return {
		enabled: settings.enabled,
		max_file_mb: Math.round(settings.maxFileBytes / (1024 * 1024)),
		sites_allow: settings.rules.allow,
		sites_deny: settings.rules.deny,
		limits: {
			maxFileMb: { min: BROWSER_FILE_MB.min, max: BROWSER_FILE_MB.max },
		},
		configurable: appConfig.ENABLE_CONFIG_MANAGER,
	};
}

const body = z.object({
	enabled: z.boolean(),
	/** Optional, so an older admin page that does not send it leaves the setting as it is. */
	max_file_mb: z.number().int().min(BROWSER_FILE_MB.min).max(BROWSER_FILE_MB.max).optional(),
	sites_allow: z.array(z.string()).max(200),
	sites_deny: z.array(z.string()).max(200),
});

export const GET: RequestHandler = async ({ locals }) => {
	await requireAdmin(locals);
	return json(await status());
};

export const PUT: RequestHandler = async ({ locals, request }) => {
	const admin = await requireAdmin(locals);
	if (!appConfig.ENABLE_CONFIG_MANAGER) {
		error(
			409,
			"This deployment stores configuration in the environment only " +
				"(ENABLE_CONFIG_MANAGER is not true): set the CHAT_BROWSER_* variables there instead."
		);
	}
	const parsed = body.safeParse(await request.json().catch(() => null));
	if (!parsed.success) {
		error(400, parsed.error.issues[0]?.message ?? "That is not a valid browser use setting.");
	}
	const input = parsed.data;
	// A line that is not a host would silently vanish from the list; refuse it by name.
	for (const entry of [...input.sites_allow, ...input.sites_deny]) {
		// An entry may hold several, separated by commas or line breaks: every one is checked.
		for (const piece of entry.split(/[\n,]/)) {
			const text = piece.trim();
			if (!text || text.startsWith("#")) continue;
			const parsedPiece = parseSiteList(text);
			if (parsedPiece.length === 0) error(400, `'${text}' is not a site address.`);
			// `com` or `co.uk` would cover thousands of unrelated sites.
			if (isPublicSuffix(parsedPiece[0].replace(/^\*\./, ""))) {
				error(400, `'${text}' covers every site under it. Name a site, such as shop.example.com.`);
			}
		}
	}
	const allow = parseSiteList(input.sites_allow.join("\n"));
	const deny = parseSiteList(input.sites_deny.join("\n"));

	const before = browserSettings();
	await config.set("CHAT_BROWSER_ENABLED", input.enabled ? "true" : "false");
	if (input.max_file_mb !== undefined) {
		await config.set("CHAT_BROWSER_MAX_FILE_MB", String(input.max_file_mb));
	}
	await config.set("CHAT_BROWSER_SITES_ALLOW", allow.join("\n"));
	await config.set("CHAT_BROWSER_SITES_DENY", deny.join("\n"));
	// Logged with who and from what: browsing acts on users' accounts, so somebody will want to date it.
	logger.info(
		{
			admin: admin.email,
			enabledFrom: before.enabled,
			enabledTo: input.enabled,
			allow: allow.length,
			deny: deny.length,
		},
		"browser_use_settings_changed"
	);
	return json(await status());
};
