/**
 * `codeRoute(entry, handler)`: the one wrapper every code panel route goes through (ADR 0165).
 *
 * It runs the gates that every `/api/v2/code/v1/...` request met, in the order it met them:
 * sign-in and the panel's switches (`requireCodeAgents`), a JSON content type on a POST, and the
 * caller's own paired device (`?device=`). It then hands the handler a context that parses the
 * rest of the request with the entry's schemas, at the moment the handler asks: a route's gates
 * (the deployment switch, the machine's policy, a capability) sit between those parses, and the
 * order of its refusals is part of what the browser sees.
 *
 * What the panel deliberately does NOT offer, and why:
 * - any timeline stream: the SSE bridge (`agents/[id]/stream`) owns the subscription and calls
 *   `session.sync`/events directly;
 * - any pairing/enroll hook: pairing happens on connect (`machines.ts`), and confirm/reject/revoke
 *   live in `devices/+server.ts`;
 * - everything else a machine can do beyond one backend's sessions (workspace roots outside policy,
 *   raw backend config): the panel drives sessions, not machines.
 * Each route maps to exactly one typed op (`MachineLink`, spec §6), the browser never talks to the
 * machine directly, and every call is scoped to a device row owned by `locals.user` and
 * `status: "paired"` (`getPairedDevice`).
 *
 * The handler returns a `Response`, or a value that is written as the superjson answer. In tests
 * and development builds the value is checked against the entry's response schema; a production
 * answer is never checked.
 */
import { error, type RequestEvent, type RequestHandler } from "@sveltejs/kit";
import type { z } from "zod";
import type { CodeEndpoint } from "#lib/codeContract.ts";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { getPairedDevice, requireCodeAgents } from "#lib/server/codeDevices.ts";
import { MachineLink } from "#lib/server/code/machines.ts";
import { logger } from "#lib/server/logger.ts";
import type { CodeDevice } from "#lib/types/CodeAgent.ts";
import { readJson, requireJsonBody } from "./http.ts";

type Output<T> = T extends z.ZodType ? z.output<T> : never;

export interface CodeContext<E extends CodeEndpoint> {
	event: RequestEvent;
	device: CodeDevice;
	deviceId: string;
	link: MachineLink;
	/** The path parameters, decoded. */
	params: z.output<E["params"]>;
	/** The query, parsed now: all of it, or the named keys only. A failure is a 400 with the
	 * message the entry's schema carries. */
	query(): Output<E["query"]>;
	query<K extends keyof Output<E["query"]>>(keys: readonly K[]): Pick<Output<E["query"]>, K>;
	/** The JSON body, parsed now. A body that fails is a 400 with the entry's own message. */
	body(): Promise<Output<E["body"]>>;
	/** A superjson answer (checked against the entry's response schema in tests and dev builds). */
	json(data: z.output<E["response"]>, init?: ResponseInit): Response;
}

const CHECK_RESPONSES = import.meta.env.DEV;

function check<E extends CodeEndpoint>(entry: E, data: unknown): void {
	if (!CHECK_RESPONSES) return;
	const parsed = entry.response.safeParse(data);
	if (!parsed.success) {
		logger.error(
			{ endpoint: entry.name, issues: parsed.error.issues },
			"code: response off contract"
		);
		throw new Error(
			`The ${entry.name} answer does not match its contract: ${parsed.error.issues
				.map((issue) => `${issue.path.join(".")}: ${issue.message}`)
				.join("; ")}`
		);
	}
}

const CODE_ROUTE = Symbol.for("cerea.codeRoute");

/** Whether a route file's export is a `codeRoute` handler (see `route-wrapping.spec.ts`). */
export function isCodeRoute(handler: unknown): boolean {
	return typeof handler === "function" && (handler as { [CODE_ROUTE]?: true })[CODE_ROUTE] === true;
}

export function codeRoute<E extends CodeEndpoint>(
	entry: E,
	handler: (ctx: CodeContext<E>) => Promise<Response | z.output<E["response"]>>
): RequestHandler {
	const route: RequestHandler = async (event) => {
		await requireCodeAgents(event.locals);
		// A chunk is raw bytes; every other POST here is JSON.
		if (entry.method === "POST" && !entry.raw) requireJsonBody(event.request);
		// A path parameter of a shape the panel never offers is a path it does not offer.
		const params = entry.params.safeParse(event.params);
		if (!params.success) error(404, "Not available through this endpoint.");
		const device = await getPairedDevice(event.locals, event.url.searchParams.get("device"));
		const deviceId = device._id.toString();

		const ctx: CodeContext<E> = {
			event,
			device,
			deviceId,
			link: new MachineLink(deviceId),
			params: params.data,
			query(keys?: readonly PropertyKey[]) {
				const shape = (entry.query as unknown as z.ZodObject).shape;
				const names = (keys as string[] | undefined) ?? Object.keys(shape);
				const raw = Object.fromEntries(
					names.map((name) => [name, event.url.searchParams.get(name) ?? undefined])
				);
				const schema = keys
					? (entry.query as unknown as z.ZodObject).pick(
							Object.fromEntries(names.map((name) => [name, true])) as never
						)
					: entry.query;
				const parsed = schema.safeParse(raw);
				if (!parsed.success) error(400, parsed.error.issues[0]?.message ?? "Bad request.");
				return parsed.data;
			},
			async body() {
				if (!entry.body) throw new Error(`${entry.name} takes no body.`);
				const raw = await readJson(event.request);
				const parsed = entry.body.safeParse(
					entry.bodyDefault !== undefined ? (raw ?? entry.bodyDefault) : raw
				);
				if (!parsed.success) error(400, entry.bodyError);
				return parsed.data as Output<E["body"]>;
			},
			json(data, init) {
				if (!init?.status || init.status < 300) check(entry, data);
				return superjsonResponse(data, init);
			},
		} as CodeContext<E>;

		const result = await handler(ctx);
		if (result instanceof Response) return result;
		check(entry, result);
		return superjsonResponse(result);
	};
	return Object.assign(route, { [CODE_ROUTE]: true as const });
}

/** What a route file answers for a method it does not serve: what the forwarder always answered.
 * `GET`, `POST` and `DELETE` (and `HEAD`, which SvelteKit sends to GET) are met by the panel's
 * gates first and then refused as a path it does not offer: 404 rather than 403, because "forbidden"
 * would imply it might with other credentials. Any other method is SvelteKit's own 405. */
export const codeFallback: RequestHandler = async (event) => {
	const method = event.request.method;
	if (method !== "GET" && method !== "POST" && method !== "DELETE" && method !== "HEAD") {
		return new Response(`${method} method not allowed`, {
			status: 405,
			headers: { allow: "GET, POST, DELETE, HEAD" },
		});
	}
	await requireCodeAgents(event.locals);
	if (method === "POST") requireJsonBody(event.request);
	error(404, "Not available through this endpoint.");
};
