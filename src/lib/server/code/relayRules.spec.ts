/**
 * Relayed coordination without a card (ADR 0121): which calls the session's step lets through, and
 * that every doubt is a card. The real watcher, machine link, review service and Mongo; the galopins
 * and the decision model are fakes.
 */
import { ObjectId } from "mongodb";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { collections, ready } from "#lib/server/database.ts";
import { testRequest } from "#lib/server/__tests__/testRequest.ts";
import { setDeploymentReviewEnabled } from "#lib/server/agentReview.ts";
import { _resetReviewState } from "#lib/server/review/service.ts";
import { askDecisionModel } from "#lib/server/review/call.ts";
import { isAskHeld, reviewNoteFor } from "#lib/server/review/wording.ts";
import { POST as settingsPOST } from "../../../routes/api/v2/user/settings/+server";
import {
	answer,
	errOf,
	okResult,
	raiseRelayAsk,
	seedSession,
	startWorld,
	waitForTicket,
	type Mach,
	type RelayMeta,
	type World,
} from "./relay/testWorld";
import { callerStep, routeFor } from "./relay/policy";
import { relayViewFor } from "./relay/views";
import { LIMITS } from "./relay/limits";
import { primeRelayCards, recordRelayAsk } from "./relay/cards";
import { settleTicket } from "./relay/tickets";
import { setSessionMode } from "./panel/sessions";
import { deleteCodeSession } from "./deleteSession";
import { MachineLink } from "./machines";
import { recordSessionCreated } from "./messageOrigins";
import type { PermissionStep, Session } from "#lib/types/machineProtocol.ts";

vi.mock("#lib/server/codeEnabled.ts", async (original) => ({
	...(await original<typeof import("#lib/server/codeEnabled.ts")>()),
	codeRelayedCoordinationEnabled: () => true,
}));
vi.mock("#lib/server/config.ts", async (original) => {
	const real = await original<typeof import("#lib/server/config.ts")>();
	return {
		...real,
		config: new Proxy(real.config, {
			get: (t, k) => (k === "CHAT_AUTO_PERMISSIONS" ? "true" : Reflect.get(t, k)),
		}),
	};
});
vi.mock("#lib/server/review/call.ts", async (original) => ({
	...(await original<typeof import("#lib/server/review/call.ts")>()),
	askDecisionModel: vi.fn(),
}));
type Word = "plan" | "ask" | "auto" | "allow";

let world: World;
let replies: Array<{ requestId: string; actor?: { kind: string } }>;

beforeAll(async () => {
	await ready;
}, 30_000);

beforeEach(async () => {
	vi.mocked(askDecisionModel).mockReset();
	_resetReviewState();
	world = await startWorld();
	seedSession(world.b, { id: "ses_target", title: "Docs" });
	replies = [];
	capture(world.a);
});

afterEach(async () => {
	await world.stop();
	await collections.codeMessageOrigins.deleteMany({});
	await collections.agentReviewUserSettings.deleteMany({});
	await collections.agentReviewLog.deleteMany({});
});

function capture(m: Mach, then?: (args: { actor?: { kind: string } }) => unknown) {
	m.machine.onOp("permission.reply", async (args: (typeof replies)[number]) => {
		replies.push(args);
		return (await then?.(args)) ?? {};
	});
}

const wire = (word: Word): Partial<Session> =>
	word === "auto"
		? { permissionMode: "ask", autoClasses: {} }
		: { permissionMode: word === "plan" ? "deny" : word };

/** What the user chose, as the panel records it. */
async function choose(
	sessionId: string,
	mode: PermissionStep,
	at = new Date(),
	m: Mach = world.a,
	over: { action?: string; outcome?: string } = {}
) {
	await collections.codeAudit.insertOne({
		_id: new ObjectId(),
		userId: m.owner.user._id,
		deviceId: new ObjectId(m.deviceId),
		sessionId,
		action: over.action ?? "permission.mode",
		outcome: over.outcome ?? "sent",
		mode,
		at,
	});
}

