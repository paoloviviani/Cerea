/** What the panel's client modules share: the request helpers and the error they throw. */

import superjson from "superjson";
import { base } from "#lib/utils/base.ts";
import { flagCodeReauth } from "#lib/stores/codeReauth.svelte.ts";
import { type CodeEndpoint, type CodeInput, type CodeResponse } from "#lib/codeContract.ts";

export class CodeApiError extends Error {
	constructor(
		message: string,
		readonly status: number,
		/** The API's error code, where the answer had one. */
		readonly code?: string
	) {
		super(message);
		this.name = "CodeApiError";
	}
}

/** Whether a 401's body is the /code guard's `reauth_required` (a superjson
 * body, like every other answer from these routes). */
function isReauthBody(text: string): boolean {
	try {
		return (superjson.parse(text) as { code?: string } | null)?.code === "reauth_required";
	} catch {
		return false;
	}
}

export async function unwrap<T>(response: Response): Promise<T> {
	const text = await response.text();
	// The sign-in is too old for /code: flip the shared flag so the whole panel
	// drops what it holds and shows the one card, whichever call noticed first.
	if (response.status === 401 && isReauthBody(text)) {
		flagCodeReauth();
		throw new CodeApiError("Your sign-in is older than 7 days. Sign in again.", 401);
	}
	if (!response.ok) {
		let message = text || `The request failed with status ${response.status}.`;
		try {
			const parsed = JSON.parse(text) as { message?: string; error?: { message?: string } };
			message = parsed.message ?? parsed.error?.message ?? message;
		} catch {
			/* not JSON — the raw text is the best available */
		}
		throw new CodeApiError(message, response.status);
	}
	return (text ? superjson.parse<T>(text) : null) as T;
}

export const root = () => `${base}/api/v2/code`;

// -- the contract's client (ADR 0165) -------------------------------------------------------------
//
// Every `/v1/` call below is `call(entry, input)`: the path, the query and the body are the
// contract entry's (`#lib/codeContract.ts`), so a route that changes its shape fails type checking
// here as well as in its own file. `request` answers the `Response` for the few callers that read
// a status themselves (a save's 409, a commit's refused hook); `urlFor` is the URL of an answer
// that is bytes (a download, an image) and is used as a link.

type CallInput<E extends CodeEndpoint> =
	// eslint-disable-next-line @typescript-eslint/no-empty-object-type
	({} extends CodeInput<E>["params"]
		? { params?: undefined }
		: { params: CodeInput<E>["params"] }) & {
		query: CodeInput<E>["query"];
	} & (E["body"] extends undefined ? { body?: undefined } : { body: CodeInput<E>["body"] });

interface CallOptions {
	signal?: AbortSignal;
	/** The raw bytes of an upload chunk. */
	bytes?: Blob;
}

/** The URL of an endpoint for these inputs, under this app's base. */
export function urlFor<E extends CodeEndpoint>(entry: E, input: CallInput<E>): string {
	const query = new URLSearchParams();
	for (const [key, value] of Object.entries(input.query as Record<string, unknown>)) {
		if (value !== undefined && value !== null) query.append(key, String(value));
	}
	return `${root()}/${entry.path((input.params ?? {}) as never)}?${query}`;
}

/** Send the request and answer the response, whatever its status. */
export function request<E extends CodeEndpoint>(
	entry: E,
	input: CallInput<E>,
	options: CallOptions = {}
): Promise<Response> {
	const url = urlFor(entry, input);
	if (entry.method === "GET")
		return options.signal ? fetch(url, { signal: options.signal }) : fetch(url);
	const init: RequestInit = { method: entry.method };
	if (entry.method === "POST") {
		init.headers = {
			"content-type": entry.raw ? "application/octet-stream" : "application/json",
		};
		if (entry.raw) init.body = options.bytes;
		else if (input.body !== undefined) init.body = JSON.stringify(input.body);
	}
	if (options.signal) init.signal = options.signal;
	return fetch(url, init);
}

/** In a development build the answer is checked against the contract and a mismatch is logged;
 * tests check every route's answer on the server, and a production build never checks. */
const CHECK_RESPONSES = import.meta.env.DEV && import.meta.env.MODE !== "test";

export async function call<E extends CodeEndpoint>(
	entry: E,
	input: CallInput<E>,
	options?: CallOptions
): Promise<CodeResponse<E>> {
	const data = await unwrap<CodeResponse<E>>(await request(entry, input, options));
	if (CHECK_RESPONSES) {
		const checked = entry.response.safeParse(data);
		if (!checked.success) {
			console.error(
				`The ${entry.name} answer is not what its contract says.`,
				checked.error.issues
			);
		}
	}
	return data;
}
