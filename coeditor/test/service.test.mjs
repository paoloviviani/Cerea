import { test } from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import { createService, newRoom } from "../src/server.mjs";
import { checkOperation } from "../src/ops.mjs";

const TOKEN = "t".repeat(40);
const CONFIG = { documentType: "word", token: "signed", document: { key: "k" } };

/**
 * A launcher with no browser: it "opens" the host page like the real one would (a GET that must be
 * accepted from loopback) and then plays the plugin, answering operations from a small fake document.
 */
function fakeLauncher(state) {
	return async (room, hostUrl) => {
		const page = await fetch(hostUrl);
		state.hostStatus = page.status;
		state.hostHtml = await page.text();
		const ws = new WebSocket(
			`${hostUrl.replace(/\/host\/.*/, "")}/bus?room=${room}`.replace("http", "ws")
		);
		await new Promise((resolve) => ws.on("open", resolve));
		ws.send(JSON.stringify({ hello: true }));
		ws.on("message", (raw) => {
			const msg = JSON.parse(raw.toString());
			state.calls.push(msg);
			if (msg.op === "signature") {
				state.signatures = (state.signatures ?? 0) + 1;
				return ws.send(
					JSON.stringify({ id: msg.id, result: state.signature?.(state.signatures) ?? "1:10" })
				);
			}
			if (msg.op === "read_word")
				return ws.send(JSON.stringify({ id: msg.id, result: ["Title", "Body text"] }));
			if (msg.args?.find === "miss-zero") return ws.send(JSON.stringify({ id: msg.id, result: 0 }));
			if (msg.args?.find === "boom")
				return ws.send(JSON.stringify({ id: msg.id, error: "editor said no" }));
			ws.send(JSON.stringify({ id: msg.id, result: 1 }));
		});
		return { close: async () => ((state.closed += 1), ws.close()) };
	};
}

async function start(extra = {}) {
	const state = { calls: [], closed: 0, hostStatus: 0, hostHtml: "" };
	const logs = [];
	const service = createService({
		token: TOKEN,
		launch: fakeLauncher(state),
		log: (event, fields) => logs.push({ event, ...fields }),
		// The wait for a pause in the user's typing is tested on its own below.
		quietMs: 0,
		...extra,
	});
	const port = await service.listen(0, "127.0.0.1");
	const base = `http://127.0.0.1:${port}`;
	const api = (path, init = {}) =>
		fetch(base + path, {
			...init,
			headers: {
				authorization: `Bearer ${TOKEN}`,
				"content-type": "application/json",
				...(init.headers ?? {}),
			},
		});
	return { service, state, logs, base, api };
}

const join = (api, room = newRoom(), config = CONFIG) =>
	api("/v1/participants", {
		method: "POST",
		body: JSON.stringify({
			room,
			apiUrl: "http://ds.test/web-apps/apps/api/documents/api.js",
			config,
		}),
	}).then(async (res) => ({ res, room, body: await res.json() }));

test("every call but the browser's and the health check needs the token", async () => {
	const { service, base } = await start();
	try {
		for (const [method, path] of [
			["GET", "/v1/info"],
			["POST", "/v1/participants"],
			["GET", "/v1/participants/x/text"],
		]) {
			assert.equal((await fetch(base + path, { method })).status, 401);
			assert.equal(
				(
					await fetch(base + path, {
						method,
						headers: { authorization: `Bearer ${"x".repeat(40)}` },
					})
				).status,
				401
			);
		}
		assert.equal((await fetch(`${base}/health`)).status, 200);
		assert.equal((await fetch(`${base}/host/${newRoom()}`)).status, 404);
	} finally {
		await service.stop();
	}
});

