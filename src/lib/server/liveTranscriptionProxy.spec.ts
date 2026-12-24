import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";

vi.mock("#lib/utils/base.ts", () => ({ base: "" }));

const state = vi.hoisted(() => ({
	upstreamBase: "",
	auth: { user: { _id: "u1" }, token: "user-token" } as Record<string, unknown> | null,
	model: "live-model" as string | null,
	recorder: true,
}));

vi.mock("#lib/server/config.ts", () => ({
	config: {
		get PUBLIC_ORIGIN() {
			return "https://chat.example";
		},
		get OPENAI_BASE_URL() {
			return state.upstreamBase;
		},
	},
}));
vi.mock("#lib/server/auth.ts", () => ({
	authenticateRequest: vi.fn(async (cookies: { get(name: string): string | undefined }) =>
		cookies.get("session") === "good" ? state.auth : { user: undefined }
	),
}));
vi.mock("#lib/server/dictation.ts", () => ({ recorderAllowed: () => state.recorder }));
vi.mock("#lib/server/transcription.ts", () => ({
	resolveLiveTranscriptionModel: vi.fn(async () => state.model),
}));
const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn() }));
vi.mock("#lib/server/logger.ts", () => ({ logger: log }));

const { handleLiveTranscriptionUpgrade } = await import("./liveTranscriptionProxy");

let app: Server;
let appPort = 0;
let gateway: WebSocketServer;
let gatewayHttp: Server;
/** What the mock gateway saw on each connection. */
let seen: { headers: Record<string, unknown>; url: string; messages: string[]; closed: boolean }[];
let onGateway: (ws: WebSocket) => void;

beforeAll(async () => {
	gatewayHttp = createServer((_req, res) => res.writeHead(404).end());
	gateway = new WebSocketServer({ noServer: true });
	gatewayHttp.on("upgrade", (req, socket, head) => {
		const refusal = /^Bearer refuse-(\d+)$/.exec(String(req.headers.authorization));
		if (refusal) {
			socket.write(
				`HTTP/1.1 ${refusal[1]} Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`
			);
			socket.destroy();
			return;
		}
		gateway.handleUpgrade(req, socket, head, (ws: WebSocket) => {
			const record: (typeof seen)[number] = {
				headers: req.headers,
				url: req.url ?? "",
				messages: [],
				closed: false,
			};
			seen.push(record);
			ws.on("message", (data: Buffer | string) => record.messages.push(String(data)));
			ws.on("close", () => (record.closed = true));
			onGateway(ws);
		});
	});
	await new Promise<void>((r) => gatewayHttp.listen(0, "127.0.0.1", r));
	state.upstreamBase = `http://127.0.0.1:${(gatewayHttp.address() as AddressInfo).port}/v1`;

	app = createServer((_req, res) => res.writeHead(404).end());
	app.on("upgrade", (req, socket, head) => void handleLiveTranscriptionUpgrade(req, socket, head));
	await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
	appPort = (app.address() as AddressInfo).port;
});

afterAll(async () => {
	gateway.close();
	gatewayHttp.closeAllConnections();
	app.closeAllConnections();
	await Promise.all([new Promise((r) => gatewayHttp.close(r)), new Promise((r) => app.close(r))]);
});

beforeEach(() => {
	seen = [];
	state.auth = { user: { _id: "u1" }, token: "user-token" };
	state.model = "live-model";
	state.recorder = true;
	log.info.mockClear();
	log.warn.mockClear();
	onGateway = () => {};
});

type Outcome =
	{ ok: true; ws: WebSocket; messages: string[] } | { ok: false; status: number | undefined };

function connect(
	headers: Record<string, string> = { Origin: "https://chat.example", Cookie: "session=good" },
	path = "/api/transcribe/live"
): Promise<Outcome> {
	return new Promise((resolve) => {
		const ws = new WebSocket(`ws://127.0.0.1:${appPort}${path}`, { headers });
		const messages: string[] = [];
		ws.on("message", (data: Buffer | string) => messages.push(String(data)));
		ws.on("open", () => resolve({ ok: true, ws, messages }));
		ws.on("unexpected-response", (_req: unknown, res: { statusCode?: number }) =>
			resolve({ ok: false, status: res.statusCode })
		);
		ws.on("error", () => resolve({ ok: false, status: undefined }));
	});
}