/** The calling session, on the word its computer claims and (unless none) the user's record. */
async function caller(word: Word, record?: PermissionStep, id = "ses_caller") {
	const session = seedSession(world.a, { id, title: "Migrate the schema", ...wire(word) });
	if (record) await choose(id, record);
	return session;
}

const meta = (over: Partial<RelayMeta> = {}): RelayMeta => ({
	op: "send",
	computerId: world.b.deviceId,
	sessionId: "ses_target",
	text: "please review the migration",
	hop: 1,
	...over,
});

const callSend = (approvalId: string, over: Record<string, unknown> = {}) =>
	world.a.machine.call(
		"coord.send",
		{
			computerId: world.b.deviceId,
			sessionId: "ses_target",
			text: "please review the migration",
			hop: 1,
			approvalId,
			...over,
		},
		{ sessionId: "ses_caller" }
	);

const ticketOf = (id: string) => collections.codeRelayTickets.findOne({ requestId: id });
const approvals = () =>
	collections.codeAudit.find({ action: "coord.approval" }).sort({ at: 1, _id: 1 }).toArray();
const asksCounted = () => collections.codeRelayEvents.countDocuments({ kind: "ask" });

/** An ask Cerea answered itself: the ticket is approved and the rule's or reviewer's reply is in. */
async function settled(over: Partial<RelayMeta> = {}, sessionId = "ses_caller") {
	const id = await raiseRelayAsk(world.a, sessionId, meta(over));
	await vi.waitFor(async () => {
		expect(replies.map((r) => r.requestId)).toContain(id);
		expect((await ticketOf(id))?.state).toBe("approved");
	});
	return id;
}

/** An ask that reached the user: released, counted, and its ticket still waiting. */
async function carded(over: Partial<RelayMeta> = {}, sessionId = "ses_caller") {
	const id = await raiseRelayAsk(world.a, sessionId, meta(over));
	await waitForTicket(world.a.deviceId, id);
	const ticket = await ticketOf(id);
	expect(ticket?.state).toBe("asked");
	expect(ticket?.settling).toBeUndefined();
	return id;
}

/** A card is still the user's to answer, and their answer delivers. */
async function answerable(id: string) {
	expect((await answer(world.a, "ses_caller", id, "once")).status).toBe(200);
	okResult(await callSend(id));
}

describe("the policy", () => {
	it("routes every step: Auto and Allow run, the rest is a card", () => {
		const want = { plan: "card", ask: "card", auto: "run", allow: "run" } as const;
		for (const [step, route] of Object.entries(want)) {
			expect(routeFor(step as Word), step).toBe(route);
		}
		expect(routeFor(null)).toBe("card");
	});

	const claims = ["plan", "ask", "auto", "allow"] as const;
	const records = [undefined, "deny", "ask", "auto", "allow"] as const;
	const RANK = { plan: 0, deny: 0, ask: 1, auto: 2, allow: 3 };

	it.each(claims)(
		"takes the stricter of a claim of %s and each record, none being a card",
		async (claim) => {
			let n = 0;
			for (const record of records) {
				const id = `ses_${claim}_${n++}`;
				await caller(claim, record, id);
				const got = await callerStep(world.owner.user._id, world.a.deviceId, id);
				const stricter =
					record === undefined
						? null
						: RANK[record] < RANK[claim]
							? record === "deny"
								? "plan"
								: record
							: claim;
				expect(got, `${claim} / ${record}`).toBe(stricter);
			}
		}
	);

	it("reads only rows that state a step, newest first", async () => {
		await caller("allow", undefined);
		const step = () => callerStep(world.owner.user._id, world.a.deviceId, "ses_caller");
		await choose("ses_caller", "allow", new Date(), world.a, { outcome: "refused" });
		await choose("ses_caller", "allow", new Date(), world.a, {
			action: "agent.start",
			outcome: "failed:prompt",
		});
		expect(await step()).toBeNull();
		await choose("ses_caller", "allow", new Date(), world.a, {
			action: "agent.start",
			outcome: "ok",
		});
		expect(await step()).toBe("allow");
		await choose("ses_caller", "ask", new Date(Date.now() + 5));
		expect(await step()).toBe("ask");
	});
});