test("joins a document with the signed configuration, applies typed operations, reads, leaves", async () => {
	const { service, state, api, logs } = await start();
	try {
		const { res, room, body } = await join(api);
		assert.equal(res.status, 201);
		assert.equal(body.editor, "word");
		assert.equal(state.hostStatus, 200);
		// The browser's page carries the signed config and the editor script, and escapes markup.
		assert.match(state.hostHtml, /"token":"signed"/);
		assert.match(state.hostHtml, /api\.js/);
		const ops = await api(`/v1/participants/${room}/ops`, {
			method: "POST",
			body: JSON.stringify({
				ops: [
					{ op: "replace", find: "Acme", replace: "Beta" },
					{ op: "comment", find: "Beta", text: "check" },
				],
			}),
		});
		assert.equal(ops.status, 200);
		assert.deepEqual((await ops.json()).results, [
			{ ok: true, result: 1 },
			{ ok: true, result: 1 },
		]);
		// The comment is credited to the assistant by the service, not by the caller.
		assert.equal(state.calls[1].args.uid, "cerea-assistant");
		const text = await (await api(`/v1/participants/${room}/text`)).json();
		assert.deepEqual(text.content, ["Title", "Body text"]);
		assert.equal((await api(`/v1/participants/${room}`, { method: "DELETE" })).status, 200);
		assert.equal(state.closed, 1);
		assert.equal((await api(`/v1/participants/${room}/text`)).status, 404);
		// The logs name events and durations, never the document's words.
		const logged = JSON.stringify(logs);
		assert.doesNotMatch(logged, /Acme|Beta|check|Body text/);
		assert.ok(logs.some((l) => l.event === "op" && l.op === "replace"));
	} finally {
		await service.stop();
	}
});

test("refuses what is not a fixed operation, and an operation for the wrong kind of document", async () => {
	const { service, api, state } = await start();
	try {
		const { room } = await join(api);
		const post = (ops) =>
			api(`/v1/participants/${room}/ops`, { method: "POST", body: JSON.stringify({ ops }) });
		for (const bad of [
			[{ op: "eval", code: "alert(1)" }],
			[{ op: "replace", find: "", replace: "x" }],
			[{ op: "replace", find: "a" }],
			[{ op: "replace", find: "a", replace: 3 }],
			[{ op: "set_cell", cell: "B2", value: 1 }],
			[{ op: "__proto__" }],
			[],
			"nope",
		]) {
			assert.equal((await post(bad)).status, 400, JSON.stringify(bad));
		}
		assert.equal(state.calls.length, 0);
		// An unknown extra argument is dropped, not passed through.
		await post([{ op: "replace", find: "a", replace: "b", code: "x" }]);
		assert.deepEqual(Object.keys(state.calls[0].args).sort(), ["find", "replace"]);
	} finally {
		await service.stop();
	}
});

test("reports an editor error for one operation and stops the rest", async () => {
	const { service, api } = await start();
	try {
		const { room } = await join(api);
		const out = await (
			await api(`/v1/participants/${room}/ops`, {
				method: "POST",
				body: JSON.stringify({
					ops: [
						{ op: "replace", find: "boom", replace: "x" },
						{ op: "replace", find: "a", replace: "b" },
					],
				}),
			})
		).json();
		assert.deepEqual(out.results, [{ ok: false, error: "editor said no" }]);
	} finally {
		await service.stop();
	}
});

test("caps the participants at once, and one document has one participant", async () => {
	const { service, api } = await start({ max: 2 });
	try {
		assert.equal((await join(api)).res.status, 201);
		const second = await join(api);
		assert.equal(second.res.status, 201);
		const third = await join(api);
		assert.equal(third.res.status, 429);
		assert.equal((await join(api, second.room)).res.status, 409);
		assert.equal((await (await api("/v1/info")).json()).open, 2);
	} finally {
		await service.stop();
	}
});

test("a bad join is refused, and a launch that fails leaves nothing behind", async () => {
	const { service, api } = await start({
		launch: async () => {
			throw new Error("no chromium");
		},
	});
	try {
		assert.equal((await join(api, "short")).res.status, 400);
		assert.equal((await join(api, newRoom(), { documentType: "word" })).res.status, 400);
		assert.equal((await join(api, newRoom(), { ...CONFIG, documentType: "pdf" })).res.status, 400);
		const failed = await join(api);
		assert.equal(failed.res.status, 502);
		assert.equal(service.participants.size, 0);
	} finally {
		await service.stop();
	}
});

test("leaves a document nobody asked about for a while", async () => {
	const { service, api, state, logs } = await start({ idleMs: 200 });
	try {
		const { room } = await join(api);
		await new Promise((resolve) => setTimeout(resolve, 700));
		assert.equal(service.participants.size, 0);
		assert.equal(state.closed, 1);
		assert.ok(logs.some((l) => l.event === "participant_closed" && l.reason === "idle"));
		assert.equal((await api(`/v1/participants/${room}/text`)).status, 404);
	} finally {
		await service.stop();
	}
});

