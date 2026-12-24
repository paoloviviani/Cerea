/** For specs only: the three kinds of caller of an account endpoint, through the real hook. */
import type { RequestHandler } from "@sveltejs/kit";
import { signIn } from "#lib/server/appSignIn/testSignIn.ts";
import { testRequest, TEST_ORIGIN } from "#lib/server/__tests__/testRequest.ts";
import { createTestUser } from "#lib/server/api/__tests__/testHelpers.ts";

export interface CallOptions {
	method?: string;
	params?: Record<string, string>;
	/** Sent as JSON, or as it is when it is form data or a blob. */
	body?: unknown;
	headers?: Record<string, string>;
	/** What the handler sees beyond what the hook found. */
	locals?: Partial<App.Locals>;
	/** Aborting it is the caller giving the request up. */
	signal?: AbortSignal;
}

/** A user with a web cookie and an app's token, and a way to call a route as either or neither. */
export async function testCaller() {
	const { user, cookie, locals } = await createTestUser();
	const { accessToken } = await signIn(user._id);

	const call =
		(headers: Record<string, string>) =>
		(
			handler: RequestHandler,
			path: string,
			{ method, params, body, locals, signal, ...extra }: CallOptions = {}
		) =>
			testRequest(handler, {
				path,
				method,
				params,
				locals,
				signal,
				routeId: routeIdFor(path, params) as never,
				headers: {
					...headers,
					...(body === undefined || body instanceof FormData || body instanceof Blob
						? {}
						: { "content-type": "application/json" }),
					...extra.headers,
				},
				...(body === undefined
					? {}
					: {
							body: body instanceof FormData || body instanceof Blob ? body : JSON.stringify(body),
						}),
			});

	return {
		user,
		locals,
		app: call({ authorization: `Bearer ${accessToken}` }),
		web: call({ cookie, origin: TEST_ORIGIN }),
		signedOut: call({}),
		/** For a request that sends the cookie with other headers than a page does. */
		cookie,
	};
}

/** The route id the router would give: each parameter's value back to its name. */
function routeIdFor(path: string, params: Record<string, string> = {}) {
	let id = path.split("?")[0];
	for (const [name, value] of Object.entries(params)) {
		id = id.replace(encodeURIComponent(value), `[${name}]`);
	}
	return id;
}