describe("a call that needs no card", () => {
	it("runs from a session the user put on Allow: no card, no push, no count; audited as the rule", async () => {
		await caller("allow", "allow");
		const id = await settled();
		expect(replies[0].actor?.kind).toBe("rule");
		expect(await asksCounted()).toBe(0);
		expect(reviewNoteFor(id)).toEqual({
			allowed: true,
			text: "Auto-allowed by your permissions for this session",
		});
		expect((await approvals()).map((r) => [r.approver, r.outcome])).toEqual([["rule", "approved"]]);
		okResult(await callSend(id));
		expect(world.b.machine.model.coordInbox).toHaveLength(1);
	});

	it("runs on Auto, also to a session on Allow, with no approval model asked", async () => {
		// Choices an earlier release stored do not count.
		await collections.agentReviewUserSettings.insertOne({
			userId: world.owner.user._id,
			enabled: true,
			decisionModelId: "judge",
			perClass: { agents: "you" },
		} as never);
		await setDeploymentReviewEnabled(true);
		await caller("auto", "auto");
		await settled();
		seedSession(world.b, { id: "ses_free", title: "Free", permissionMode: "allow" });
		await settled({ op: "read", sessionId: "ses_free", last: 5, text: undefined });
		await settled({ sessionId: "ses_free" });
		expect(replies.map((r) => r.actor?.kind)).toEqual(["rule", "rule", "rule"]);
		expect(askDecisionModel).not.toHaveBeenCalled();
		expect(await asksCounted()).toBe(0);
	});

	it("is a card when the computer claims Allow and Cerea's record says Ask; nothing is delivered", async () => {
		await caller("allow", "ask");
		const id = await carded();
		expect(errOf(await callSend(id)).message).toContain("none was recorded");
		expect(world.b.machine.model.coordInbox).toHaveLength(0);
		expect(replies).toHaveLength(0);
	});

	it("is a card with no record at all", async () => {
		await caller("allow");
		await carded();
		expect(replies).toHaveLength(0);
	});

	it("is a card when the caller cannot be read", async () => {
		await caller("allow", "allow");
		await expect(callerStep(world.owner.user._id, world.a.deviceId, "ses_gone")).rejects.toThrow();
	});

	it("gives a session spawned on the computer its spawner's Allow, up to three links", async () => {
		await caller("allow", "allow", "ses_root");
		const child = (id: string, of: string, computerId?: string) =>
			seedSession(world.a, {
				id,
				permissionMode: "allow",
				spawnedBy: { sessionId: of, title: "t", ...(computerId ? { computerId } : {}) },
			});
		child("ses_caller", "ses_root");
		await settled();
		child("s2", "ses_caller");
		child("s3", "s2");
		child("s4", "s3");
		const step = (id: string) => callerStep(world.owner.user._id, world.a.deviceId, id);
		expect(await step("s3")).toBe("allow");
		expect(await step("s4")).toBeNull();
		child("far", "ses_root", world.b.deviceId);
		expect(await step("far")).toBeNull();
		// Only Allow is copied: a spawner since lowered gives nothing.
		await choose("ses_root", "auto", new Date(Date.now() + 5));
		expect(await step("s2")).toBeNull();
	});

	it("never gives a reused id the Allow of the session that had it before", async () => {
		await choose("ses_caller", "allow", new Date(Date.now() - 3_600_000));
		await caller("allow");
		await carded();
		// And, however close together, a row from before Cerea made the new session.
		await choose("ses_caller", "allow", new Date(Date.now() - 1000));
		await recordSessionCreated({
			userId: world.owner.user._id,
			deviceId: world.a.deviceId,
			sessionId: "ses_caller",
		});
		expect(await callerStep(world.owner.user._id, world.a.deviceId, "ses_caller")).toBeNull();
	});

	it.each(["a", "b"] as const)(
		"is a card when computer %s runs an older galopin",
		async (which) => {
			const old = await world.connect(world.owner, "old", { byRule: false });
			seedSession(old, { id: "ses_old", permissionMode: "allow" });
			await caller("allow", "allow");
			if (which === "b") {
				await carded({ computerId: old.deviceId, sessionId: "ses_old" });
				expect(replies).toHaveLength(0);
			} else {
				capture(old);
				await choose("ses_old", "allow", new Date(), old);
				const id = await raiseRelayAsk(old, "ses_old", meta());
				await waitForTicket(old.deviceId, id);
				expect((await ticketOf(id))?.state).toBe("asked");
				expect(replies).toHaveLength(0);
			}
		}
	);

	it("falls back to an answerable card when the reply does not reach the computer", async () => {
		await caller("allow", "allow");
		capture(world.a, (a) => {
			if (a.actor?.kind === "rule") throw new Error("refused");
		});
		const id = await carded();
		expect(reviewNoteFor(id)).toBeUndefined();
		expect(await asksCounted()).toBe(1);
		expect((await approvals()).map((r) => [r.approver, r.outcome])).toEqual([
			["rule", "approved"],
			["rule", "undelivered"],
		]);
		await answerable(id);
		expect((await approvals()).at(-1)?.approver).toBe("user");
	});

	it("drops the ticket when the ask was already answered on the computer", async () => {
		await caller("allow", "allow");
		capture(world.a, () => ({ alreadyResolved: true }));
		const id = await raiseRelayAsk(world.a, "ses_caller", meta());
		await vi.waitFor(async () => {
			expect(replies).toHaveLength(1);
			expect(await ticketOf(id)).toBeNull();
		});
		expect(errOf(await callSend(id)).message).toContain("none was recorded");
	});

	it("mints once when the user clicks while the rule's reply is on its way", async () => {
		await caller("allow", "allow");
		let release = () => {};
		const held = new Promise<void>((r) => (release = r));
		capture(world.a, async (a) => {
			if (a.actor?.kind === "rule") await held;
		});
		const id = await raiseRelayAsk(world.a, "ses_caller", meta());
		await vi.waitFor(() => expect(replies).toHaveLength(1));
		expect((await answer(world.a, "ses_caller", id, "once")).status).toBe(200);
		release();
		await vi.waitFor(() => expect(reviewNoteFor(id)?.allowed).toBe(true));
		expect((await approvals()).map((r) => r.approver)).toEqual(["rule"]);
		okResult(await callSend(id));
		expect(errOf(await callSend(id)).message).toContain("none was recorded");
	});

	it("delivers nothing when the switch goes off while the answer is on its way", async () => {
		await caller("allow", "allow");
		capture(world.a, async () => {
			await testRequest(settingsPOST, {
				method: "POST",
				path: "/api/v2/user/settings",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ relayedCoordinationEnabled: false }),
				locals: world.owner.locals,
			});
		});
		const id = await raiseRelayAsk(world.a, "ses_caller", meta());
		await vi.waitFor(async () => {
			expect(replies).toHaveLength(1);
			expect(await ticketOf(id)).toBeNull();
		});
		await vi.waitFor(() => expect(isAskHeld(id)).toBe(false));
		expect(errOf(await callSend(id)).message).toContain("switched off");
		expect(world.b.machine.model.coordInbox).toHaveLength(0);
	});

	it("is neither stopped by nor counted in the card caps", async () => {
		await caller("allow", "allow");
		await collections.codeRelayTickets.insertMany(
			Array.from({ length: LIMITS.pendingAsksPerDevice }, (_, i) => ({
				_id: new ObjectId(),
				deviceId: world.a.deviceId,
				userId: world.owner.user._id,
				requestId: `gp_full${i}`,
				hash: "h",
				callerSessionId: "x",
				facts: {
					op: "send" as const,
					hop: 1,
					caller: { computer: "", workspace: "", session: "" },
					target: { computer: "", workspace: "" },
				},
				state: "asked" as const,
				askedAt: new Date(),
				expiresAt: new Date(Date.now() + 60_000),
			}))
		);
		okResult(
			await world.a.machine.call(
				"coord.resolve",
				{ op: "send", computerId: world.b.deviceId, sessionId: "ses_target" },
				{ sessionId: "ses_caller" }
			)
		);
		await settled();
		expect(await asksCounted()).toBe(0);
		// An Ask session is still stopped there.
		await caller("ask", "ask", "ses_asking");
		expect(
			errOf(
				await world.a.machine.call(
					"coord.resolve",
					{ op: "send", computerId: world.b.deviceId, sessionId: "ses_target" },
					{ sessionId: "ses_asking" }
				)
			).code
		).toBe("limit");
	});
});