test("operation checks: typed, bounded, per document kind", () => {
	assert.equal(checkOperation({ op: "set_cell", cell: "B2", value: "=B2*10" }, "cell").ok, true);
	assert.equal(
		checkOperation({ op: "set_cell", cell: "B2; alert(1)", value: 1 }, "cell").ok,
		false
	);
	assert.equal(
		checkOperation({ op: "set_slide_text", slide: 0, shape: 1, text: "x" }, "slide").ok,
		true
	);
	assert.equal(
		checkOperation({ op: "set_slide_text", slide: -1, shape: 1, text: "x" }, "slide").ok,
		false
	);
	assert.equal(
		checkOperation({ op: "table_cell", table: 0, row: 1, col: 2, text: "5", track: true }, "word")
			.ok,
		true
	);
	// Insert after a paragraph by its text or by its place: one of the two; set a paragraph's text by place.
	assert.equal(
		checkOperation({ op: "insert_after", anchor: "Results", text: "x" }, "word").ok,
		true
	);
	assert.equal(checkOperation({ op: "insert_after", paragraph: 3, text: "x" }, "word").ok, true);
	assert.equal(checkOperation({ op: "insert_after", text: "x" }, "word").ok, false);
	assert.equal(checkOperation({ op: "set_paragraph", paragraph: 0, text: "x" }, "word").ok, true);
	assert.equal(checkOperation({ op: "set_paragraph", paragraph: -1, text: "x" }, "word").ok, false);
	assert.equal(checkOperation({ op: "set_paragraph", paragraph: 0, text: "x" }, "cell").ok, false);
	assert.equal(checkOperation({ op: "replace", find: "a", replace: "b" }, "cell").ok, false);
	assert.equal(
		checkOperation({ op: "replace", find: "x".repeat(2001), replace: "b" }, "word").ok,
		false
	);
});

test("the first write waits for a pause in the user's typing, and only the first", async () => {
	const { service, state, logs, api } = await start({
		quietMs: 120,
		quietMaxMs: 3_000,
		pollMs: 20,
	});
	try {
		// The document changes for the first 6 polls (the user is typing), then holds still.
		state.signature = (n) => (n <= 6 ? `1:${n}` : "1:6");
		const { room } = await join(api);
		const first = await api(`/v1/participants/${room}/ops`, {
			method: "POST",
			body: JSON.stringify({ ops: [{ op: "replace", find: "a", replace: "b" }] }),
		});
		const body = await first.json();
		assert.equal(first.status, 200);
		assert.ok(body.waited_ms >= 120 + 5 * 20, `waited ${body.waited_ms} ms`);
		const polled = state.signatures;
		assert.ok(polled >= 8);
		// The replace ran after the polling stopped.
		const order = state.calls.map((c) => c.op);
		assert.equal(order.at(-1), "replace");
		assert.equal(order.filter((o) => o === "signature").length, polled);
		// A second call does not wait or poll.
		const second = await api(`/v1/participants/${room}/ops`, {
			method: "POST",
			body: JSON.stringify({ ops: [{ op: "replace", find: "c", replace: "d" }] }),
		});
		assert.equal((await second.json()).waited_ms, undefined);
		assert.equal(state.signatures, polled);
		assert.ok(logs.some((l) => l.event === "quiet_wait"));
	} finally {
		await service.stop();
	}
});

test("a user who never stops typing delays the first write by a bounded time", async () => {
	const { service, state, api } = await start({ quietMs: 100, quietMaxMs: 250, pollMs: 20 });
	try {
		state.signature = (n) => `1:${n}`;
		const { room } = await join(api);
		const started = Date.now();
		const res = await api(`/v1/participants/${room}/ops`, {
			method: "POST",
			body: JSON.stringify({ ops: [{ op: "replace", find: "a", replace: "b" }] }),
		});
		assert.equal(res.status, 200);
		assert.ok(Date.now() - started < 1_500);
		assert.ok((await res.json()).waited_ms >= 250);
	} finally {
		await service.stop();
	}
});

test("a write that changed nothing does not count as the first", async () => {
	const { service, state, api } = await start({ quietMs: 50, quietMaxMs: 500, pollMs: 10 });
	try {
		const { room } = await join(api);
		// The fake answers 1 to every operation; "miss" answers 0, like a phrase that is not there.
		const miss = await api(`/v1/participants/${room}/ops`, {
			method: "POST",
			body: JSON.stringify({ ops: [{ op: "replace", find: "miss-zero", replace: "x" }] }),
		});
		assert.equal(miss.status, 200);
		const before = state.signatures;
		await api(`/v1/participants/${room}/ops`, {
			method: "POST",
			body: JSON.stringify({ ops: [{ op: "replace", find: "a", replace: "b" }] }),
		});
		assert.ok(state.signatures > before, "the next write waited again");
	} finally {
		await service.stop();
	}
});
