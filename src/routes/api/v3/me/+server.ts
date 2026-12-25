import { meEndpoint } from "#lib/api/v3/me.ts";
import { appConfig } from "#lib/server/appConfig.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { apiFeatures, apiLimits, apiWebPages } from "#lib/server/api/v3/me.ts";
import { authTimeFresh, freshUntil } from "#lib/server/code/stepUp.ts";
import { APP_VERSION } from "#lib/utils/appVersion.ts";

export const GET = apiRoute(meEndpoint, async ({ event, locals }) => {
	const user = locals.user;
	const app = locals.appSignIn;
	return {
		user: user
			? {
					id: user._id.toString(),
					username: user.username ?? null,
					name: user.name,
					email: user.email ?? null,
					avatarUrl: user.avatarUrl ?? null,
				}
			: null,
		recentSignInUntil:
			locals.authTime && authTimeFresh(locals.authTime) ? freshUntil(locals.authTime) : null,
		version: APP_VERSION,
		client: {
			kind: app ? ("app" as const) : ("web" as const),
			appName: app?.appName ?? null,
			deviceName: app?.deviceName ?? null,
		},
		limits: apiLimits(),
		caveat: appConfig.PUBLIC_CAVEAT || null,
		features: await apiFeatures(locals),
		webPages: await apiWebPages(locals, event.url.origin),
	};
});

export const fallback = apiMethodNotAllowed;
