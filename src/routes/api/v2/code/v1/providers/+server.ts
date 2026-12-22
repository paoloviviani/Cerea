import { providersList } from "#lib/codeContract.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

export const GET = codeRoute(providersList, async ({ device }) => {
	const expired = device.credentialState === "expired";
	return {
		providers: device.backends.map((backend) => ({
			id: backend.id,
			available: true,
			enrollmentExpired: expired,
		})),
	};
});

export const fallback = codeFallback;