const closed = (ws: WebSocket) =>
	new Promise<number>((resolve) => ws.on("close", (code: number) => resolve(code)));

const append = (audio: string) => JSON.stringify({ type: "input_audio_buffer.append", audio });
/** 100 ms of pcm16 at 24 kHz, as base64. */
const chunk = Buffer.alloc(4800).toString("base64");

describe("live transcription proxy: who may connect", () => {
	it("refuses an upgrade without a session cookie", async () => {
		const out = await connect({ Origin: "https://chat.example" });
		expect(out).toEqual({ ok: false, status: 401 });
		expect(seen).toHaveLength(0);
	});

	it("refuses a cookie the app does not know", async () => {
		const out = await connect({ Origin: "https://chat.example", Cookie: "session=forged" });
		expect(out).toEqual({ ok: false, status: 401 });
		expect(seen).toHaveLength(0);
	});

	it("refuses another origin and a missing origin", async () => {
		expect(await connect({ Origin: "https://evil.example", Cookie: "session=good" })).toEqual({
			ok: false,
			status: 403,
		});
		expect(await connect({ Cookie: "session=good" })).toEqual({ ok: false, status: 403 });
		expect(seen).toHaveLength(0);
	});

	it("refuses a signed-in user with no gateway token", async () => {
		state.auth = { user: { _id: "u1" } };
		expect(await connect()).toEqual({ ok: false, status: 401 });
	});

	it("answers 503 while the sign-in cannot be checked", async () => {
		state.auth = { unverified: true } as never;
		expect(await connect()).toEqual({ ok: false, status: 503 });
	});

	it("answers 409 when the model has no live mode, so the composer records a file", async () => {
		state.model = null;
		expect(await connect()).toEqual({ ok: false, status: 409 });
		expect(seen).toHaveLength(0);
	});

	it("answers 403 when dictation by a model is off", async () => {
		state.recorder = false;
		expect(await connect()).toEqual({ ok: false, status: 403 });
	});

	it("maps every refusal the gateway makes before it accepts to file mode, and busy to 429", async () => {
		for (const [gatewayStatus, expected] of [
			[401, 409],
			[400, 409],
			[403, 409],
			[404, 409],
			[409, 409],
			[429, 429],
		] as const) {
			state.auth = { user: { _id: "u1" }, token: `refuse-${gatewayStatus}` };
			expect(await connect()).toEqual({ ok: false, status: expected });
		}
	});

	it("puts the resolved model, url-encoded, on the gateway URL and in session.update", async () => {
		state.model = "org/live model";
		const out = await connect();
		if (!out.ok) throw new Error("did not connect");
		await vi.waitFor(() => expect(seen[0]?.messages).toHaveLength(1));
		expect(seen[0].url).toBe("/v1/realtime?intent=transcription&model=org%2Flive%20model");
		const update = JSON.parse(seen[0].messages[0]);
		expect(update.session.input_audio_transcription.model).toBe("org/live model");
		// Nothing the gateway refuses: no prompt, no delay, no server turn detection.
		expect(update.session.input_audio_transcription).not.toHaveProperty("prompt");
		expect(update.session).not.toHaveProperty("delay");
		expect(update.session.turn_detection).toBeNull();
		out.ws.close();
	});
});