describe("a target on the user's own settings", () => {
	/** A third computer whose default agent runs on the user's own settings. */
	async function ownTarget() {
		const m = await world.connect(world.owner, "own-box", { agentSetup: true });
		const theirs = seedSession(m, { id: "ses_own", title: "Theirs" });
		m.machine.onOp("agents.list", () => ({
			agents: [
				{
					engine: "opencode",
					name: "opencode",
					backend: theirs.backend,
					default: true,
					state: "ready",
					skill: true,
					setup: "own",
				},
			],
		}));
		return m;
	}

	it("is a card on Auto, saying so, and runs on Allow as a local spawn does", async () => {
		const m = await ownTarget();
		await caller("auto", "auto");
		const id = await carded({ computerId: m.deviceId, sessionId: "ses_own" });
		expect((await ticketOf(id))?.facts.ownSetup).toBe(true);

		await caller("allow", "allow", "ses_free");
		await settled({ computerId: m.deviceId, sessionId: "ses_own" }, "ses_free");
	});
});

describe("what outlives a change or a stop", () => {
	const step = (id = "ses_caller") => callerStep(world.owner.user._id, world.a.deviceId, id);
	const later = (ms: number) => new Date(Date.now() + ms);
	const request = (id: string) => ({
		id,
		sessionId: "ses_caller",
		tool: "session_send",
		title: "t",
		patterns: [],
		always: [],
		metadata: { relay: true, ...meta() },
	});
	/** An ask recorded to be settled, by a Cerea that then stopped. */
	const abandoned = async (id: string) => {
		const { settle } = await recordRelayAsk(world.owner.user._id, world.a.deviceId, request(id));
		expect(settle).toBeDefined();
	};

	it("counts a lower step the computer refused, never a higher one", async () => {
		await caller("allow", "allow");
		await choose("ses_caller", "ask", later(5), world.a, { outcome: "refused" });
		await choose("ses_caller", "allow", later(10), world.a, { outcome: "refused" });
		expect(await step()).toBe("ask");
		await carded();
		expect(replies).toHaveLength(0);
		await choose("ses_caller", "allow", later(15));
		expect(await step()).toBe("allow");
	});

	it("counts Plan chosen as a mode, whatever the computer answers", async () => {
		await caller("allow", "allow", "ses_unknown_mode");
		world.a.machine.onOp("session.setMode", async () => {
			throw new Error("refused");
		});
		await expect(
			setSessionMode(
				{
					locals: world.owner.locals,
					request: new Request("http://x"),
					getClientAddress: () => "",
				} as never,
				new MachineLink(world.a.deviceId),
				world.a.deviceId,
				"ses_unknown_mode",
				"plan"
			)
		).rejects.toBeTruthy();
		expect(await step("ses_unknown_mode")).toBe("plan");
	});

	it("gives the step back once the user leaves Plan by mode", async () => {
		await caller("allow", "allow");
		await choose("ses_caller", "plan" as never, later(5), world.a, { action: "session.mode" });
		expect(await step()).toBe("plan");
		await choose("ses_caller", "build" as never, later(10), world.a, { action: "session.mode" });
		expect(await step()).toBe("allow");
	});

	it("gives a session deleted in Cerea nothing, should its computer still name it", async () => {
		await caller("allow", "allow");
		world.a.machine.onOp("session.delete", async () => ({ confirmed: true }));
		const device = await collections.codeDevices.findOne({ _id: new ObjectId(world.a.deviceId) });
		if (!device) throw new Error("no device");
		await deleteCodeSession(
			new MachineLink(world.a.deviceId),
			{ _id: device._id, userId: world.owner.user._id, backends: device.backends },
			"ses_caller"
		);
		await caller("allow");
		expect(await step()).toBeNull();
	});

	it("nor one whose computer did not confirm the delete", async () => {
		await caller("allow", "allow");
		await expect(
			deleteCodeSession(
				{ sessionDelete: async () => ({}) } as never,
				{
					_id: new ObjectId(world.a.deviceId),
					userId: world.owner.user._id,
					backends: [{ id: "acp:goose" }] as never,
				},
				"ses_caller"
			)
		).rejects.toBeTruthy();
		expect(await step()).toBeNull();
	});

	it("gives a spawned session nothing once its spawner is lowered on the computer", async () => {
		await caller("ask", "allow", "ses_root");
		seedSession(world.a, {
			id: "ses_child",
			permissionMode: "allow",
			spawnedBy: { sessionId: "ses_root", title: "t" },
		});
		expect(await step("ses_child")).toBeNull();
	});

	it("refuses a call allowed before the user lowered the session", async () => {
		await caller("allow", "allow");
		const id = await settled();
		await choose("ses_caller", "ask", later(5));
		expect(errOf(await callSend(id)).message).toContain("permissions changed");
		expect(world.b.machine.model.coordInbox).toHaveLength(0);
	});

	it("never settles an ask that became the user's card", async () => {
		await caller("allow", "ask");
		const id = await carded();
		const ticket = await ticketOf(id);
		if (!ticket) throw new Error("no ticket");
		expect(await settleTicket(world.owner.user._id, ticket, "rule")).toBeNull();
		await answerable(id);
	});

	it("makes an ask Cerea stopped on a counted card, when it is sent again", async () => {
		await caller("allow", "allow");
		await abandoned("gp_again");
		await raiseRelayAsk(world.a, "ses_caller", meta(), { id: "gp_again" });
		await vi.waitFor(async () => expect((await ticketOf("gp_again"))?.settling).toBeUndefined());
		await vi.waitFor(() => expect(isAskHeld("gp_again")).toBe(false));
		expect(await asksCounted()).toBe(1);
		expect(replies).toHaveLength(0);
		await answerable("gp_again");
	});

	it("makes an ask Cerea stopped on a counted card, when it is only listed", async () => {
		await caller("allow", "allow");
		await abandoned("gp_listed");
		await primeRelayCards(world.a.deviceId, [request("gp_listed")]);
		expect(relayViewFor(request("gp_listed"))).toMatchObject({ approvable: true });
		expect(await asksCounted()).toBe(1);
		// Stopped after the approval: nothing is left for the user to approve.
		await abandoned("gp_minted");
		const ticket = await ticketOf("gp_minted");
		if (!ticket) throw new Error("no ticket");
		expect(await settleTicket(world.owner.user._id, ticket, "rule")).not.toBeNull();
		await primeRelayCards(world.a.deviceId, [request("gp_minted")]);
		expect(relayViewFor(request("gp_minted"))).toMatchObject({ approvable: false });
		await expect(
			recordRelayAsk(world.owner.user._id, world.a.deviceId, request("gp_minted"))
		).rejects.toThrow("can no longer be approved");
	});

	it("settles only so many asks of one computer a minute; the next is a card", async () => {
		await caller("allow", "allow");
		await collections.codeRelayEvents.insertMany(
			Array.from({ length: LIMITS.settledPerComputerPerMinute }, () => ({
				_id: new ObjectId(),
				kind: "settle" as const,
				userId: world.owner.user._id,
				deviceId: world.a.deviceId,
				at: new Date(),
			}))
		);
		await answerable(await carded());
	});
});
