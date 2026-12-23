import { afterEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
	subscribers: 0,
	unsubscribed: 0,
	noteSubs: 0,
	noteUnsubs: 0,
	releaseSubs: 0,
	releaseUnsubs: 0,
	/** Subagents of the watched session, and what each one's snapshot holds pending. */
	children: [] as { id: string; title: string }[],
	childQuestions: [] as unknown[],
	// Called inside `withFiles`' await window, to close the stream between its steps.
	onFiles: undefined as undefined | (() => void),
}));

vi.mock("#lib/server/code/machines.ts", () => ({
	MachineLink: class {
		async sessionChildren() {
			return { sessions: m.children };
		}
		async sessionSync({ sessionId }: { sessionId: string }) {
			const questions = sessionId === "s1" ? [] : m.childQuestions;
			return { epoch: "e1", seq: 3, snapshot: { permissions: [], questions } };
		}
	},
	subscribeDeviceConnection: () => () => {},
	subscribeSessionTree: () => {
		m.subscribers++;
		return () => {
			m.unsubscribed++;
		};
	},
}));
vi.mock("#lib/server/codeDevices.ts", () => ({
	requireCodeAgents: vi.fn(async () => undefined),
	getPairedDevice: vi.fn(async () => ({ _id: "dev1", backends: [] })),
}));
vi.mock("#lib/server/code/machineTimeline.ts", () => ({
	eventToUpdates: vi.fn(() => []),
	foldEnvelopeEvents: vi.fn(() => ({
		updates: [],
		userMessageIds: new Map(),
		commandMarkers: new Map(),
	})),
	lastAssistantErrorOf: vi.fn(() => undefined),
	providerRefusalReason: vi.fn(),
	trackedErrorReason: vi.fn(),
	newThinkingState: vi.fn(() => ({ held: new Map() })),
	partDiverges: vi.fn(() => false),
	seedThinking: vi.fn(),
	permissionRequestToUpdate: vi.fn(),
	questionRequestedToUpdate: vi.fn((event, child) => ({ type: "question", event, child })),
	snapshotToUpdates: vi.fn(() => [{ type: "user", text: "hi", messageId: "m1" }]),
	userMessageIdsOf: vi.fn(() => new Map()),
	commandMarkersOf: vi.fn(() => new Map()),
}));
vi.mock("#lib/server/review/wording.ts", () => ({
	onReviewNote: () => {
		m.noteSubs++;
		return () => {
			m.noteUnsubs++;
		};
	},
	onAskReleased: () => {
		m.releaseSubs++;
		return () => {
			m.releaseUnsubs++;
		};
	},
	reviewNoteFor: vi.fn(),
	isAskHeld: () => false,
}));
vi.mock("#lib/server/code/toolImages.ts", () => ({ toolImageUrl: vi.fn() }));
vi.mock("#lib/server/code/relay/cards.ts", () => ({
	primeRelayCards: vi.fn(async () => undefined),
}));
vi.mock("#lib/server/codeAttachments.ts", () => ({ codeAttachmentKey: () => "k" }));
vi.mock("#lib/server/files/attachmentStore.ts", () => ({
	findAttachments: vi.fn(async () => {
		m.onFiles?.();
		return [];
	}),
}));
vi.mock("#lib/server/code/stepUp.ts", () => ({ freshUntil: () => new Date(Date.now() + 1e9) }));
vi.mock("#lib/server/logger.ts", () => ({
	logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { padded } from "#lib/server/ssePad.ts";
import { GET } from "./+server.ts";

function call(signal: AbortSignal) {
	const request = new Request("http://x/api/v2/code/agents/s1/stream?device=dev1", { signal });
	return GET({
		params: { id: "s1" },
		locals: {},
		url: new URL(request.url),
		request,
	} as never) as Promise<Response>;
}

const { revertMark } = await import("#lib/server/code/reverted.ts");

describe("agent stream (bytes)", () => {
	afterEach(() => {
		vi.useRealTimers();
		m.onFiles = undefined;
		Object.assign(m, {
			children: [],
			childQuestions: [],
			subscribers: 0,
			unsubscribed: 0,
			noteSubs: 0,
			noteUnsubs: 0,
			releaseSubs: 0,
			releaseUnsubs: 0,
		});
	});

	it("sends the replay as id/event/data frames, then historyDone, then a heartbeat when idle", async () => {
		vi.useFakeTimers();
		const ac = new AbortController();
		const res = await call(ac.signal);
		const text = res.text();
		await vi.advanceTimersByTimeAsync(16_000);
		ac.abort();
		const frame = (id: string, data: object) =>
			`id: ${id}\nevent: update\ndata: ${JSON.stringify(data)}\n\n`;
		expect(await text).toBe(
			frame("e1:-1", padded({ type: "user", text: "hi", messageId: "m1" })) +
				frame(`e1:3:::${revertMark("dev1", "s1")}`, padded({ type: "historyDone" })) +
				": heartbeat\n\n"
		);
		// Every subscription made is released.
		expect(m.noteSubs).toBe(1);
		expect(m.noteUnsubs).toBe(1);
		expect(m.releaseSubs).toBe(1);
		expect(m.releaseUnsubs).toBe(1);
		expect(m.unsubscribed).toBe(1);
	});

	it("makes no review subscription, and leaks none, when the stream closed before the live tail", async () => {
		const ac = new AbortController();
		m.onFiles = () => ac.abort();
		const res = await call(ac.signal);
		expect(await res.text()).toBe("");
		expect(m.noteSubs - m.noteUnsubs).toBe(0);
		expect(m.releaseSubs - m.releaseUnsubs).toBe(0);
		expect(m.unsubscribed).toBe(1);
	});

	it("seeds a question already waiting on a subagent, once", async () => {
		vi.useFakeTimers();
		// The same request named by two snapshots is one card.
		m.children = [
			{ id: "c1", title: "Helper" },
			{ id: "c2", title: "Other" },
		];
		m.childQuestions = [{ id: "que1", questions: [] }];
		const ac = new AbortController();
		const res = await call(ac.signal);
		const text = res.text();
		await vi.advanceTimersByTimeAsync(1_000);
		ac.abort();
		const out = await text;
		expect(out.match(/"requestId":"que1"/g)).toHaveLength(1);
		expect(out).toContain('"childId":"c1"');
		expect(out.indexOf('"requestId":"que1"')).toBeLessThan(out.indexOf("historyDone"));
	});
});
