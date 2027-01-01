import { describe, expect, it } from "vitest";
import { OpError, type Session } from "#lib/types/machineProtocol.ts";
import {
	isSessionAlreadyGone,
	listingMayLack,
	lookUpSession,
	readableBackendMessage,
} from "./sessionRemoval";

describe("isSessionAlreadyGone", () => {
	it("counts not_found as gone", () => {
		expect(isSessionAlreadyGone(new OpError("not_found", "session not found"))).toBe(true);
	});
	it("counts opencode's SessionNotFoundError 404 as gone", () => {
		const raw =
			'opencode DELETE /api/session/ses_1: status 404: {"_tag":"SessionNotFoundError","sessionID":"ses_1"}';
		expect(isSessionAlreadyGone(new OpError("backend", raw))).toBe(true);
	});
	it("counts ACP's unknown session as gone", () => {
		expect(isSessionAlreadyGone(new OpError("backend", 'acp: unknown session "ses_1"'))).toBe(true);
	});
	it("does not hide other errors", () => {
		expect(
			isSessionAlreadyGone(new OpError("backend", "opencode DELETE /x: status 500: boom"))
		).toBe(false);
		expect(isSessionAlreadyGone(new Error("status 404"))).toBe(false);
	});
});

describe("readableBackendMessage", () => {
	it("hides the raw request line and JSON", () => {
		const out = readableBackendMessage(
			'opencode DELETE /api/session/ses_1: status 500: {"_tag":"X"}'
		);
		expect(out).toBe("The computer could not do that (status 500). Try again.");
		expect(out).not.toContain("{");
	});
	it("keeps a message the body carries", () => {
		expect(
			readableBackendMessage('opencode POST /a: status 400: {"message":"Session is busy."}')
		).toBe("Session is busy.");
	});
	it("leaves other text alone", () => {
		expect(readableBackendMessage("the computer is offline")).toBe("the computer is offline");
	});
});

describe("listingMayLack", () => {
	it("holds only for the engines a partial listing names", () => {
		const partial = { complete: false, unlisted: ["goose"] };
		expect(listingMayLack(partial, "acp:goose")).toBe(true);
		expect(listingMayLack(partial, "opencode")).toBe(false);
		expect(listingMayLack(partial, "acp:@mistralai/mistral-vibe")).toBe(false);
		// Whose the session is, or whose are missing, is not known: it may be.
		expect(listingMayLack(partial, undefined)).toBe(true);
		expect(listingMayLack({ complete: false }, "opencode")).toBe(true);
		expect(listingMayLack({}, undefined)).toBe(false);
	});
});

describe("lookUpSession", () => {
	it("takes the engine's own word that a session is gone", async () => {
		const gone = new OpError("not_found", "session not found", { reason: "session_gone" });
		const looked = await lookUpSession(
			{
				sessionGet: () => Promise.reject(gone),
				// An engine that did not list would otherwise leave it unknown.
				sessionList: async () => ({ sessions: [], complete: false }),
			},
			"ses_1"
		);
		expect(looked).toEqual({ state: "gone" });
	});

	const untracked = () => Promise.reject(new OpError("not_found", "session not found"));
	const session = { id: "ses_1" } as Session;
	const link = (over: Partial<Parameters<typeof lookUpSession>[0]>) => ({
		sessionGet: untracked,
		sessionList: async () => ({ sessions: [] as Session[] }),
		...over,
	});

	it("is unknown, not gone, when galopin could not list its sessions whole", async () => {
		const found = await lookUpSession(
			link({
				sessionGet: () =>
					Promise.reject(
						new OpError("unavailable", "not all listed", { reason: "listing_incomplete" })
					),
			}),
			"ses_1"
		);
		expect(found.state).toBe("unknown");
	});

	it("reads once more after a listing that is not whole", async () => {
		let listed = false;
		const found = await lookUpSession(
			link({
				sessionGet: () => (listed ? Promise.resolve({ session }) : untracked()),
				sessionList: async () => {
					listed = true;
					return { sessions: [], complete: false };
				},
			}),
			"ses_1"
		);
		expect(found.state).toBe("there");
	});

	it("finds a live session galopin only tracks again after a listing", async () => {
		let listed = false;
		const found = await lookUpSession(
			link({
				sessionGet: () => (listed ? Promise.resolve({ session }) : untracked()),
				sessionList: async () => {
					listed = true;
					return { sessions: [session] };
				},
			}),
			"ses_1"
		);
		expect(found).toEqual({ state: "there", session });
	});

	it("is gone only after a whole listing that does not have it", async () => {
		expect((await lookUpSession(link({}), "ses_1")).state).toBe("gone");
		expect(
			(
				await lookUpSession(
					link({ sessionList: async () => ({ sessions: [], complete: false }) }),
					"ses_1"
				)
			).state
		).toBe("unknown");
		expect(
			(
				await lookUpSession(
					link({ sessionList: () => Promise.reject(new OpError("backend", "boom")) }),
					"ses_1"
				)
			).state
		).toBe("unknown");
		expect(
			(await lookUpSession(link({ sessionList: async () => ({ sessions: [session] }) }), "ses_1"))
				.state
		).toBe("unknown");
	});
});
