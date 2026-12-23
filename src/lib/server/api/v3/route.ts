/**
 * `apiRoute(entry, handler)`: the one wrapper every `/api/v3` route goes through (ADR 0169,
 * section 2), in the pattern of `codeRoute` (ADR 0165).
 *
 * In order: the caller (access, then a recent sign-in where the entry asks for one), the content
 * type, the path and query against the entry's schemas, the route's own `before` checks, and only
 * then the body, read up to the entry's limit. The handler returns a value,
 * which is sent as plain JSON with only the fields of the entry's response schema, or, for a
 * stream, an `ownResponse` or a `raw` entry, its own `Response`. Every failure is a problem document.
 */
import { isRedirect, type RequestEvent, type RequestHandler } from "@sveltejs/kit";
import type { z } from "zod";
import { CONTRACT_MISMATCH } from "#lib/api/v3/problem.ts";
import { errorCodes, isList, routeIdOf, type Endpoint } from "#lib/api/v3/define.ts";
import { ENDPOINTS } from "#lib/api/v3/registry.ts";
import { loginEnabled } from "#lib/server/auth.ts";
import { authTimeFresh, STEP_UP_WINDOW_MS } from "#lib/server/code/stepUp.ts";
import { logger } from "#lib/server/logger.ts";
import { wellFormedJson } from "#lib/server/wellFormedJson.ts";
import { ApiProblem, problemResponse, toProblem } from "./problem.ts";

type Output<T> = T extends z.ZodType ? z.output<T> : Record<string, never>;

/** A response value may hold a `Date` where the contract says string: it is sent as ISO 8601. */
type WithDates<T> = T extends string
	? T | Date
	: T extends object
		? { [K in keyof T]: WithDates<T[K]> }
		: T;

export interface ApiContext<E extends Endpoint> {
	event: RequestEvent;
	locals: App.Locals;
	params: Output<E["params"]>;
	query: Output<E["query"]>;
	body: Output<E["body"]>;
	/** Headers to add to the answer, `Cache-Control` included. */
	headers: Headers;
	/** The caller asked for no answer, and the entry allows it: skip building one. */
	minimal: boolean;
}

export type Result<E extends Endpoint> = E extends
	{ events: object } | { ownResponse: true } | { raw: object }
	? Response
	: WithDates<z.input<E["response"]>> | (E extends { preferMinimal: true } ? undefined : never);

/** Whether `Prefer` asks for `return=minimal`. Of a preference given twice, the first counts. */
function prefersMinimal(request: Request): boolean {
	const given = (request.headers.get("prefer") ?? "")
		.split(",")
		.map((preference) =>
			preference
				.split(";")[0]
				.split("=")
				.map((part) => part.trim())
		)
		.find(([name]) => name.toLowerCase() === "return");
	return given?.[1]?.replace(/^"(.*)"$/, "$1") === "minimal";
}

const invalid = (where: string, error: z.ZodError) =>
	new ApiProblem("invalid_request", CONTRACT_MISMATCH, {
		fields: [...new Set(error.issues.map((issue) => [where, ...issue.path].join(".")))],
	});

/** A web session counts as a user where the instance has no sign-in; an app's token never does. */
function hasIdentity(locals: App.Locals): boolean {
	if (locals.user) return true;
	return !loginEnabled && !locals.appSignIn && Boolean(locals.sessionId);
}

function checkCaller(entry: Endpoint, locals: App.Locals): void {
	if (entry.access === "public") return;
	if (!hasIdentity(locals)) throw new ApiProblem("unauthenticated", "Sign in to continue.");
	if (!entry.recentSignIn) return;
	// Without a login there is no sign-in to be too old: asking to sign in again would mislead.
	if (!locals.user) throw new ApiProblem("unauthenticated", "Sign in to continue.");
	requireRecentSignIn(locals);
}

