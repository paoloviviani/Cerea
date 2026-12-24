/**
 * One entry per public endpoint (ADR 0169, section 2), in the pattern of the code panel's contract
 * (ADR 0165). `apiRoute` (server) reads the entry to check the caller and the input, and the
 * OpenAPI file is generated from the same entries. Shared code: no server imports.
 */
import type { z } from "zod";
import type { ErrorCode } from "./problem.ts";

export type Method = "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";

/** What an endpoint is about, recorded so narrower access levels can be added without a new version. */
export type Area =
	| "server"
	| "account"
	| "conversations"
	| "files"
	| "models"
	| "settings"
	| "connectors"
	| "computers"
	| "agents"
	| "schedules"
	| "projects"
	| "knowledge";

interface EndpointBase {
	/** The OpenAPI `operationId`. */
	name: string;
	method: Method;
	/** Relative to the address Cerea is served from, with `{name}` for path parameters. */
	path: `/api/v3/${string}`;
	area: Area;
	summary: string;
	/** What the summary cannot hold: rules a client must follow. */
	description?: string;
	params?: z.ZodObject;
	query?: z.ZodObject;
	body?: z.ZodType;
	/** `multipart`: the body is `multipart/form-data`, its fields the body schema's; JSON otherwise. */
	bodyType?: "multipart";
	/** A body longer than this is refused, as soon as it declares or reaches that. */
	maxBodyBytes?: number;
	response: z.ZodType;
	/** Success status; 200 when absent. With 204, `response` is `z.undefined()`. */
	status?: 200 | 201 | 202 | 204;
	/** The codes this endpoint answers beyond those its access and input already imply. */
	errors: readonly ErrorCode[];
	/** For a stream: the event kinds and their data. The handler answers the `Response` itself. */
	events?: Readonly<Record<string, z.ZodType>>;
	/** A request with `Prefer: return=minimal` (RFC 7240) is answered 204 with no body. */
	preferMinimal?: true;
	/**
	 * The handler answers its own `Response`, sent without being parsed: only for a body built
	 * once from code, never for anything of a user's. `response` still describes it.
	 */
	ownResponse?: true;
	/**
	 * For a request or an answer that is not JSON (file bytes, tus). The handler reads the body
	 * itself and answers its own `Response`, after the same checks of the caller, the path and the
	 * query. The rest only describes it.
	 */
	raw?: RawExchange;
	/**
	 * Documented only: an OAuth endpoint, whose own handler takes a form body and answers errors
	 * as RFC 6749 does. `apiRoute` does not serve it, so `errors` stays empty.
	 */
	oauth?: true;
}

export interface RawExchange {
	description?: string;
	requestHeaders?: Readonly<Record<string, { description: string; required?: true }>>;
	/** The media type of a body of bytes. */
	requestType?: string;
	/** The media type of a success answer of bytes. */
	responseType?: string;
	responseHeaders?: Readonly<Record<string, string>>;
	/** Other success statuses, each with what it means. */
	alsoStatuses?: Readonly<Record<string, string>>;
}

/**
 * `recentSignIn` has no default on purpose: forgetting it must not compile. A public endpoint has
 * no sign-in to be recent.
 */
export type Endpoint = EndpointBase &
	({ access: "public"; recentSignIn: false } | { access: "user"; recentSignIn: boolean });

/**
 * Whether a query parameter takes several values (`path=a&path=b`), whatever wraps its array.
 * Throws for an array that could not be seen from outside, as only the first value would be read.
 */
export function isList(schema: z.core.$ZodType): boolean {
	const def = (schema as z.core.$ZodTypes)._zod.def;
	if (def.type === "array") return true;
	const hidden =
		(def.type === "pipe" && def.in._zod.def.type === "transform" && isList(def.out)) ||
		(def.type === "union" && def.options.some(isList));
	if (hidden) {
		throw new Error("a list behind z.preprocess or a union is not read as one.");
	}
	if (def.type === "pipe") return isList(def.in);
	return "innerType" in def && isList(def.innerType);
}

export function defineEndpoint<const E extends Endpoint>(entry: E): E {
	for (const [name, schema] of Object.entries(entry.query?.shape ?? {})) {
		try {
			isList(schema as z.core.$ZodType);
		} catch (err) {
			throw new Error(`${entry.name}, ${name}: ${(err as Error).message}`);
		}
	}
	return entry;
}

/** Every code an operation can answer: its own, and those its access and input imply. */
export function errorCodes(entry: Endpoint): ErrorCode[] {
	const codes = new Set<ErrorCode>(entry.errors);
	if (entry.access === "user") {
		// A web session, or an app's token: the request hook refuses that one before the route.
		codes.add("unauthenticated").add("invalid_token").add("reauth_required").add("unavailable");
	}
	// The hook checks a token sent to a public address too.
	if (entry.access === "public") {
		codes.add("invalid_token").add("reauth_required").add("unavailable");
	}
	if (entry.recentSignIn) codes.add("reauth_required");
	if (entry.params || entry.query || entry.body) codes.add("invalid_request");
	if (entry.body) codes.add("unsupported_media_type").add("body_too_large");
	// The request hook refuses a web session's write that names another origin.
	if (entry.method !== "GET") codes.add("forbidden_origin");
	codes.add("internal").add("gateway_unavailable");
	return [...codes];
}

/** The SvelteKit route id serving an entry: `{id}` becomes `[id]`. */
export function routeIdOf(entry: Pick<Endpoint, "path">): string {
	return entry.path.replace(/\{([^}]+)\}/g, "[$1]");
}
