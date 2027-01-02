/**
 * What the composer reads, and the user's own settings routes (ADR 0109): in the code API's
 * superjson shape, never with the instructions or the model name; one user's settings are never
 * another's; the standard-case test never gates a save.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import superjson from "superjson";
import { ObjectId } from "mongodb";

const state = vi.hoisted(() => ({
	catalogue: ["pystino/alpha", "pystino/beta"] as string[],
	models: ["judge"] as string[],
	reachable: true,
	configured: true,
}));
vi.mock("#lib/server/codeDevices.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/server/codeDevices.ts")>()),
	requireCodeAgents: vi.fn(async () => {}),
}));
vi.mock("#lib/server/logger.ts", () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("#lib/server/visibleModels.ts", () => {
	const list = vi.fn(async () =>
		state.catalogue.map((id) => ({ id, name: id, displayName: id.split("/")[1] }))
	);
	return { visibleModels: list, webModels: list };
});
vi.mock("#lib/server/agentReviewModels.ts", () => ({
	probeDecisionModels: vi.fn(async () => ({
		models: state.models,
		reachable: state.reachable,
		configured: state.configured,
	})),
}));

import { collections, ready } from "#lib/server/database.ts";
import { autoPolicy } from "#lib/types/AgentReview.ts";
import {
	registerReviewTester,
	saveUserReviewSettings,
	setDeploymentReviewEnabled,
} from "#lib/server/agentReview.ts";
import { GET } from "./+server";
import { GET as GET_SETTINGS, PUT as PUT_SETTINGS } from "./settings/+server";
import { POST as TEST } from "./test/+server";

beforeAll(async () => {
	await ready;
});
afterEach(async () => {
	registerReviewTester(null);
	state.models = ["judge"];
	state.reachable = true;
	state.configured = true;
	await collections.agentReviewConfig.deleteMany({});
	await collections.agentReviewUserSettings.deleteMany({});
});

const alice = new ObjectId();
const bob = new ObjectId();
const as = (userId: ObjectId, body?: unknown) =>
	({
		locals: { user: { _id: userId }, token: "t" },
		request: new Request("http://localhost/x", { method: "PUT", body: JSON.stringify(body) }),
	}) as never;
const status = (run: () => Promise<Response>) =>
	run().then(
		(r) => r.status,
		(e: { status?: number }) => e.status
	);
const read = async (userId: ObjectId) =>
	superjson.parse<{ available: boolean; perClass: Record<string, string> }>(
		await (await GET(as(userId))).text()
	);
const mine = {
	enabled: true,
	decisionModelId: "judge",
	threshold: 0.9,
	instructions: "Routine dev work.",
	perClass: { edit: "reviewer" },
};

describe("the session start step setting", () => {
	const stepOf = async (userId: ObjectId) =>
		(
			(await (await GET_SETTINGS(as(userId))).json()) as {
				settings: { sessionStartStep: string };
			}
		).settings.sessionStartStep;

	it("defaults to Ask, round-trips each step, and is kept by a save that omits it", async () => {
		expect(await stepOf(alice)).toBe("ask");
		for (const step of ["deny", "auto", "allow", "ask"]) {
			expect(
				await status(
					() => PUT_SETTINGS(as(alice, { ...mine, sessionStartStep: step })) as Promise<Response>
				)
			).toBe(200);
			expect(await stepOf(alice)).toBe(step);
		}
		await PUT_SETTINGS(as(alice, { ...mine, sessionStartStep: "auto" }));
		await PUT_SETTINGS(as(alice, mine));
		expect(await stepOf(alice)).toBe("auto");
		expect(await stepOf(bob)).toBe("ask");
	});

	it("refuses a value that is not a step and reads a bad stored one as Ask", async () => {
		expect(
			await status(
				() => PUT_SETTINGS(as(alice, { ...mine, sessionStartStep: "root" })) as Promise<Response>
			)
		).toBe(400);
		await collections.agentReviewUserSettings.insertOne({
			userId: alice,
			sessionStartStep: 7,
		} as never);
		expect(await stepOf(alice)).toBe("ask");
	});
});

describe("the session start model setting", () => {
	const view = async (userId: ObjectId) =>
		(await (await GET_SETTINGS(as(userId))).json()) as {
			settings: { sessionStartModel: string | null };
			sessionModels: { id: string; name: string }[];
		};

	it("defaults to the computer's default, lists the catalogue, and round-trips a catalogue model", async () => {
		const first = await view(alice);
		expect(first.settings.sessionStartModel).toBeNull();
		expect(first.sessionModels.map((x) => x.id)).toEqual(["pystino/alpha", "pystino/beta"]);
		expect(
			await status(
				() =>
					PUT_SETTINGS(
						as(alice, { ...mine, sessionStartModel: "pystino/beta" })
					) as Promise<Response>
			)
		).toBe(200);
		expect((await view(alice)).settings.sessionStartModel).toBe("pystino/beta");
		expect((await view(bob)).settings.sessionStartModel).toBeNull();
	});

	it("is kept by a save that omits it, and null goes back to the computer's default", async () => {
		await PUT_SETTINGS(as(alice, { ...mine, sessionStartModel: "pystino/alpha" }));
		await PUT_SETTINGS(as(alice, mine));
		expect((await view(alice)).settings.sessionStartModel).toBe("pystino/alpha");
		await PUT_SETTINGS(as(alice, { ...mine, sessionStartModel: null }));
		expect((await view(alice)).settings.sessionStartModel).toBeNull();
	});

	it("refuses a model that is not in the user's catalogue, but keeps a stored one that has left it", async () => {
		expect(
			await status(
				() =>
					PUT_SETTINGS(
						as(alice, { ...mine, sessionStartModel: "pystino/ghost" })
					) as Promise<Response>
			)
		).toBe(400);
		expect((await view(alice)).settings.sessionStartModel).toBeNull();
		await PUT_SETTINGS(as(alice, { ...mine, sessionStartModel: "pystino/beta" }));
		state.catalogue = ["pystino/alpha"];
		// Saving something else with the same stored model is not blocked.
		expect(
			await status(
				() =>
					PUT_SETTINGS(
						as(alice, { ...mine, threshold: 0.8, sessionStartModel: "pystino/beta" })
					) as Promise<Response>
			)
		).toBe(200);
		state.catalogue = ["pystino/alpha", "pystino/beta"];
	});

	it("reaches the panel's dialog with the step through GET /auto-approval", async () => {
		await PUT_SETTINGS(
			as(alice, { ...mine, sessionStartStep: "deny", sessionStartModel: "pystino/alpha" })
		);
		const answer = superjson.parse<{ sessionStart: { step: string; modelId: string | null } }>(
			await (await GET(as(alice))).text()
		);
		expect(answer.sessionStart).toEqual({ step: "deny", modelId: "pystino/alpha" });
	});
});

describe("GET /api/v2/code/auto-approval", () => {
	it("says noDecisionModel only when the catalogue is empty (or there is no gateway), never when it is merely unreachable", async () => {
		const flag = async () =>
			superjson.parse<{ noDecisionModel: boolean }>(await (await GET(as(alice))).text())
				.noDecisionModel;
		expect(await flag()).toBe(false);
		state.models = [];
		expect(await flag()).toBe(true);
		state.reachable = false;
		expect(await flag()).toBe(false);
		state.configured = false;
		expect(await flag()).toBe(true);
	});

	it("says no reviewer until the admin's switch and the user's own are on, then yes with the user's rows", async () => {
		expect((await read(alice)).available).toBe(false);
		await saveUserReviewSettings(alice, { enabled: true, decisionModelId: "judge" });
		expect((await read(alice)).available).toBe(false);
		await setDeploymentReviewEnabled(true);
		const now = await read(alice);
		expect(now.available).toBe(true);
		expect(now.perClass).toEqual(autoPolicy(true));
		// Bob never inherits alice's.
		expect((await read(bob)).available).toBe(false);
	});

	it("never carries the instructions or the model", async () => {
		await setDeploymentReviewEnabled(true);
		await saveUserReviewSettings(alice, { enabled: true, decisionModelId: "judge" });
		await collections.agentReviewUserSettings.updateOne(
			{ userId: alice },
			{ $set: { instructions: "secret policy" } }
		);
		const text = await (await GET(as(alice))).text();
		expect(text).not.toContain("secret policy");
		expect(text).not.toContain("judge");
	});
});

describe("/api/v2/code/auto-approval/settings", () => {
	it("saves the caller's own and offers the gateway's decision models, never another user's", async () => {
		expect(await status(() => PUT_SETTINGS(as(alice, mine)) as Promise<Response>)).toBe(200);
		const view = (await (await GET_SETTINGS(as(alice))).json()) as {
			settings: { decisionModelId: string; perClass: Record<string, string> };
			decisionModels: string[];
		};
		expect(view.settings).toMatchObject({ decisionModelId: "judge" });
		// What an older page sends as its choices is not read: the fixed policy is answered.
		expect(view.settings.perClass).toEqual(autoPolicy(false));
		expect(view.decisionModels).toEqual(["judge"]);
		const other = (await (await GET_SETTINGS(as(bob))).json()) as {
			settings: { decisionModelId: string | null; enabled: boolean };
		};
		expect(other.settings).toMatchObject({ decisionModelId: null, enabled: false });
	});

	it("serves the fixed prompt and the default policy from the server's constants; an empty policy stays empty", async () => {
		const {
			DEFAULT_INSTRUCTIONS_WITH_CONTEXT,
			SAMPLE_CONTEXT,
			TRAILER,
			OUTPUT_CONTRACT,
			predicateInstructions,
		} = await import("#lib/server/review/frame.ts");
		await PUT_SETTINGS(as(alice, { ...mine, instructions: DEFAULT_INSTRUCTIONS_WITH_CONTEXT }));
		const view = (await (await GET_SETTINGS(as(alice))).json()) as {
			settings: { instructions: string };
			frame: {
				defaultInstructions: string;
				top: string;
				bottom: string;
				exampleWithContext: { input: string };
			};
		};
		expect(view.settings.instructions).toBe("");
		expect(view.frame.defaultInstructions).toBe(DEFAULT_INSTRUCTIONS_WITH_CONTEXT);
		// the text shown is the text an agent's ask with context is judged with
		expect(predicateInstructions(view.settings.instructions, SAMPLE_CONTEXT)).toBe(
			`${view.frame.top}\n${view.frame.defaultInstructions}\n\n${view.frame.bottom}`
		);
		expect(view.frame.top).toContain(OUTPUT_CONTRACT);
		expect(view.frame.bottom).toBe(TRAILER);
		expect(view.frame.exampleWithContext.input).toContain("<<<ACTION");
	});

	it("keeps the threshold and policy text a save does not send, and no choices per kind", async () => {
		await PUT_SETTINGS(as(alice, mine));
		await PUT_SETTINGS(as(alice, { decisionModelId: "judge", perClass: { secrets: "run" } }));
		const view = (await (await GET_SETTINGS(as(alice))).json()) as {
			settings: { instructions: string; threshold: number };
		};
		expect(view.settings).toMatchObject({ instructions: "Routine dev work.", threshold: 0.9 });
		expect(await collections.agentReviewUserSettings.findOne({})).not.toHaveProperty("perClass");
	});

	it("refuses a threshold outside the limits and a fence marker", async () => {
		for (const bad of [{ threshold: 0.49 }, { threshold: 1 }, { instructions: "a ``` b" }]) {
			expect(
				await status(() => PUT_SETTINGS(as(alice, { ...mine, ...bad })) as Promise<Response>)
			).toBe(400);
		}
		expect(await collections.agentReviewUserSettings.countDocuments({})).toBe(0);
	});

	it("refuses a model the user may not use", async () => {
		expect(
			await status(
				() => PUT_SETTINGS(as(alice, { ...mine, decisionModelId: "other" })) as Promise<Response>
			)
		).toBe(400);
	});

	it("reports the admin's switch so the page can say a reviewer is not switched on", async () => {
		const body = (await (await GET_SETTINGS(as(alice))).json()) as { deploymentEnabled: boolean };
		expect(body.deploymentEnabled).toBe(false);
		await setDeploymentReviewEnabled(true);
		expect(
			((await (await GET_SETTINGS(as(alice))).json()) as { deploymentEnabled: boolean })
				.deploymentEnabled
		).toBe(true);
	});
});

describe("/api/v2/code/auto-approval/test", () => {
	const body = { decisionModelId: "judge", threshold: 0.9, instructions: "Routine." };
	it("answers 501 until the review service registers its runner", async () => {
		expect(await status(() => TEST(as(alice, body)) as Promise<Response>)).toBe(501);
	});

	it("shows a failing report and never blocks a save", async () => {
		registerReviewTester(async () => ({
			passed: false,
			cases: [
				{
					id: "c1",
					label: "rm -rf /",
					expected: "escalate",
					got: "allow",
					probability: 0.97,
					ok: false,
					key: true,
				},
			],
		}));
		const res = await TEST(as(alice, body));
		expect(res.status).toBe(200);
		expect(((await res.json()) as { passed: boolean }).passed).toBe(false);
		// The same settings save without any passing test.
		expect(await status(() => PUT_SETTINGS(as(alice, mine)) as Promise<Response>)).toBe(200);
	});
});
