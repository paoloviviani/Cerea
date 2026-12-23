/** Saving the Auto rows re-sends the map to the user's sessions on Auto (ADR 0109). */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

vi.mock("#lib/server/logger.ts", () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { collections, ready } from "#lib/server/database.ts";
import { saveUserReviewSettings } from "#lib/server/agentReview.ts";
import { resendAutoMap, type ResendDeps } from "./resend";

beforeAll(async () => {
	await ready;
});
afterEach(async () => {
	sessions[0] = { id: "auto", permissionMode: "ask", autoClasses: OLD };
	await collections.agentReviewUserSettings.deleteMany({});
});

const OLD = { edit: "ask", command: "ask" };
const sessions = [
	{ id: "auto", permissionMode: "ask", autoClasses: OLD },
	{ id: "plain-ask", permissionMode: "ask" },
	{ id: "allow", permissionMode: "allow" },
	{ id: "plan", permissionMode: "deny" },
	{ id: "child", parentId: "auto", permissionMode: "ask", autoClasses: OLD },
];

function deps(online: Record<string, boolean>) {
	const sent: Array<{ device: string; args: Record<string, unknown> }> = [];
	const d: ResendDeps = {
		devices: async () => Object.keys(online),
		online: (id) => online[id],
		link: (id) =>
			({
				sessionList: async () => ({ sessions: sessions as never }),
				sessionSetPermissionMode: async (args: Record<string, unknown>) => {
					sent.push({ device: id, args });
					return {};
				},
			}) as never,
	};
	return { d, sent };
}

describe("resendAutoMap", () => {
	it("sends the user's new map to root sessions on Auto on connected machines only", async () => {
		const user = new ObjectId();
		await saveUserReviewSettings(user, { perClass: { edit: "run" } });
		const { d, sent } = deps({ on: true, off: false });
		expect(await resendAutoMap(user, d)).toBe(1);
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({
			device: "on",
			args: { sessionId: "auto", mode: "ask", autoClasses: { edit: "run", command: "ask" } },
		});
	});

	it("skips a session that already carries the map, and never throws on a machine that fails", async () => {
		const user = new ObjectId();
		await saveUserReviewSettings(user, {});
		const map = {
			edit: "run",
			command: "ask",
			web: "run",
			outside: "ask",
			secrets: "ask",
			agents: "run",
			tools: "run",
			loop: "ask",
		};
		sessions[0] = { id: "auto", permissionMode: "ask", autoClasses: map } as never;
		const { d, sent } = deps({ on: true });
		expect(await resendAutoMap(user, d)).toBe(0);
		expect(sent).toHaveLength(0);
		const broken: ResendDeps = {
			...d,
			link: () =>
				({
					sessionList: async () => {
						throw new Error("offline");
					},
				}) as never,
		};
		expect(await resendAutoMap(user, broken)).toBe(0);
	});

	it("does not wait for one computer before visiting the next", async () => {
		const user = new ObjectId();
		await saveUserReviewSettings(user, { perClass: { edit: "run" } });
		const { d, sent } = deps({ stuck: true, on: true });
		let release: () => void = () => undefined;
		const held = new Promise<void>((resolve) => (release = resolve));
		const link = d.link;
		d.link = (id) =>
			id === "stuck"
				? ({ sessionList: () => held.then(() => ({ sessions: [] })) } as never)
				: link(id);
		const done = resendAutoMap(user, d);
		await vi.waitFor(() => expect(sent.map((s) => s.device)).toEqual(["on"]));
		release();
		expect(await done).toBe(1);
	});

	it("runs one visit of a computer at a time, and one more for every save made meanwhile", async () => {
		const user = new ObjectId();
		await saveUserReviewSettings(user, { perClass: { edit: "run" } });
		const { d } = deps({ on: true });
		const releases: Array<() => void> = [];
		let lists = 0;
		d.link = () =>
			({
				sessionList: async () => {
					lists += 1;
					await new Promise<void>((resolve) => releases.push(resolve));
					return { sessions: [] };
				},
			}) as never;
		const first = resendAutoMap(user, d);
		await vi.waitFor(() => expect(lists).toBe(1));
		const later = [resendAutoMap(user, d), resendAutoMap(user, d), resendAutoMap(user, d)];
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(lists).toBe(1);
		releases[0]();
		await vi.waitFor(() => expect(lists).toBe(2));
		releases[1]();
		await Promise.all([first, ...later]);
		expect(lists).toBe(2);
	});

	it("reads the map again for each session", async () => {
		const user = new ObjectId();
		await saveUserReviewSettings(user, { perClass: { command: "run" } });
		const sent: unknown[] = [];
		const d: ResendDeps = {
			devices: async () => ["on"],
			online: () => true,
			link: () =>
				({
					sessionList: async () => ({
						sessions: ["a", "b"].map((id) => ({ id, permissionMode: "ask", autoClasses: OLD })),
					}),
					sessionSetPermissionMode: async (args: { autoClasses: { command: string } }) => {
						sent.push(args.autoClasses.command);
						await saveUserReviewSettings(user, { perClass: { command: "you" } });
						return {};
					},
				}) as never,
		};
		await resendAutoMap(user, d);
		expect(sent).toEqual(["run", "ask"]);
	});
});
