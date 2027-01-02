/**
 * The one stream of everything that happens to a user (ADR 0169, section 8): ids and states, no
 * text. Each source reads its own records, so the stream is right whether or not a doorbell
 * arrived (ADR 0160): doorbells only make it look sooner. All the streams of one user in this
 * process share one reader, so another open stream costs no query. Agent sessions are not records:
 * they are read from what the links of the user's computers have said (`code/agentFeed.ts`).
 *
 * The reader outlives the request that made it, whose token it must therefore never send to the
 * gateway: a source reads records and decides nothing that would need to ask.
 */
import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { keysOfUser, ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { sseResponse, type SseWriter } from "#lib/server/sse.ts";
import { getBus, pollInterval } from "#lib/server/bus/index.ts";
import {
	agentsChannel,
	chatsChannel,
	computersChannel,
	connectorsChannel,
	liveChannelsFor,
} from "#lib/server/bus/channels.ts";
import { isListedChat } from "#lib/server/subChats/listed.ts";
import { agentFeedLeft, agentFeedOf } from "#lib/server/code/agentFeed.ts";
import { ownedComputers } from "#lib/server/code/computers.ts";
import { isMachineOnline } from "#lib/server/code/machines.ts";
import { upgradeRunView } from "#lib/galopinUpgrade.ts";
import {
	baseKey,
	connectorKey,
	loadPolicies,
	loadSwitches,
	policyIn,
} from "#lib/server/mcp/deploymentModes.ts";
import { signInIsFor } from "#lib/server/mcp/signInRow.ts";
import { getMcpServers } from "#lib/server/mcp/registry.ts";
import { authTimeFresh, freshUntil } from "#lib/server/code/stepUp.ts";
import { schedulesEnabled } from "#lib/server/schedules/limits.ts";
import { waitingStatesOf } from "#lib/server/generation/waitingMessages.ts";
import { openAsks } from "./approvals.ts";
import { onAccessEnded, takeStreamSlot } from "./streams.ts";

/** The client reconnects, and its token is checked again. */
const LIFETIME_MS = 10 * 60_000;
/** Each stream ends up to this much sooner, so that those opened together do not return so. */
const LIFETIME_SPREAD_MS = 2 * 60_000;

export const streamLifetimeMs = (random: () => number = Math.random) =>
	LIFETIME_MS - Math.floor(random() * LIFETIME_SPREAD_MS);
export const HEARTBEAT_MS = 15_000;
/** Doorbells may not drive sweeps closer together than this. */
const MIN_GAP_MS = 1_000;
/** One computer is not reported more often than this: a connection that flaps rings seldom. */
const COMPUTER_HOLD_MS = 5_000;
/** A record written while a sweep ran is read again by the next one. */
const SLACK_MS = 5_000;
/** The conversation list is read whole, so seldom unless something says it changed. */
const CHATS_POLL_MS = { up: 60_000, down: 15_000 };

const ACTIVE_REPLY = ["running", "waiting", "awaiting_input"];
const ACTIVE_TASK = ["running", "needs_user"];

/** `fresh`: only for a stream whose sign-in is recent. */
type Event = { event: string; data: object; fresh?: boolean };

/** One kind of record. `read` looks; what it returns compares and remembers, without waiting. */
interface Source {
	read(): Promise<() => Event[]>;
}

/**
 * A row that was active and is not in the answer has ended or gone. Its end can carry an older
 * `updatedAt` than the last look (another process's clock), so it is read by its id.
 */
const leftBehind = <T>(known: Map<string, T>, seen: Set<string>, active: (row: T) => boolean) =>
	[...known].filter(([key, row]) => !seen.has(key) && active(row)).map(([, row]) => row);

function replies(locals: App.Locals) {
	type Known = {
		conversationId: ObjectId;
		messageId: string;
		status: string;
		at: number;
	};
	const known = new Map<string, Known>();
	const keyOf = (row: { conversationId: ObjectId; messageId: string }) =>
		`${row.conversationId}:${row.messageId}`;
	const ids = (row: Known) => ({
		conversationId: row.conversationId.toString(),
		messageId: row.messageId,
	});
	const projection = { conversationId: 1, messageId: 1, status: 1, updatedAt: 1 };
	let since = new Date(Date.now() - SLACK_MS);
	return {
		async read() {
			const from = since;
			const next = new Date(Date.now() - SLACK_MS);
			const docs = await collections.turnStates
				.find(
					{
						$and: [
							ownerCondition(locals),
							{ $or: [{ status: { $in: ACTIVE_REPLY as never[] } }, { updatedAt: { $gt: from } }] },
						],
					},
					{ projection }
				)
				.toArray();
			const left = leftBehind(known, new Set(docs.map(keyOf)), (row) =>
				ACTIVE_REPLY.includes(row.status)
			);
			if (left.length) {
				docs.push(
					...(await collections.turnStates
						.find(
							{
								$and: [
									ownerCondition(locals),
									{
										$or: left.map(({ conversationId, messageId }) => ({
											conversationId,
											messageId,
										})),
									},
								],
							},
							{ projection }
						)
						.toArray())
				);
			}
			return () => {
				since = next;
				const events: Event[] = [];
				const seen = new Set<string>();
				for (const doc of docs) {
					const key = keyOf(doc);
					seen.add(key);
					const row = {
						conversationId: doc.conversationId,
						messageId: doc.messageId,
						status: doc.status,
						at: doc.updatedAt.getTime(),
					};
					const before = known.get(key);
					known.set(key, row);
					// A finished reply that finished again between two looks is another end.
					const active = ACTIVE_REPLY.includes(row.status);
					if (before?.status === row.status && (active || before.at === row.at)) continue;
					events.push({ event: "reply", data: { ...ids(row), state: row.status } });
				}
				for (const key of known.keys()) if (!seen.has(key)) known.delete(key);
				return events;
			};
		},
		snapshot: () =>
			[...known.values()]
				.filter((row) => ACTIVE_REPLY.includes(row.status))
				.map((row) => ({ ...ids(row), state: row.status })),
	};
}

function approvals(locals: App.Locals) {
	let known = new Map<string, string>();
	let read = false;
	return {
		async read() {
			const now = new Map(
				(await openAsks(locals)).map(({ row }) => [
					row.elicitationId,
					row.conversationId.toString(),
				])
			);
			return () => {
				const events: Event[] = [];
				const event = (id: string, conversationId: string, state: string) =>
					events.push({ event: "approval", data: { id, conversationId, state } });
				if (read) {
					for (const [id, conversationId] of now) {
						if (!known.has(id)) event(id, conversationId, "open");
					}
					for (const [id, conversationId] of known) {
						if (!now.has(id)) event(id, conversationId, "closed");
					}
				}
				known = now;
				read = true;
				return events;
			};
		},
		snapshot: () => [...known].map(([id, conversationId]) => ({ id, conversationId })),
	};
}

function tasks(locals: App.Locals) {
	const known = new Map<string, { id: ObjectId; conversationId: string; state: string }>();
	let since = new Date(Date.now() - SLACK_MS);
	return {
		async read() {
			const user = locals.user;
			if (!user) return () => [];
			const from = since;
			const next = new Date(Date.now() - SLACK_MS);
			const userId = await ownerFilterValue(user._id);
			const projection = { conversationId: 1, state: 1 };
			const docs = await collections.backgroundTasks
				.find(
					{
						userId,
						$or: [{ state: { $in: ACTIVE_TASK as never[] } }, { updatedAt: { $gt: from } }],
					},
					{ projection }
				)
				.toArray();
			const left = leftBehind(known, new Set(docs.map((doc) => doc._id.toString())), (row) =>
				ACTIVE_TASK.includes(row.state)
			);
			if (left.length) {
				docs.push(
					...(await collections.backgroundTasks
						.find({ _id: { $in: left.map((row) => row.id) }, userId }, { projection })
						.toArray())
				);
			}
			return () => {
				since = next;
				const events: Event[] = [];
				const seen = new Set<string>();
				for (const doc of docs) {
					const id = doc._id.toString();
					seen.add(id);
					const value = { conversationId: doc.conversationId.toString(), state: doc.state };
					if (known.get(id)?.state !== doc.state) {
						events.push({ event: "task", data: { id, ...value } });
					}
					known.set(id, { id: doc._id, ...value });
				}
				for (const id of known.keys()) if (!seen.has(id)) known.delete(id);
				return events;
			};
		},
		snapshot: () =>
			[...known]
				.filter(([, task]) => ACTIVE_TASK.includes(task.state))
				.map(([id, { conversationId, state }]) => ({ id, conversationId, state })),
	};
}

/** Messages waiting for a reply to end (ADR 0172): per chat, their ids and states. */
function waitingMessages(locals: App.Locals) {
	let known = new Map<string, { id: string; state: string }[]>();
	let read = false;
	return {
		async read() {
			const now = new Map<string, { id: string; state: string }[]>();
			for (const row of await waitingStatesOf(ownerCondition(locals))) {
				const key = row.conversationId.toString();
				now.set(key, [...(now.get(key) ?? []), { id: row.id, state: row.state }]);
			}
			return () => {
				const events: Event[] = [];
				if (read) {
					for (const conversationId of new Set([...known.keys(), ...now.keys()])) {
						const messages = now.get(conversationId) ?? [];
						if (JSON.stringify(known.get(conversationId) ?? []) === JSON.stringify(messages)) {
							continue;
						}
						events.push({ event: "waiting_messages", data: { conversationId, messages } });
					}
				}
				known = now;
				read = true;
				return events;
			};
		},
		snapshot: () => [...known].map(([conversationId, messages]) => ({ conversationId, messages })),
	};
}

/** What agents do, on the user's own computers: shown to a recent sign-in only. */
function agentSessions(locals: App.Locals) {
	let known: ReturnType<typeof agentFeedOf> | undefined;
	return {
		read(): Event[] {
			if (!locals.user) return [];
			const now = agentFeedOf(keysOfUser(locals.user).map(String));
			const before = known;
			known = now;
			if (!before) return [];
			const events: Event[] = [];
			const send = (event: string, data: object) => events.push({ event, data, fresh: true });
			for (const [key, ask] of before.asks) {
				if (!now.asks.has(key)) send("agent_approval", { ...ask, state: "closed" });
			}
			for (const [key, ask] of now.asks) {
				if (!before.asks.has(key)) send("agent_approval", { ...ask, state: "open" });
			}
			for (const [key, was] of before.agents) {
				if (now.agents.has(key)) continue;
				const { computerId, agentId } = was;
				send("agent", { computerId, agentId, state: agentFeedLeft(was) });
			}
			for (const [key, { computerId, agentId, state }] of now.agents) {
				if (before.agents.get(key)?.state !== state) {
					send("agent", { computerId, agentId, state });
				}
			}
			// Created, renamed or deleted: said again, whatever the state, unless said just now.
			for (const [key, touched] of now.touched) {
				if (before.touched.get(key)?.at === touched.at) continue;
				const listed = now.agents.get(key);
				const was = before.agents.get(key);
				if (listed ? was?.state !== listed.state : was) continue;
				const { computerId, agentId } = touched;
				send("agent", { computerId, agentId, state: listed?.state ?? agentFeedLeft(touched) });
			}
			return events;
		},
		snapshot: () => ({
			agents: [...(known?.agents.values() ?? [])].map(({ computerId, agentId, state }) => ({
				computerId,
				agentId,
				state,
			})),
			agentApprovals: [...(known?.asks.values() ?? [])],
		}),
	};
}

/** Schedules need a recent sign-in wherever they are shown, so here too. */
function scheduleRuns(locals: App.Locals, wanted: () => boolean) {
	let known: Map<string, number> | undefined;
	return {
		async read() {
			const user = locals.user;
			if (!user || !schedulesEnabled() || !wanted()) {
				return () => {
					// Runs made while no stream could see them are not news to the next one.
					known = undefined;
					return [];
				};
			}
			const rows = await collections.schedules
				.find(
					{ userId: await ownerFilterValue(user._id), lastRunAt: { $exists: true } },
					{ projection: { lastRunAt: 1, lastStatus: 1 } }
				)
				.toArray();
			return () => {
				const events: Event[] = [];
				const now = new Map<string, number>();
				for (const row of rows) {
					const id = row._id.toString();
					const at = row.lastRunAt as Date;
					now.set(id, at.getTime());
					if (known && known.get(id) !== at.getTime()) {
						const data = { scheduleId: id, status: row.lastStatus, at };
						events.push({ event: "schedule_run", data, fresh: true });
					}
				}
				known = now;
				return events;
			};
		},
	};
}

/** Every conversation of the user, so it reads the index alone and only when something says so. */
function conversationList(locals: App.Locals) {
	let known: Map<string, { title: string; archived: boolean; project: string }> | undefined;
	return {
		async read() {
			const rows = await collections.conversations
				// Only what the index holds, so that no document is fetched.
				.find(ownerCondition(locals), {
					projection: { _id: 1, title: 1, archivedAt: 1, projectId: 1, parentConversationId: 1 },
				})
				.toArray();
			return () => {
				const now = new Map(
					rows.filter(isListedChat).map((row) => [
						row._id.toString(),
						{
							title: row.title,
							archived: Boolean(row.archivedAt),
							project: row.projectId?.toString() ?? "",
						},
					])
				);
				const events: Event[] = [];
				const changed = (conversationId: string, change: string) =>
					events.push({ event: "conversation", data: { conversationId, change } });
				if (known) {
					for (const [id, conv] of now) {
						const before = known.get(id);
						if (!before) changed(id, "created");
						else {
							if (before.title !== conv.title) changed(id, "renamed");
							if (before.project !== conv.project) changed(id, "moved");
							if (before.archived !== conv.archived) {
								changed(id, conv.archived ? "archived" : "unarchived");
							}
						}
					}
					for (const id of known.keys()) if (!now.has(id)) changed(id, "deleted");
				}
				known = now;
				return events;
			};
		},
	};
}

/**
 * The connectors the user sees (not those on computers), each with what a settings screen would
 * show change: the row, the user's own sign-in or key, their switch.
 */
function connectorList(locals: App.Locals) {
	let known: Map<string, string> | undefined;
	return {
		async read() {
			const user = locals.user;
			if (!user) return () => [];
			const userId = await ownerFilterValue(user._id);
			const [rows, tokens, switches, policies] = await Promise.all([
				collections.mcpConnectors
					.find(
						{ $or: [{ userId }, { scope: "deployment" }] },
						{ projection: { updatedAt: 1, url: 1 } }
					)
					.toArray(),
				collections.mcpTokens
					.find({ userId }, { projection: { connectorId: 1, url: 1, refusedAt: 1, signedInAt: 1 } })
					.toArray(),
				loadSwitches(user._id),
				loadPolicies(),
			]);
			return () => {
				const signIns = new Map(tokens.map((t) => [t.connectorId.toString(), t]));
				const signInState = (row: (typeof rows)[number]) => {
					const t = signIns.get(row._id.toString());
					if (!t || !signInIsFor(t, row)) return "";
					return t.refusedAt ? "refused" : `held ${t.signedInAt?.getTime() ?? ""}`;
				};
				const switched = (key: string) =>
					switches.off.has(key) ? "off" : switches.on.has(key) ? "on" : "";
				const now = new Map<string, string>();
				/** One the administrator switched off is offered to nobody, so it is not there. */
				const offer = (key: string, state: string) => {
					const { mode, appsAllowed } = policyIn(policies, key);
					if (mode !== "off") now.set(key, `${state} ${switched(key)} ${mode} ${appsAllowed}`);
				};
				for (const server of getMcpServers()) offer(baseKey(server.name), "");
				for (const row of rows) {
					const id = row._id.toString();
					offer(connectorKey(id), `${row.updatedAt.getTime()} ${signInState(row)}`);
				}
				const events: Event[] = [];
				const changed = (connectorId: string, change: string) =>
					events.push({ event: "connector", data: { connectorId, change } });
				if (known) {
					for (const [id, state] of now) {
						if (!known.has(id)) changed(id, "created");
						else if (known.get(id) !== state) changed(id, "changed");
					}
					for (const id of known.keys()) if (!now.has(id)) changed(id, "deleted");
				}
				known = now;
				return events;
			};
		},
	};
}

/**
 * The user's computers, each with what `GET /computers` would show change. Not when it was last
 * seen or last listed: a heartbeat says nothing new. No right is looked at, since that would ask
 * the gateway: the event is the id of the user's own computer and no more, and what they may see of
 * it is decided when they read the list.
 */
function computerList(locals: App.Locals, holdMs: number, later: () => void) {
	let known: Map<string, string> | undefined;
	const reported = new Map<string, number>();
	let timer: ReturnType<typeof setTimeout> | undefined;
	return {
		async read() {
			const user = locals.user;
			if (!user) return () => [];
			const devices = await ownedComputers(user._id);
			return () => {
				const now = new Map(
					devices.map((device) => {
						const run = upgradeRunView(device.upgradeRun, new Date(), device.agentVersion);
						return [
							device._id.toString(),
							JSON.stringify([
								isMachineOnline(device._id.toString()),
								device.status,
								device.name,
								device.machine,
								device.agentsOffAt,
								device.neverReview,
								device.revokedAt,
								device.enrolledIssuer,
								device.agentOs,
								device.agentVersion,
								device.agentContainer,
								device.agentUpgrade,
								run && [run.state, run.startedAt],
								device.browserDefault,
								device.mcpServers,
							]),
						];
					})
				);
				if (!known) {
					known = now;
					return [];
				}
				const events: Event[] = [];
				let wait = Infinity;
				for (const id of new Set([...known.keys(), ...now.keys()])) {
					const state = now.get(id);
					if (known.get(id) === state) continue;
					const due = (reported.get(id) ?? 0) + holdMs - Date.now();
					// Kept as it was last reported, so the difference is found again when it is due.
					if (due > 0) {
						wait = Math.min(wait, due);
						continue;
					}
					reported.set(id, Date.now());
					if (state === undefined) known.delete(id);
					else known.set(id, state);
					events.push({ event: "computer", data: { computerId: id } });
				}
				clearTimeout(timer);
				if (wait !== Infinity) {
					timer = setTimeout(later, wait);
					timer.unref?.();
				}
				return events;
			};
		},
	};
}

export interface EventTimings {
	computerHoldMs?: number;
	minGapMs?: number;
	grantCheckMs?: number;
	random?: () => number;
}

interface Subscriber {
	/** Gets events once it has had its snapshot. */
	ready: boolean;
	fresh(): boolean;
	/** When the sign-in stops being recent. */
	freshUntil(): Date | undefined;
	/** Says that the sign-in grew old, and holds to it: the timer and the clock can disagree. */
	expire(): void;
	send(event: string, data: unknown): void;
	close(): void;
}

/** What the streams of one user share: the records as last read, and the loop that reads them. */
class UserFeed {
	private readonly subscribers = new Set<Subscriber>();
	private readonly replies;
	private readonly approvals;
	private readonly tasks;
	private readonly waiting;
	private readonly schedules;
	private readonly conversations;
	private readonly connectors;
	private connectorsChanged = false;
	private connectorsReadAt = 0;
	private readonly agents;
	private readonly computers;
	private computersChanged = false;
	private computersReadAt = 0;
	private readonly offs: (() => void)[];
	private waiters: { resolve(): void; reject(err: unknown): void }[] = [];
	private wake: (() => void) | undefined;
	private rung = false;
	/** A doorbell that is not only about connectors or computers, which have their own readers. */
	private liveRung = false;
	private liveReadAt = 0;
	private listChanged = false;
	private listReadAt = 0;
	private passedAt = 0;
	private passing = false;
	private stopped = false;

	constructor(
		private readonly key: string,
		locals: App.Locals,
		private readonly minGapMs: number,
		computerHoldMs: number
	) {
		this.replies = replies(locals);
		this.approvals = approvals(locals);
		this.tasks = tasks(locals);
		this.waiting = waitingMessages(locals);
		this.schedules = scheduleRuns(locals, () => [...this.subscribers].some((s) => s.fresh()));
		this.conversations = conversationList(locals);
		this.connectors = connectorList(locals);
		this.agents = agentSessions(locals);
		this.computers = computerList(locals, computerHoldMs, () => {
			this.computersChanged = true;
			this.ring(false);
		});
		const owner = locals.user ? { userId: locals.user._id } : { sessionId: locals.sessionId };
		// Rows of a re-keyed user ring under any of their keys.
		const owners = locals.user ? keysOfUser(locals.user).map((userId) => ({ userId })) : [owner];
		// A row re-keyed to the person key rings under it, the caller's own changes under `_id`.
		const chats = [...new Set([owner, ...owners].map(chatsChannel))];
		const bus = getBus();
		const connectors = owners.map(connectorsChannel);
		const computers = owners.map(computersChannel);
		this.offs = [
			...chats.map((channel) => bus.subscribe(channel, () => (this.listChanged = true))),
			...connectors.map((channel) =>
				bus.subscribe(channel, () => {
					this.connectorsChanged = true;
					this.ring(false);
				})
			),
			...computers.map((channel) =>
				bus.subscribe(channel, () => {
					this.computersChanged = true;
					this.ring(false);
				})
			),
			...owners.map((o) => bus.subscribe(agentsChannel(o), () => this.ring(false))),
			...[...new Set([...owners.flatMap(liveChannelsFor), ...chats])].map((channel) =>
				bus.subscribe(channel, () => this.ring())
			),
		];
		void this.run();
	}

	private ring(live = true) {
		if (live) this.liveRung = true;
		this.rung = true;
		this.wake?.();
	}

	/** Until a doorbell, a new stream, or the safety poll. */
	private idle() {
		if (this.rung || this.waiters.length || this.stopped) return;
		return new Promise<void>((resolve) => {
			const done = () => {
				clearTimeout(timer);
				this.wake = undefined;
				resolve();
			};
			const sinceLive = Date.now() - this.liveReadAt;
			const timer = setTimeout(done, Math.max(0, pollInterval("liveFeed") - sinceLive));
			timer.unref?.();
			this.wake = done;
		});
	}

	private async run() {
		while (!this.stopped) {
			await this.idle();
			const gap = this.passedAt + this.minGapMs - Date.now();
			if (gap > 0) await new Promise((resolve) => setTimeout(resolve, gap));
			if (this.stopped) return;
			const waiters = this.waiters.splice(0);
			const live =
				this.liveRung ||
				waiters.length > 0 ||
				Date.now() - this.liveReadAt >= pollInterval("liveFeed");
			this.rung = false;
			this.liveRung = false;
			this.passedAt = Date.now();
			if (live) this.liveReadAt = this.passedAt;
			this.passing = true;
			try {
				await this.pass(live);
				for (const waiter of waiters) waiter.resolve();
			} catch (err) {
				// The clients reconnect and get a new snapshot from a new reader.
				this.dispose();
				for (const waiter of [...waiters, ...this.waiters.splice(0)]) waiter.reject(err);
				logger.warn({ err }, "api_events_failed");
				for (const subscriber of [...this.subscribers]) subscriber.close();
			}
			this.passing = false;
		}
	}

	private emit(events: Event[]) {
		for (const subscriber of this.subscribers) {
			if (!subscriber.ready) continue;
			for (const { event, data, fresh } of events) {
				if (!fresh || subscriber.fresh()) subscriber.send(event, data);
			}
		}
	}

	/** `live`: whether replies, approvals, tasks and schedule runs are read too. */
	private async pass(live: boolean) {
		// From memory, so before anything that waits: a slow database does not hold it back.
		this.emit(this.agents.read());
		let ended: Event[] = [];
		if (live) {
			const [reply, ...others] = await Promise.all(
				[this.replies, this.approvals, this.tasks, this.schedules, this.waiting].map((s: Source) =>
					s.read()
				)
			);
			ended = reply();
			this.emit(ended);
			for (const apply of others) this.emit(apply());
		}
		// A finished reply may have titled its conversation.
		const due = CHATS_POLL_MS[getBus().isUp() ? "up" : "down"];
		if (this.listChanged || ended.length || Date.now() - this.listReadAt >= due) {
			this.listChanged = false;
			this.listReadAt = Date.now();
			this.emit((await this.conversations.read())());
		}
		if (this.connectorsChanged || Date.now() - this.connectorsReadAt >= due) {
			this.connectorsChanged = false;
			this.connectorsReadAt = Date.now();
			this.emit((await this.connectors.read())());
		}
		if (this.computersChanged || Date.now() - this.computersReadAt >= due) {
			this.computersChanged = false;
			this.computersReadAt = Date.now();
			this.emit((await this.computers.read())());
		}
	}

	/** Resolves once the records are current enough for a new stream's snapshot. */
	private current(): Promise<void> {
		const justRead = !this.passing && !this.rung && Date.now() - this.liveReadAt < this.minGapMs;
		if (justRead) return Promise.resolve();
		return new Promise((resolve, reject) => {
			this.waiters.push({ resolve, reject });
			this.wake?.();
		});
	}

	/** Sends the snapshot, then every change, until the returned function is called. */
	join(subscriber: Subscriber): () => void {
		this.subscribers.add(subscriber);
		let stale: ReturnType<typeof setTimeout> | undefined;
		void this.current().then(
			() => {
				if (!this.subscribers.has(subscriber)) return;
				subscriber.ready = true;
				const recent = subscriber.fresh();
				subscriber.send("snapshot", {
					replies: this.replies.snapshot(),
					approvals: this.approvals.snapshot(),
					tasks: this.tasks.snapshot(),
					waiting: this.waiting.snapshot(),
					...(recent ? this.agents.snapshot() : {}),
				});
				const until = subscriber.freshUntil();
				if (recent && until) {
					stale = setTimeout(() => subscriber.expire(), until.getTime() - Date.now() + 1);
					stale.unref?.();
				}
			},
			() => subscriber.close()
		);
		return () => {
			clearTimeout(stale);
			this.subscribers.delete(subscriber);
			if (this.subscribers.size === 0) this.dispose();
		};
	}

	private dispose() {
		if (this.stopped) return;
		this.stopped = true;
		if (feeds.get(this.key) === this) feeds.delete(this.key);
		for (const off of this.offs) off();
		this.wake?.();
	}
}

const feeds = new Map<string, UserFeed>();

function follow(locals: App.Locals, sse: SseWriter, timings: EventTimings) {
	const minGapMs = timings.minGapMs ?? MIN_GAP_MS;
	// The reader keeps the record it was made with: a user whose keys changed gets a new one.
	const key = locals.user
		? `u:${locals.user._id}:${keysOfUser(locals.user).map(String).sort().join()}`
		: `s:${locals.sessionId}`;
	let feed = feeds.get(key);
	if (!feed) {
		feed = new UserFeed(key, locals, minGapMs, timings.computerHoldMs ?? COMPUTER_HOLD_MS);
		feeds.set(key, feed);
	}
	let expired = false;
	sse.onClose(
		feed.join({
			ready: false,
			fresh: () => !expired && authTimeFresh(locals.authTime),
			freshUntil: () => locals.authTime && freshUntil(locals.authTime),
			expire: () => {
				expired = true;
				sse.send("reauth_required", { code: "reauth_required" });
			},
			send: (event, data) => sse.send(event, data),
			close: () => sse.close(),
		})
	);
}

export function eventStream(
	request: Request,
	locals: App.Locals,
	timings: EventTimings = {}
): Response {
	const release = takeStreamSlot(locals);
	return sseResponse(
		request.signal,
		(sse) => {
			sse.onClose(release);
			sse.onClose(onAccessEnded(locals, () => sse.close(), timings.grantCheckMs));
			if (!sse.closed) follow(locals, sse, timings);
		},
		{
			lifetimeMs: streamLifetimeMs(timings.random),
			idleHeartbeat: { afterMs: HEARTBEAT_MS },
			closeOnReturn: false,
			wellFormed: true,
		}
	);
}
