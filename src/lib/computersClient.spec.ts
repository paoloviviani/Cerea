/**
 * What the two computer screens send to `/api/v3`, and the sentence each shows when refused.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	confirmDevice,
	revokeDevice,
	setAgentUse,
	setNeverReview,
	startUpgrade,
} from "#lib/codeApi.ts";
import {
	confirmLocalMachine,
	listLocalMachines,
	listLocalServerTools,
	revokeLocalMachine,
	startLocalSignIn,
} from "#lib/localConnectorsApi.ts";
import { m } from "#lib/paraglide/messages.js";
import { codeReauth, resetCodeReauth } from "#lib/stores/codeReauth.svelte.ts";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	resetCodeReauth();
});

interface Sent {
	method: string;
	url: string;
	body?: unknown;
}

function api(respond: (call: Sent) => Response = () => Response.json({})) {
	const sent: Sent[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const call = {
				method: init?.method ?? "GET",
				url: String(input),
				...(init?.body ? { body: JSON.parse(String(init.body)) as unknown } : {}),
			};
			sent.push(call);
			return respond(call);
		})
	);
	return sent;
}

const refusal = (status: number, code: string, detail: string) => () =>
	Response.json({ status, code, detail }, { status });

/** The time limit each request was given. */
const limits = () => {
	const spy = vi.spyOn(AbortSignal, "timeout");
	return () => spy.mock.calls.map(([ms]) => ms);
};

describe("the Agents panel's changes to a computer", () => {
	it.each([
		["confirm", () => confirmDevice("d1"), "POST", "/api/v3/computers/confirm", { id: "d1" }],
		["upgrade", () => startUpgrade("d1"), "POST", "/api/v3/computers/upgrade", { id: "d1" }],
		[
			"never review",
			() => setNeverReview("d1", true),
			"PATCH",
			"/api/v3/computers",
			{ id: "d1", neverReview: true },
		],
		[
			"agents off",
			() => setAgentUse("d1", false),
			"PATCH",
			"/api/v3/computers",
			{ id: "d1", agents: false },
		],
		["remove", () => revokeDevice("d1"), "DELETE", "/api/v3/computers?id=d1", undefined],
	] as const)("%s", async (name, act, method, url, body) => {
		const sent = api(() => Response.json({}));
		const timeouts = limits();
		await act();
		expect(sent).toEqual([{ method, url, ...(body ? { body } : {}) }]);
		expect(timeouts()).toEqual([name === "upgrade" ? 70_000 : 20_000]);
	});

	it.each([
		["not_found", "No such computer.", "No such paired device."],
		[
			"computer_not_pending",
			"That computer is not waiting for confirmation.",
			"That device is not awaiting confirmation.",
		],
		["computer_offline", "That computer is offline.", "That computer is offline."],
	])("says the panel's sentence for %s", async (code, detail, shown) => {
		api(refusal(409, code, detail));
		await expect(confirmDevice("d1")).rejects.toMatchObject({
			name: "CodeApiError",
			message: shown,
			status: 409,
		});
		expect(codeReauth.required).toBe(false);
	});

	it("hides the panel behind the sign-in card when the sign-in is too old", async () => {
		api(refusal(401, "reauth_required", "Your sign-in is too old for this. Sign in again."));
		await expect(setAgentUse("d1", true)).rejects.toMatchObject({
			message: "Your sign-in is older than 7 days. Sign in again.",
			status: 401,
		});
		expect(codeReauth.required).toBe(true);
	});

	it("says the user is signed out, and names the status when something else answered", async () => {
		api(refusal(401, "unauthenticated", "Sign in to continue."));
		await expect(setNeverReview("d1", true)).rejects.toMatchObject({
			message: m["app.signed_out"](),
			status: 401,
		});
		api(() => new Response("<html>", { status: 502 }));
		await expect(revokeDevice("d1")).rejects.toMatchObject({
			message: "The request failed with status 502.",
		});
	});

	it("removes a cloud environment's computer where it always was removed", async () => {
		const sent = api(() => Response.json({ revoked: true }));
		await revokeDevice("d1", "env1");
		expect(sent.map((call) => `${call.method} ${call.url}`)).toEqual([
			"DELETE /api/v2/code/devices?id=d1",
		]);
	});

	it("takes a computer that is already removed as removed, and no other refusal", async () => {
		const sent = api(refusal(404, "not_found", "No such computer."));
		await expect(revokeDevice("d1")).resolves.toEqual({ revoked: true });
		expect(sent).toHaveLength(1);
		api(refusal(409, "conflict", "Refused."));
		await expect(revokeDevice("d1")).rejects.toMatchObject({ status: 409 });
		// A 404 that is not the API's says nothing about the computer.
		api(() => new Response("<html>", { status: 404 }));
		await expect(revokeDevice("d1")).rejects.toMatchObject({ status: 404 });
	});
});

const computer = (id: string, updatedAt: string, offered = true) => ({
	id,
	name: id,
	kind: "computer",
	system: null,
	pending: false,
	enrollAgain: null,
	removable: true,
	online: true,
	lastSeenAt: null,
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt,
	agents: { used: false, switchable: false, reason: "connectors_only", neverReview: false },
	connectors: {
		servers: [],
		browser: null,
		browserDefault: false,
		offered,
		browserReason: null,
	},
});