/** Also for a route where only some requests need it, which its entry declares in `errors`. */
export function requireRecentSignIn(locals: App.Locals): void {
	if (!authTimeFresh(locals.authTime)) {
		const maxAge = STEP_UP_WINDOW_MS / 1000;
		throw new ApiProblem("reauth_required", "Your sign-in is too old for this. Sign in again.", {
			headers: {
				"www-authenticate": `Bearer error="insufficient_user_authentication", error_description="A more recent sign-in is required", max_age="${maxAge}"`,
			},
		});
	}
}

/**
 * The request with its body read, refused as soon as it passes `max` bytes: a `Content-Length`
 * can be missing, so the bytes are counted.
 */
async function bounded(request: Request, max: number): Promise<Request | Response> {
	const chunks: Uint8Array[] = [];
	let length = 0;
	const reader = request.body?.getReader();
	while (reader) {
		const { done, value } = await reader.read();
		if (done) break;
		length += value.byteLength;
		if (length > max) {
			await reader.cancel();
			throw new ApiProblem("body_too_large", "The request is too large.");
		}
		chunks.push(value);
	}
	return new Response(new Blob(chunks as BlobPart[]), {
		headers: { "content-type": request.headers.get("content-type") ?? "" },
	});
}

/** A route's own refusals that need no body: a feature that is off, a missing token, a limit. */
export type Before = (event: RequestEvent) => void | Promise<void>;

async function readInput(entry: Endpoint, event: RequestEvent, before?: Before) {
	const { request, url } = event;
	let bodyInput: unknown;
	if (entry.body) {
		const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
		const expected = entry.bodyType === "multipart" ? "multipart/form-data" : "application/json";
		if (type !== expected) {
			throw new ApiProblem("unsupported_media_type", `Send the body as ${expected}.`);
		}
		if (Number(request.headers.get("content-length") ?? 0) > (entry.maxBodyBytes ?? Infinity)) {
			throw new ApiProblem("body_too_large", "The request is too large.");
		}
	}

	const params = entry.params?.safeParse(event.params);
	if (params && !params.success) throw invalid("params", params.error);

	const query = entry.query?.safeParse(
		Object.fromEntries(
			Object.entries(entry.query.shape).flatMap(([name, schema]) => {
				// A list takes every value given; anything else the first, as before.
				const values = url.searchParams.getAll(name);
				if (!values.length) return [];
				return [[name, isList(schema) ? values : values[0]]];
			})
		)
	);
	if (query && !query.success) throw invalid("query", query.error);

	await before?.(event);

	if (entry.body) {
		try {
			const source = entry.maxBodyBytes ? await bounded(request, entry.maxBodyBytes) : request;
			bodyInput =
				entry.bodyType === "multipart"
					? Object.fromEntries(await source.formData())
					: await source.json();
		} catch (thrown) {
			if (thrown instanceof ApiProblem) throw thrown;
			// SvelteKit's own size limit surfaces here, with its status.
			if (typeof (thrown as { status?: unknown }).status === "number") {
				throw new ApiProblem("body_too_large", "The request is too large.");
			}
			const what = entry.bodyType === "multipart" ? "multipart/form-data" : "valid JSON";
			throw new ApiProblem("invalid_request", `The body is not ${what}.`, { fields: ["body"] });
		}
	}
	const body = entry.body?.safeParse(bodyInput);
	if (body && !body.success) throw invalid("body", body.error);

	return { params: params?.data ?? {}, query: query?.data ?? {}, body: body?.data ?? {} };
}

/**
 * The wire form of a result, parsed with the response schema, which drops every field it does not
 * name. Done in every environment: it costs little beside the work that made the data, and it is
 * what keeps an internal field from leaving. A mismatch is logged by field path only, never
 * content, and answered with a 500 instead of unchecked data.
 */
