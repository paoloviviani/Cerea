/**
 * Which accounts this person may bill, for the settings dropdown.
 */
import type { RequestHandler } from "@sveltejs/kit";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { billingAccountsFor } from "#lib/server/billingAccounts.ts";

export const GET: RequestHandler = async ({ locals }) => {
	const { userCanPay, organizations, currentBillingOrg } = await billingAccountsFor(locals);
	return superjsonResponse({ userCanPay, organizations, currentBillingOrg });
};
