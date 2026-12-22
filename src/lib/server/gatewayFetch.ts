/**
 * One request id on everything Cerea sends the gateway.
 *
 * Cerea makes an id for each incoming request (`requestContext.ts`, in every
 * log line); the gateway makes its own (`x-pystino-request-id` on each
 * response). Sending ours as `x-request-id` lets one line of either side's log
 * be found from the other. Calls made outside a request (a background run, a
 * schedule, a wake) have no context: they use the run's own id when the caller
 * has one (a background task enters its run with `runWithRequestContext`),
 * else a fresh UUID.
 *
 * **One id per call.** The gateway adopts a caller's `x-request-id` (up to 64
 * printable characters) as the ledger id of the usage row it writes, so the
 * header carries `<request id>.<12 hex>`: unique per call, still found by a
 * prefix search for the request's id, at most 51 characters of
 * `[A-Za-z0-9._:-]`. Cerea's own logs keep the plain request id, and a log line
 * about a call records the id that was sent and the one the gateway returned
 * (`pystinoRequestIdOf`).
 *
 * `gatewayFetch` is `fetch` plus that header; an id the caller already set is
 * kept. The few places that cannot call it (the OpenAI SDK takes a `fetch`,
 * the live-transcription socket takes headers) use `gatewayFetchWith` /
 * `gatewayRequestHeaders`. Gateway calls to anything else than the gateway
 * (a direct OCR endpoint, the sandbox, the document service) do not send it.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { getRequestContext } from "#lib/server/requestContext.ts";

export const REQUEST_ID_HEADER = "x-request-id";
export const GATEWAY_REQUEST_ID_HEADER = "x-pystino-request-id";

/** The id for a call made now: the request's, else the fallback, else a fresh UUID. */
export function gatewayRequestId(fallback?: string): string {
	return getRequestContext()?.requestId ?? fallback ?? randomUUID();
}

/** The longest id sent to the gateway (the id, a dot, a 12-character suffix). */
export const CALL_ID_MAX = 51;
const CALL_SUFFIX_LENGTH = 12;

/**
 * `<base>.<12 hex>`: the request id made unique for one call. The base is
 * reduced to `[A-Za-z0-9._:-]` and cut so that the whole stays within
 * {@link CALL_ID_MAX}.
 */
export function perCallRequestId(base: string): string {
	const room = CALL_ID_MAX - CALL_SUFFIX_LENGTH - 1;
	const safe = base.replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, room) || "req";
	return `${safe}.${randomBytes(CALL_SUFFIX_LENGTH / 2).toString("hex")}`;
}

/** The header, as an object to spread into a headers literal or a WebSocket's options. */
export function gatewayRequestHeaders(fallback?: string): Record<string, string> {
	return { [REQUEST_ID_HEADER]: perCallRequestId(gatewayRequestId(fallback)) };
}

/** A Headers, or anything shaped like one (another realm's, a subclass, a polyfill). */
function isHeadersLike(value: unknown): boolean {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const v = value as { forEach?: unknown };
	if (typeof v.forEach === "function" || Symbol.iterator in value) return true;
	const proto = Object.getPrototypeOf(value);
	return proto !== null && proto !== Object.prototype;
}

/**
 * A Request, by shape (an object with `headers` and a string `url`, not a URL):
 * `instanceof Request` misses another realm's or a polyfill's.
 */
function isRequestLike(input: unknown): input is { headers: HeadersInit; url: string } {
	return (
		input !== null &&
		typeof input === "object" &&
		!(input instanceof URL) &&
		"headers" in input &&
		typeof (input as { url?: unknown }).url === "string"
	);
}

/**
 * `init` with `x-request-id` added, unless the caller already set one. A
 * `Request` input's own headers are carried over, because `init.headers`
 * replaces them rather than adding to them.
 */
export function withRequestId(
	init: RequestInit | undefined,
	fallback?: string,
	input?: RequestInfo | URL
): RequestInit {
	const own = init?.headers ?? (isRequestLike(input) ? input.headers : undefined);
	// A plain-object `headers` stays one (callers and specs read it as a record); a
	// Headers or a list of pairs is copied into a Headers.
	// Detected by shape, not `instanceof Headers`: a Headers from another realm or a
	// subclass would otherwise be spread as an object and lose every header.
	if (own === undefined || (!isHeadersLike(own) && !Array.isArray(own))) {
		const record = (own ?? {}) as Record<string, string>;
		const has = Object.keys(record).some((k) => k.toLowerCase() === REQUEST_ID_HEADER);
		return {
			...init,
			headers: has
				? record
				: { ...record, [REQUEST_ID_HEADER]: perCallRequestId(gatewayRequestId(fallback)) },
		};
	}
	const headers = new Headers(own as HeadersInit);
	if (!headers.has(REQUEST_ID_HEADER)) {
		headers.set(REQUEST_ID_HEADER, perCallRequestId(gatewayRequestId(fallback)));
	}
	return { ...init, headers };
}

/**
 * `fetch` (the global one, looked up at call time) with the request id. The
 * `input` may be a Request.
 */
export function gatewayFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
	return gatewayFetchWith(fetch, input, init);
}

/** The same over a `fetch` of the caller's choice (the SDK's, an injected one, SvelteKit's). */
export async function gatewayFetchWith(
	fetchImpl: typeof fetch,
	input: RequestInfo | URL,
	init?: RequestInit
): Promise<Response> {
	const withId = withRequestId(init, undefined, input);
	const response = await fetchImpl(input, withId);
	const sent = new Headers(withId.headers as HeadersInit).get(REQUEST_ID_HEADER);
	if (sent && response && typeof response === "object") sentIds.set(response, sent);
	return response;
}

/** The id each response's call carried, for the log (see `pystinoRequestIdOf`). */
const sentIds = new WeakMap<object, string>();

/**
 * The ids of a call, as log fields: `requestIdSent` (what Cerea sent, when the
 * call went through `gatewayFetch`) and `pystinoRequestId` (what the gateway
 * answered with); each left out when unknown. Spread it into a log line that
 * already exists for the call; it is not a reason to write a new one.
 */
export function pystinoRequestIdOf(response: { headers: Headers } | null | undefined): {
	requestIdSent?: string;
	pystinoRequestId?: string;
} {
	const out: { requestIdSent?: string; pystinoRequestId?: string } = {};
	const sent = response ? sentIds.get(response) : undefined;
	if (sent) out.requestIdSent = sent;
	const id = response?.headers.get(GATEWAY_REQUEST_ID_HEADER);
	if (id) out.pystinoRequestId = id;
	return out;
}