function serialize(entry: Endpoint, data: unknown): string {
	const parsed = entry.response.safeParse(JSON.parse(JSON.stringify(data) ?? "null"));
	if (!parsed.success) {
		const issues = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.code}`);
		logger.error({ endpoint: entry.name, issues }, "api: response off contract");
		throw new ApiProblem("internal", "Something went wrong.");
	}
	return wellFormedJson(JSON.stringify(parsed.data));
}

/**
 * In tests only: a handler that answers a code its entry does not declare fails, so that the
 * published list is held to what is really answered.
 */
function declared(entry: Endpoint, thrown: unknown): unknown {
	if (import.meta.env.MODE !== "test" || isRedirect(thrown)) return thrown;
	const { code } = toProblem(thrown);
	if (errorCodes(entry).includes(code)) return thrown;
	return new ApiProblem("internal", `${entry.name} does not declare ${code}.`);
}

const API_ROUTE = Symbol.for("cerea.apiRoute");
const BEFORE = Symbol.for("cerea.apiRouteBefore");

/** The entry an exported handler was made from, or undefined for a raw handler. */
export function apiRouteEntry(handler: unknown): Endpoint | undefined {
	return typeof handler === "function"
		? (handler as { [API_ROUTE]?: Endpoint })[API_ROUTE]
		: undefined;
}

/** The `before` an exported handler was made with. */
export function apiRouteBefore(handler: unknown): Before | undefined {
	return typeof handler === "function" ? (handler as { [BEFORE]?: Before })[BEFORE] : undefined;
}

export function apiRoute<E extends Endpoint>(
	entry: E,
	handler: (ctx: ApiContext<E>) => Result<E> | Promise<Result<E>>,
	{ before }: { before?: Before } = {}
): RequestHandler {
	const route: RequestHandler = async (event) => {
		try {
			checkCaller(entry, event.locals);
			const input = await readInput(entry, event, before);
			const headers = new Headers();
			const minimal = Boolean(entry.preferMinimal) && prefersMinimal(event.request);
			let result: unknown;
			try {
				result = await handler({
					event,
					locals: event.locals,
					headers,
					minimal,
					...input,
				} as ApiContext<E>);
			} catch (thrown) {
				throw declared(entry, thrown);
			}

			const status = entry.status ?? 200;
			let response: Response;
			if (entry.events || entry.ownResponse || entry.raw) {
				if (!(result instanceof Response)) {
					throw new Error(`${entry.name} must answer a Response.`);
				}
				response = result;
			} else if (status === 204) {
				response = new Response(null, { status });
			} else if (minimal) {
				response = new Response(null, {
					status: 204,
					headers: { "preference-applied": "return=minimal" },
				});
			} else {
				response = new Response(serialize(entry, result), {
					status,
					headers: { "content-type": "application/json" },
				});
			}
			for (const [name, value] of headers) response.headers.set(name, value);
			if (!response.headers.has("cache-control")) {
				response.headers.set("cache-control", "no-store");
			}
			return response;
		} catch (thrown) {
			if (isRedirect(thrown)) throw thrown;
			return problemResponse(toProblem(thrown));
		}
	};
	return Object.assign(route, { [API_ROUTE]: entry, [BEFORE]: before });
}

/**
 * The `fallback` of every v3 route file: a method the route does not serve is a 405 naming the
 * ones it does.
 */
export const apiMethodNotAllowed: RequestHandler = ({ route }) => {
	const allowed: string[] = ENDPOINTS.filter((entry) => routeIdOf(entry) === route.id).map(
		(entry) => entry.method
	);
	if (allowed.includes("GET") && !allowed.includes("HEAD")) allowed.push("HEAD");
	return problemResponse(
		new ApiProblem("method_not_allowed", "This address does not answer that method.", {
			headers: { allow: allowed.join(", ") },
		})
	);
};

/** The `fallback` of the catch-all route: any other path under `/api/v3`. */
export const apiNotFound: RequestHandler = () =>
	problemResponse(new ApiProblem("not_found", "There is nothing at this address."));
