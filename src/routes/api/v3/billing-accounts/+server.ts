import { listBillingAccountsEndpoint } from "#lib/api/v3/billing.ts";
import { pageOfArray } from "#lib/server/api/v3/arrayPage.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { billingAccountsFor } from "#lib/server/billingAccounts.ts";

export const GET = apiRoute(listBillingAccountsEndpoint, async ({ locals, query }) => {
	// Without a gateway token there is nothing to choose, and no sign-in to refuse.
	const { organizations, currentBillingOrg, defaultBillingOrg } =
		locals.user && locals.token
			? await billingAccountsFor(locals)
			: { organizations: [], currentBillingOrg: undefined, defaultBillingOrg: undefined };
	const accounts = organizations.map((org) => ({
		id: org.preferred_username,
		name: org.name,
		isDefault: org.preferred_username === defaultBillingOrg,
		current: org.preferred_username === currentBillingOrg,
	}));
	return pageOfArray("billing-accounts", accounts, (account) => account.id, query);
});

export const fallback = apiMethodNotAllowed;
