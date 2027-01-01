import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { Link, PING_MS, SILENCE_MS, backoffMs } from "../../sw/link.js";

/** A clock that runs only when told to. */
function clock() {
	let now = 0;
	let next = 1;
	const timers = new Map();
	return {
		now: () => now,
		setTimeout: (fn, ms) => (timers.set(next, { fn, at: now + ms }), next++),
		clearTimeout: (id) => timers.delete(id),
		async advance(ms) {
			const end = now + ms;
			for (;;) {
				const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
				if (!due) break;
				timers.delete(due[0]);
				now = due[1].at;
				due[1].fn();
				await settle();
			}
			now = end;
			await settle();
		},
	};
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

async function setup({ tokens = ["t1", "t2", "t3", "t4", "t5"] } = {}) {
	const time = clock();
	const sockets = [];
	class Socket {
		constructor(url, protocols) {
			Object.assign(this, { url, protocols, sent: [], readyState: 1, closed: false });
			sockets.push(this);
		}
		send(text) {
			this.sent.push(JSON.parse(text));
		}
		close() {
			this.closed = true;
		}
		receive(frame) {
			this.onmessage({ data: JSON.stringify(frame) });
		}
		async open(features = { machineCalls: [], browserPipe: 1 }) {
			this.onopen();
			this.receive({ type: "connected" });
			this.receive({ type: "welcome", deviceId: "d", status: "paired", features });
		}
	}
	const log = { states: [], frames: [], down: 0, revoked: [], asked: [] };
	let index = 0;
	const link = new Link({
		url: "wss://c/api/v2/code/browser",
		auth: {
			async token({ newerThan } = {}) {
				log.asked.push(newerThan);
				if (newerThan && tokens[index] === newerThan) index++;
				return { accessToken: tokens[index], machineId: "m" };
			},
		},
		describe: async () => ({ name: "Chrome on Linux", hello: { type: "hello" } }),
		onState: (state, detail) => log.states.push([state, detail]),
		onBrowserFrame: (frame) => log.frames.push(frame),
		onDown: () => log.down++,
		onRevoked: (reason, removed) => log.revoked.push({ reason, removed }),
		WebSocket: Socket,
		random: () => 0.5,
		setTimeout: time.setTimeout,
		clearTimeout: time.clearTimeout,
		now: time.now,
	});
	link.start();
	await settle();
	return { link, sockets, log, time };
}

const close = async (socket, code, reason = "") => {
	socket.onclose({ code, reason });
	await settle();
};

test("connect, hello, welcome, ping, then the pipe and unsupported requests", async () => {
	const { link, sockets, log, time } = await setup();
	const [socket] = sockets;
	assert.deepEqual(socket.protocols, ["pystino-machine.v1"]);
	await socket.open();
	assert.deepEqual(socket.sent, [
		{ type: "connect", token: "t1", machineId: "m", machineName: "Chrome on Linux" },
		{ type: "hello" },
	]);
	assert.equal(link.state, "online");
	await time.advance(PING_MS);
	assert.deepEqual(socket.sent.at(-1), { type: "ping" });
	socket.receive({ type: "browser", sessionId: "s", open: { protocolVersion: 3 } });
	assert.equal(log.frames.length, 1);
	socket.receive({ type: "req", id: "1", op: "session.list" });
	assert.equal(socket.sent.at(-1).error.code, "unsupported");
	link.sendAuth("t1");
	assert.notEqual(socket.sent.at(-1).type, "auth");
	link.sendAuth("t2");
	assert.deepEqual(socket.sent.at(-1), { type: "auth", token: "t2" });
});

test("sixty seconds of silence is a dead connection; anything received keeps it", async () => {
	const { link, sockets, log, time } = await setup();
	await sockets[0].open();
	await time.advance(SILENCE_MS - 1000);
	sockets[0].receive({ type: "pong" });
	await time.advance(SILENCE_MS - 1000);
	assert.equal(link.state, "online");
	await time.advance(2000);
	assert.ok(sockets[0].closed);
	assert.equal(log.down, 1);
	await time.advance(2000);
	assert.equal(sockets.length, 2);
});

test("reconnect backs off from 1 s to 30 s with jitter, and starts over after a stable minute", async () => {
	assert.equal(
		backoffMs(0, () => 0),
		500
	);
	assert.equal(
		backoffMs(0, () => 1),
		1000
	);
	assert.equal(
		backoffMs(20, () => 1),
		30_000
	);
	const { sockets, time } = await setup();
	for (const [i, wait] of [750, 1500, 3000, 6000].entries()) {
		await close(sockets[i], 1006);
		await time.advance(wait - 1);
		assert.equal(sockets.length, i + 1);
		await time.advance(1);
		assert.equal(sockets.length, i + 2);
	}
	const socket = sockets.at(-1);
	await socket.open();
	for (let i = 0; i < 4; i++) {
		await time.advance(20_000);
		socket.receive({ type: "pong" });
	}
	await close(socket, 1013);
	await time.advance(750);
	assert.equal(sockets.length, 6);
});

test("4401: renew and redial at once, three times at most", async () => {
	const { sockets, log, time } = await setup();
	for (let i = 0; i < 3; i++) {
		await sockets[i].open();
		await close(sockets[i], 4401);
		assert.equal(sockets.length, i + 2, "no wait");
		assert.equal(log.asked.at(-1), `t${i + 1}`);
	}
	sockets[3].onopen();
	await close(sockets[3], 4401);
	assert.equal(sockets.length, 4, "now it waits");
	await time.advance(1000);
	assert.equal(sockets.length, 5);
});

test("4401: after retryNow, refusals are counted anew", async () => {
	const { link, sockets, log } = await setup();
	// Past the three renewals, as when none of them could be made.
	for (let i = 0; i < 4; i++) {
		sockets[i].onopen();
		await close(sockets[i], 4401);
	}
	assert.equal(link.state, "waiting");
	link.retryNow();
	await settle();
	assert.equal(sockets.length, 5);
	sockets[4].onopen();
	await close(sockets[4], 4401);
	assert.equal(sockets.length, 6, "no wait");
	assert.equal(log.asked.at(-1), sockets[4].sent[0].token, "a newer token is asked for");
});

test("4403 is a sign-out, 4404 is told and retried, 4409 and 4000 stop", async () => {
	let made = await setup();
	await made.sockets[0].open();
	await close(made.sockets[0], 4403, "revoked");
	await made.time.advance(120_000);
	assert.equal(made.log.revoked.length, 1);
	assert.equal(made.log.revoked[0].removed, true);
	assert.equal(made.sockets.length, 1);

	made = await setup();
	await close(made.sockets[0], 4404);
	assert.equal(made.link.state, "not_allowed");
	await made.time.advance(1000);
	assert.equal(made.sockets.length, 2);

	for (const [status, state] of [
		[4409, "replaced"],
		[4000, "update"],
	]) {
		made = await setup();
		await close(made.sockets[0], status, status === 4000 ? "unsupported connect frame" : "");
		await made.time.advance(120_000);
		assert.equal(made.link.state, state);
		assert.equal(made.sockets.length, 1);
		assert.ok(!made.link.idle);
	}
});

test("a 4000 before connected is retried unless it refuses the frame; after, it stops", async () => {
	for (const reason of ["expected a connect frame", "wait for connected"]) {
		const { link, sockets, time } = await setup();
		sockets[0].onopen();
		await close(sockets[0], 4000, reason);
		assert.equal(link.state, "waiting", reason);
		await time.advance(1000);
		assert.equal(sockets.length, 2, reason);
	}
	const { link, sockets, time } = await setup();
	await sockets[0].open();
	await close(sockets[0], 4000, "expected a connect frame");
	await time.advance(120_000);
	assert.equal(link.state, "update");
	assert.equal(sockets.length, 1);
});

test("a hello that came too late is tried again, whenever its 4000 arrives", async () => {
	const { link, sockets, time } = await setup();
	await sockets[0].open();
	await close(sockets[0], 4000, "expected a hello frame");
	assert.equal(link.state, "waiting");
	await time.advance(1000);
	assert.equal(sockets.length, 2);
});

test("a welcome without the pipe, or with a newer one, asks for an update", async () => {
	for (const [features, words] of [
		[undefined, /administrator to update Cerea/],
		[{ machineCalls: [] }, /administrator to update Cerea/],
		[{ machineCalls: [], browserPipe: 2 }, /Update the Cerea extension/],
	]) {
		const { link, sockets, log } = await setup();
		sockets[0].onopen();
		sockets[0].receive({ type: "connected" });
		sockets[0].receive({ type: "welcome", features });
		assert.equal(link.state, "update");
		assert.match(log.states.at(-1)[1], words);
		assert.ok(sockets[0].closed);
	}
});

test("stopping closes the socket and reconnects nothing", async () => {
	const { link, sockets, log, time } = await setup();
	await sockets[0].open();
	link.stop();
	await time.advance(120_000);
	assert.equal(sockets.length, 1);
	assert.equal(log.down, 1);
	assert.equal(link.state, "off");
});

// The frames Cerea's own tests read (agent/protocol-fixtures).
const fixtures = new URL("../../../agent/protocol-fixtures/frames/", import.meta.url);
test("the frames sent match the shared protocol fixtures", async () => {
	const keys = (name) =>
		Object.keys(JSON.parse(fs.readFileSync(new URL(name, fixtures), "utf8")).frame).sort();
	const { sockets, time } = await setup();
	await sockets[0].open();
	await time.advance(PING_MS);
	assert.deepEqual(Object.keys(sockets[0].sent[0]).sort(), keys("connect.browser.json"));
	assert.deepEqual(Object.keys(sockets[0].sent.at(-1)).sort(), keys("ping.browser.json"));
});
