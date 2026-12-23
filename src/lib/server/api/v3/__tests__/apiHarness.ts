/** For the specs of the conversation endpoints: requests through the real hook, and SSE reading. */
import { ObjectId } from "mongodb";
import type { RequestEvent, RequestHandler } from "@sveltejs/kit";
import { collections } from "#lib/server/database.ts";
import { testRequest, TEST_ORIGIN } from "#lib/server/__tests__/testRequest.ts";
import { createTestUser, type TestUser } from "#lib/server/api/__tests__/testHelpers.ts";
import { signIn } from "#lib/server/appSignIn/testSignIn.ts";
import { apiRouteEntry } from "../route.ts";

export type Caller = "signedOut" | TestUser | { cookie: string } | { token: string };

export async function appToken(user: TestUser): Promise<{ token: string }> {
	// Bounded: made without a background grant, so no gateway is asked.
	const tokens = await signIn(user.user._id, { boundUntil: new Date(Date.now() + 3_600_000) });
	return { token: tokens.accessToken };
}

export async function call(
	handler: RequestHandler,
	as: Caller,
	options: { params?: Record<string, string>; query?: string; body?: unknown } = {}
) {
	const entry = apiRouteEntry(handler);
	if (!entry) throw new Error("not an apiRoute handler");
	const params = options.params ?? {};
	const path = entry.path.replace(/\{(\w+)\}/g, (_, name) => params[name]);
	const headers: Record<string, string> =
		as === "signedOut"
			? { origin: TEST_ORIGIN }
			: "token" in as
				? { authorization: `Bearer ${as.token}` }
				: { cookie: as.cookie, origin: TEST_ORIGIN };
	if (options.body !== undefined) headers["content-type"] = "application/json";
	const res = await testRequest(handler, {
		path: `${path}${options.query ? `?${options.query}` : ""}`,
		method: entry.method,
		routeId: entry.path.replace(/\{(\w+)\}/g, "[$1]") as RequestEvent["route"]["id"],
		params,
		headers,
		...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
	});
	const text = res.headers.get("content-type")?.includes("event-stream") ? "" : await res.text();
	return { status: res.status, body: text ? JSON.parse(text) : undefined, res };
}

export async function twoUsers() {
	return { owner: await createTestUser(), stranger: await createTestUser() };
}

const at = new Date("2026-01-01T00:00:00Z");
export const message = (id: string, from: string, content: string, extra: object = {}) => ({
	id,
	from,
	content,
	createdAt: at,
	updatedAt: at,
	ancestors: [] as string[],
	children: [] as string[],
	...extra,
});

export async function conversationOf(user: TestUser, extra: object = {}): Promise<ObjectId> {
	const _id = new ObjectId();
	await collections.conversations.insertOne({
		_id,
		userId: user.user._id,
		title: "Chat",
		model: "m",
		rootMessageId: "s",
		messages: [
			message("s", "system", "", { children: ["u"] }),
			message("u", "user", "Question", { ancestors: ["s"], children: ["a"] }),
			message("a", "assistant", "Answer", { ancestors: ["s", "u"] }),
		],
		createdAt: at,
		updatedAt: at,
		lastActivityAt: at,
		...extra,
	} as never);
	return _id;
}

/** Reads an SSE response event by event. */
export function eventReader(res: Response) {
	const reader = (res.body as ReadableStream<Uint8Array>).getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	const queue: { event: string; data: Record<string, unknown> }[] = [];
	async function next(timeoutMs = 8_000): Promise<(typeof queue)[number] | "closed"> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const queued = queue.shift();
			if (queued) return queued;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const chunk = await Promise.race([
				pending ?? (pending = reader.read()),
				new Promise<"timeout">((resolve) => {
					timer = setTimeout(() => resolve("timeout"), Math.max(0, deadline - Date.now()));
				}),
			]);
			clearTimeout(timer);
			if (chunk === "timeout") throw new Error("no event in time");
			pending = undefined;
			if (chunk.done) return "closed";
			buffer += decoder.decode(chunk.value, { stream: true });
			const frames = buffer.split("\n\n");
			buffer = frames.pop() as string;
			for (const frame of frames) {
				const event = /^event: (.*)$/m.exec(frame)?.[1];
				const data = /^data: (.*)$/m.exec(frame)?.[1];
				if (event && data) queue.push({ event, data: JSON.parse(data) });
			}
		}
	}
	let pending: ReturnType<typeof reader.read> | undefined;
	return { next, cancel: () => reader.cancel() };
}
