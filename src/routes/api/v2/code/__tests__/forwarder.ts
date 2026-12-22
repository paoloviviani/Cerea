/**
 * Path-to-handler routing for the code panel's forwarder routes, for specs.
 *
 * `testRequest` stubs the router: it calls one handler with the params the spec supplies. The
 * forwarder's paths (`/api/v2/code/v1/...`) were once served by one catch-all handler and are now
 * a route per resource, so a spec that says "GET this path" needs the router's answer to "which
 * file serves it". This resolves a path the way SvelteKit does (a static segment beats a
 * parameter with a matcher, which beats a plain parameter, which beats a rest parameter), reading
 * the route files themselves, and runs the exported method the way SvelteKit's endpoint renderer
 * does (the method, else `fallback`; HEAD falls back to GET; else 405).
 *
 * The ranking here is a port, not Kit's: `routes-characterisation.spec.ts` resolves every path the
 * panel serves (and the refused ones) through Kit's own route parsing, ordering and matching and
 * fails if this harness disagrees.
 *
 * `GET`, `POST` and `DELETE` are drop-in handlers: they read the path from the event's URL, so a
 * spec passes them to `testRequest` as it passed the catch-all's, whatever `params` it gives.
 */
import type { RequestEvent, RequestHandler } from "@sveltejs/kit";
import { isCodeId, isSha256 } from "#lib/codeContract.ts";

type Mod = Record<string, unknown>;

const modules = import.meta.glob(["../v1/**/+server.ts", "../*/+server.ts"], {
	eager: true,
}) as Record<string, Mod>;

const MATCHERS: Record<string, (value: string) => boolean> = {
	codeId: isCodeId,
	sha256: isSha256,
};

type Segment =
	| { kind: "static"; value: string }
	| { kind: "param"; name: string; matcher?: string }
	| { kind: "rest"; name: string; matcher?: string };

interface Route {
	/** The route file, relative to `api/v2/code/`, e.g. `v1/agents/[id]/+server.ts`. */
	file: string;
	segments: Segment[];
	mod: Mod;
}

function parseSegment(raw: string): Segment {
	const rest = /^\[\.\.\.([^\]=]+)(?:=([^\]]+))?\]$/.exec(raw);
	if (rest) return { kind: "rest", name: rest[1], matcher: rest[2] };
	const param = /^\[([^\]=]+)(?:=([^\]]+))?\]$/.exec(raw);
	if (param) return { kind: "param", name: param[1], matcher: param[2] };
	return { kind: "static", value: raw };
}

/** Every route file the forwarder is served from: the per-resource files under `v1/` and the
 * catch-all that refuses everything else. */
export const routes: Route[] = Object.entries(modules)
	.map(([key, mod]) => ({ key, mod }))
	.filter(({ key }) => key.includes("/v1/") || key.includes("[...path]"))
	.map(({ key, mod }) => {
		const file = key.replace(/^\.\.\//, "");
		const dir = file.replace(/\/?\+server\.ts$/, "");
		return { file, segments: dir ? dir.split("/").map(parseSegment) : [], mod };
	});

interface Match {
	route: Route;
	params: Record<string, string>;
}

function matchSegments(
	segments: Segment[],
	parts: string[],
	params: Record<string, string>
): Record<string, string> | null {
	const [head, ...tail] = segments;
	if (!head) return parts.length === 0 ? params : null;
	if (head.kind === "static") {
		if (parts[0] === undefined || safeDecodeUri(parts[0]) !== head.value) return null;
		return matchSegments(tail, parts.slice(1), params);
	}
	if (head.kind === "param") {
		if (!parts[0]) return null;
		const value = safeDecode(parts[0]);
		if (value === null) return null;
		if (head.matcher && !MATCHERS[head.matcher](value)) return null;
		return matchSegments(tail, parts.slice(1), { ...params, [head.name]: value });
	}
	// A rest parameter takes the shortest run that lets the rest of the route match.
	for (let take = 0; take <= parts.length; take += 1) {
		const value = safeDecode(parts.slice(0, take).join("/"));
		if (value === null) continue;
		if (head.matcher && !MATCHERS[head.matcher](value)) continue;
		const found = matchSegments(tail, parts.slice(take), { ...params, [head.name]: value });
		if (found) return found;
	}
	return null;
}

function safeDecode(value: string): string | null {
	try {
		return decodeURIComponent(value);
	} catch {
		return null;
	}
}

function safeDecodeUri(value: string): string {
	try {
		return decodeURI(value);
	} catch {
		return value;
	}
}

const RANK = { static: 3, param: 2, rest: 0 } as const;

function specificity(segment: Segment | undefined): number {
	if (!segment) return -1;
	if (segment.kind === "param" && segment.matcher) return 2.5;
	return RANK[segment.kind];
}

/** SvelteKit's order, first differing segment first. */
function compare(a: Route, b: Route): number {
	const length = Math.max(a.segments.length, b.segments.length);
	for (let i = 0; i < length; i += 1) {
		const diff = specificity(b.segments[i]) - specificity(a.segments[i]);
		if (diff !== 0) return diff;
	}
	return 0;
}

/** The route SvelteKit would serve for a path under `/api/v2/code/`, with its params. */
export function resolve(pathname: string): Match | null {
	const rest = pathname.replace(/^\/api\/v2\/code\/?/, "").replace(/\/$/, "");
	const parts = rest === "" ? [] : rest.split("/");
	const matches: Match[] = [];
	for (const route of routes) {
		const params = matchSegments(route.segments, parts, {});
		if (params) matches.push({ route, params });
	}
	matches.sort((a, b) => compare(a.route, b.route));
	return matches[0] ?? null;
}

/** The methods a route file answers itself (not through `fallback`). */
export function methodsOf(mod: Mod): string[] {
	return ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"].filter(
		(method) => typeof mod[method] === "function"
	);
}

function methodNotAllowed(mod: Mod, method: string): Response {
	const allowed = methodsOf(mod);
	if (allowed.includes("GET") && !allowed.includes("HEAD")) allowed.push("HEAD");
	return new Response(`${method} method not allowed`, {
		status: 405,
		headers: { allow: allowed.join(", ") },
	});
}

/** Run an event through the router and the endpoint renderer's choice of handler. */
export async function dispatch(event: RequestEvent): Promise<Response> {
	const method = event.request.method;
	const match = resolve(event.url.pathname);
	if (!match) return new Response("Not found", { status: 404 });
	// Kit's `respond` normalises the trailing slash (`trailingSlash: "never"`, the endpoint default)
	// once a route has matched and before hooks or the handler run: a 308 to the path without it.
	const { pathname } = event.url;
	if (pathname !== "/" && pathname.endsWith("/")) {
		return new Response(undefined, {
			status: 308,
			headers: {
				"x-sveltekit-normalize": "1",
				location: pathname.slice(0, -1) + event.url.search,
			},
		});
	}
	const { mod } = match.route;
	let handler = (mod[method] ?? mod.fallback) as RequestHandler | undefined;
	if (method === "HEAD" && !mod.HEAD && mod.GET) handler = mod.GET as RequestHandler;
	if (!handler) return methodNotAllowed(mod, method);
	return handler({ ...event, params: match.params } as RequestEvent);
}

export const GET: RequestHandler = dispatch;
export const POST: RequestHandler = dispatch;
export const DELETE: RequestHandler = dispatch;
export const PATCH: RequestHandler = dispatch;
export const PUT: RequestHandler = dispatch;