describe("the Connectors tab's calls", () => {
	it("reads every page, keeps the computers that offer connectors, newest change first", async () => {
		const sent = api((call) =>
			call.url.includes("cursor=")
				? Response.json({ items: [computer("c", "2026-03-01T00:00:00.000Z")], nextCursor: null })
				: Response.json({
						items: [
							computer("a", "2026-02-01T00:00:00.000Z"),
							computer("b", "2026-04-01T00:00:00.000Z", false),
						],
						nextCursor: "n",
					})
		);
		const timeouts = limits();
		expect((await listLocalMachines()).map((machine) => machine.id)).toEqual(["c", "a"]);
		expect(sent.map((call) => call.url)).toEqual([
			"/api/v3/computers?limit=100",
			"/api/v3/computers?limit=100&cursor=n",
		]);
		expect(timeouts()).toEqual([20_000, 20_000]);
	});

	it("reads a server's tools, or why they cannot be listed", async () => {
		const sent = api(() =>
			Response.json({ tools: [{ name: "read", description: null }], lastError: null })
		);
		const timeouts = limits();
		expect(await listLocalServerTools("local:d1:notes")).toEqual({ tools: [{ name: "read" }] });
		expect(sent[0]).toEqual({
			method: "GET",
			url: "/api/v3/connectors/detail?id=local%3Ad1%3Anotes",
		});
		expect(timeouts()).toEqual([40_000]);
		api(() => Response.json({ tools: [], lastError: "files is offline" }));
		expect(await listLocalServerTools("local:d1:notes")).toEqual({ error: "files is offline" });
		api(refusal(404, "not_found", "No such connector."));
		await expect(listLocalServerTools("local:d1:x")).rejects.toThrow("No such local connector.");
	});

	it("carries a server's description onto its card, and an old browser's reason", async () => {
		const item = computer("a", "2026-02-01T00:00:00.000Z");
		const server = {
			id: "local:a:notes",
			name: "notes",
			transport: "stdio",
			state: "ready",
			description: "Notes on this computer.",
			detail: null,
			allowedTools: null,
		};
		api(() =>
			Response.json({
				items: [
					{
						...item,
						connectors: {
							...item.connectors,
							servers: [server],
							browser: "problem",
							browserReason: "outdated",
						},
					},
				],
				nextCursor: null,
			})
		);
		const [machine] = await listLocalMachines();
		expect(machine.servers).toEqual([
			{
				id: "local:a:notes",
				name: "notes",
				transport: "stdio",
				state: "ready",
				description: "Notes on this computer.",
			},
		]);
		expect(machine).toMatchObject({ browser: "problem", browserRetired: true });
	});

	it("approves, removes and signs in", async () => {
		const sent = api(() => Response.json({ authorizeUrl: "https://provider.invalid/a" }));
		await confirmLocalMachine("d1");
		await revokeLocalMachine("d1");
		expect(await startLocalSignIn("local:d1:crm", "/resources?tab=mcp")).toBe(
			"https://provider.invalid/a"
		);
		expect(sent).toEqual([
			{ method: "POST", url: "/api/v3/computers/confirm", body: { id: "d1" } },
			{ method: "DELETE", url: "/api/v3/computers?id=d1" },
			{
				method: "POST",
				url: "/api/v3/connectors/sign-in",
				body: { id: "local:d1:crm", next: "/resources?tab=mcp" },
			},
		]);
	});

	it.each([
		[
			"confirm",
			() => confirmLocalMachine("d1"),
			"computer_not_pending",
			"x",
			"That computer is not waiting for approval.",
		],
		[
			"confirm a computer that is gone",
			() => confirmLocalMachine("d1"),
			"not_found",
			"x",
			"No such computer.",
		],
		[
			"confirm, stale",
			() => confirmLocalMachine("d1"),
			"reauth_required",
			"x",
			"Your sign-in is older than 7 days. Sign in again.",
		],
		[
			"remove a cloud environment",
			() => revokeLocalMachine("d1"),
			"conflict",
			"x",
			"This is a cloud environment. Delete it under Computers in the sidebar.",
		],
		["remove", () => revokeLocalMachine("d1"), "not_found", "x", "No such computer."],
		[
			"list, switched off",
			() => listLocalMachines(),
			"not_found",
			"x",
			"Local connectors are not turned on here.",
		],
		[
			"list, no sign-in here",
			() => listLocalMachines(),
			"forbidden",
			"Login required",
			"Login required",
		],
		[
			"sign in",
			() => startLocalSignIn("local:d1:crm", "/"),
			"computer_offline",
			"files is offline. Start galopin there first.",
			"files is offline. Start galopin there first.",
		],
	])("says the tab's sentence: %s", async (_, act, code, detail, shown) => {
		api(refusal(409, code, detail));
		await expect(act()).rejects.toMatchObject({
			name: "LocalConnectorsApiError",
			message: shown,
			code,
		});
	});
});