describe("live transcription proxy: relay", () => {
	it("dials the gateway as the user, configures the session, and relays both ways", async () => {
		onGateway = (ws) => {
			ws.send(JSON.stringify({ type: "session.created" }));
			ws.on("message", (data: Buffer | string) => {
				if (String(data).includes("input_audio_buffer.append")) {
					ws.send(
						JSON.stringify({
							type: "conversation.item.input_audio_transcription.delta",
							delta: "hello",
						})
					);
				}
			});
		};
		const out = await connect();
		if (!out.ok) throw new Error("did not connect");
		out.ws.send(append(chunk));
		await vi.waitFor(() => expect(out.messages.length).toBeGreaterThanOrEqual(2));
		expect(JSON.parse(out.messages[1])).toMatchObject({ delta: "hello" });

		const gw = seen[0];
		expect(gw.headers.authorization).toBe("Bearer user-token");
		expect(gw.url).toBe("/v1/realtime?intent=transcription&model=live-model");
		expect(JSON.parse(gw.messages[0])).toMatchObject({
			type: "session.update",
			session: {
				input_audio_format: "pcm16",
				input_audio_transcription: { model: "live-model" },
			},
		});
		expect(JSON.parse(gw.messages[1])).toMatchObject({ type: "input_audio_buffer.append" });
		out.ws.close();
	});

	it("forwards the language, and only the audio events and the end request", async () => {
		const out = await connect(undefined, "/api/transcribe/live?language=it");
		if (!out.ok) throw new Error("did not connect");
		out.ws.send(JSON.stringify({ type: "session.update", session: { model: "other" } }));
		out.ws.send(JSON.stringify({ type: "response.create" }));
		out.ws.send("not json");
		out.ws.send(append(chunk));
		out.ws.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
		out.ws.send(JSON.stringify({ type: "pystino.session.end" }));
		await vi.waitFor(() => expect(seen[0].messages).toHaveLength(4));
		const types = seen[0].messages.map((m) => JSON.parse(m).type);
		expect(types).toEqual([
			"session.update",
			"input_audio_buffer.append",
			"input_audio_buffer.commit",
			"pystino.session.end",
		]);
		expect(JSON.parse(seen[0].messages[0]).session.input_audio_transcription).toEqual({
			model: "live-model",
			language: "it",
		});
		out.ws.close();
	});

	it("closes the gateway side when the browser leaves", async () => {
		const out = await connect();
		if (!out.ok) throw new Error("did not connect");
		await vi.waitFor(() => expect(seen).toHaveLength(1));
		out.ws.close(1000);
		await vi.waitFor(() => expect(seen[0].closed).toBe(true));
	});

	it("closes the browser side when the gateway goes away", async () => {
		let gwSocket: WebSocket | undefined;
		onGateway = (ws) => (gwSocket = ws);
		const out = await connect();
		if (!out.ok) throw new Error("did not connect");
		const done = closed(out.ws);
		await vi.waitFor(() => expect(gwSocket).toBeDefined());
		gwSocket?.close(1011, "boom");
		expect(await done).toBe(1011);
	});

	it("refuses a binary frame and an oversized frame", async () => {
		const binary = await connect();
		if (!binary.ok) throw new Error("did not connect");
		const binaryClosed = closed(binary.ws);
		binary.ws.send(Buffer.from([1, 2, 3]));
		expect(await binaryClosed).toBe(1003);

		const big = await connect();
		if (!big.ok) throw new Error("did not connect");
		const bigClosed = closed(big.ws);
		big.ws.send(append("A".repeat(70 * 1024)));
		expect(await bigClosed).toBe(1009);
		await vi.waitFor(() => expect(seen.every((s) => s.closed)).toBe(true));
	});

	it("refuses audio arriving much faster than it is spoken", async () => {
		const out = await connect();
		if (!out.ok) throw new Error("did not connect");
		const done = closed(out.ws);
		// 1 s of audio per frame, ten times in a row: far past the burst allowance.
		const second = Buffer.alloc(48_000).toString("base64");
		for (let i = 0; i < 10; i++) out.ws.send(append(second));
		expect(await done).toBe(1008);
		expect(out.messages.some((m) => m.includes('"type":"error"'))).toBe(true);
	});

	it("stores and logs no audio: only metadata", async () => {
		const out = await connect();
		if (!out.ok) throw new Error("did not connect");
		out.ws.send(append(chunk));
		await vi.waitFor(() => expect(seen[0].messages).toHaveLength(2));
		out.ws.close();
		await vi.waitFor(() => expect(log.info).toHaveBeenCalled());
		const logged = JSON.stringify([...log.info.mock.calls, ...log.warn.mock.calls]);
		expect(logged).not.toContain(chunk.slice(0, 40));
		expect(logged).not.toContain("user-token");
		const [fields] = log.info.mock.calls.at(-1) as [Record<string, unknown>];
		expect(fields).toMatchObject({
			userId: "u1",
			model: "live-model",
			audioBytes: 4800,
			frames: 1,
		});
	});
});
