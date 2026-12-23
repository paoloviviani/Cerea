/**
 * Which accounts this person may bill, for the settings dropdown and for `/api/v3`.
 *
 * Re-pointed from HuggingFace's `/oauth/userinfo` at the gateway's
 * `GET /v1/billing/groups` (ADR 0061). The **response shape is unchanged** on
 * purpose: `settings/(nav)/application/+page.svelte`, the stored
 * `billingOrganization` and `App.Locals` all keep HuggingFace's vocabulary, so
 * this file is the only one that knows which gateway is on the other end. That
 * is what keeps the application viable against something else.
 *
 * The mapping worth knowing: `preferred_username` carries the group **name**,
 * because that is what gets stored and then sent back as `x-bill-to`. `sub` is
 * the group id, which nothing sends anywhere and is kept only because the
 * shape has the field.
 */

import { error } from "@sveltejs/kit";
import { appConfig } from "#lib/server/appConfig.ts";
import { authCondition } from "#lib/server/auth.ts";
import { gatewayFetch, pystinoRequestIdOf } from "#lib/server/gatewayFetch.ts";
import { logger } from "#lib/server/logger.ts";
import { findSettings, updateSettings } from "#lib/server/settingsStore.ts";

interface GatewayGroup {
	id: string;
	name: string;
	description?: string | null;
	is_default: boolean;
}

/**
 * The groups this user's token may bill, as the gateway reports them now. Null where the gateway
 * has no billing to choose (one that predates ADR 0061). A failure to ask is a 502.
 */
export async function billableGroups(token: string): Promise<GatewayGroup[] | null> {
	const base = appConfig.OPENAI_BASE_URL?.replace(/\/$/, "");
	if (!base) error(404, "Not available");
	let response: Response;
	let body: { data?: GatewayGroup[] };
	try {
		response = await gatewayFetch(`${base}/billing/groups`, {
			headers: { Authorization: `Bearer ${token}` },
			// A gateway that hangs would otherwise outlast the browser's own wait.
			signal: AbortSignal.timeout(5_000),
		});
		// A 404 means the gateway predates ADR 0061, which is not worth a 502: the dropdown
		// simply has nothing to offer and every request bills the default.
		if (response.status === 404) return null;
		body = response.ok ? ((await response.json()) as { data?: GatewayGroup[] }) : {};
	} catch (err) {
		logger.error(err, "Error fetching billable groups:");
		error(502, "Failed to fetch billing information");
	}
	if (!response.ok) {
		logger.error(
			pystinoRequestIdOf(response),
			`Failed to fetch billable groups: ${response.status}`
		);
		error(502, "Failed to fetch billing information");
	}
	return body.data ?? [];
}

export async function billingAccountsFor(locals: App.Locals) {
	if (!locals.user) {
		error(401, "Login required");
	}
	if (!locals.token) {
		error(401, "OAuth token not available. Please log out and log back in.");
	}
	if (!appConfig.OPENAI_BASE_URL) {
		error(404, "Not available");
	}

	const groups = await billableGroups(locals.token);
	if (!groups) {
		return { userCanPay: false, organizations: [], currentBillingOrg: undefined };
	}

	try {
		// `preferred_username` is the group name — what gets stored and sent back
		// as `x-bill-to`, and what the dropdown shows. `name` carries the
		// description, which the dropdown renders as a tooltip: overloading
		// `name` with the description put "Created by `gateway seed`" on screen
		// where a group name belonged.
		const organizations = groups.map((group) => ({
			sub: group.id,
			name: group.description || group.name,
			preferred_username: group.name,
		}));

		const settings = await findSettings(authCondition(locals));
		const stored = settings?.billingOrganization;
		const isStoredValid = !!stored && groups.some((group) => group.name === stored);

		// A stored choice the person can no longer bill is cleared rather than
		// left to fail on their next message: the gateway refuses a group they
		// have left, and a 403 from a chat box explains nothing.
		if (stored && !isStoredValid) {
			logger.info(`Clearing invalid billingOrganization '${stored}' for user ${locals.user._id}`);
			// Only the value found stale: one chosen since the read stays.
			await updateSettings(
				authCondition(locals),
				{ $unset: { billingOrganization: "" }, $set: { updatedAt: new Date() } },
				undefined,
				{ billingOrganization: stored }
			);
		}

		// With no valid stored choice, prefer the gateway's own default and
		// otherwise take the first group — an arbitrary pick, deliberately made
		// here rather than in the gateway.
		//
		// The gateway sets a default only for a user with exactly one group, so
		// somebody in two has none and their first message would be refused with
		// "no billing group is set". An arbitrary choice recorded in a ledger is a
		// billing decision nobody made; the same choice offered in a dropdown is a
		// default they can see and change. So the arbitrariness lives in the
		// interface (ADR 0061).
		const fallback = groups.find((group) => group.is_default)?.name ?? groups[0]?.name;

		return {
			userCanPay: groups.length > 0,
			organizations,
			currentBillingOrg: isStoredValid ? stored : fallback,
			defaultBillingOrg: groups.find((group) => group.is_default)?.name,
		};
	} catch (err) {
		// Re-throw SvelteKit HttpErrors
		if (err && typeof err === "object" && "status" in err) {
			throw err;
		}
		logger.error(err, "Error fetching billable groups:");
		error(500, "Internal server error");
	}
}
