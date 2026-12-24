/**
 * `/api/v3/workspaces/files*` and `/uploads` against a fake machine over a real WebSocket and real
 * Mongo, and the same calls through the old routes to the same machine.
 */
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import superjson from "superjson";
import { WebSocketServer } from "ws";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestHandler } from "@sveltejs/kit";
import { workspaceFileEndpoints } from "#lib/api/v3/workspaceFiles.ts";
import { routeIdOf, type Endpoint } from "#lib/api/v3/define.ts";

const flags = vi.hoisted(() => ({ access: true }));
vi.mock("#lib/server/codeEnabled.ts", async (original) => ({
	...(await original<typeof import("#lib/server/codeEnabled.ts")>()),
	codeAgentsEnabled: () => true,
	codeAgentsAllowedFor: async () => flags.access,
	codeFilesEnabled: () => true,
	codeFileWriteEnabled: () => true,
}));
vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));
vi.mock("#lib/server/gatewaySession.ts", async (original) => ({
	...(await original<typeof import("#lib/server/gatewaySession.ts")>()),
	gatewaySessionCheck: async () => undefined,
}));

const database = await import("#lib/server/database.ts");
const { ready } = database;
const db = () => database.collections;
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { testRequest, TEST_ORIGIN } = await import("#lib/server/__tests__/testRequest.ts");
const { signIn } = await import("#lib/server/appSignIn/testSignIn.ts");
const { ringAppSignInEnded } = await import("#lib/server/appSignIn/ended.ts");
const { acceptMachineConnection } = await import("#lib/server/code/machines.ts");
const { confirmPendingDevice } = await import("#lib/server/code/deviceActions.ts");
const { appToken, eventReader, twoUsers } = await import("./apiHarness.ts");
const { watchTimings } = await import("../workspaceFiles.ts");
const forwarder = await import("../../../../../routes/api/v2/code/__tests__/forwarder.ts");
const { FakeMachine } = await import("../../../../../../tests/fake-machine");
const { OpError } = await import("#lib/types/machineProtocol.ts");

const routes = import.meta.glob("/src/routes/api/v3/workspaces/{files,uploads}/**/+server.ts", {
	eager: true,
}) as Record<string, Record<string, RequestHandler>>;

type Users = Awaited<ReturnType<typeof twoUsers>>;
type User = Users["owner"];
type Machine = InstanceType<typeof FakeMachine>;
type Options = ConstructorParameters<typeof FakeMachine>[2];
type Who = "signedOut" | { token: string };

let httpServer: Server;
let wss: WebSocketServer;
let port: number;
let owner: User;
let stranger: User;
const principals = new Map<string, Parameters<typeof acceptMachineConnection>[2]>();
const open: Machine[] = [];
const streams: { cancel(): Promise<void> }[] = [];
const timings = { ...watchTimings };

beforeAll(async () => {
	await ready;
	wss = new WebSocketServer({ noServer: true });
	httpServer = createServer();
	httpServer.on("upgrade", (req, socket, head) => {
		wss.handleUpgrade(req, socket, head, (ws) => {
			const principal = principals.get(String(req.headers["x-test-machine"]));
			if (principal) acceptMachineConnection(ws, req, principal, "test-token");
		});
	});
	await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
	const address = httpServer.address();
	port = typeof address === "object" && address ? address.port : 0;
}, 30_000);

afterAll(async () => {
	wss.close();
	await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

beforeEach(async () => {
	Object.assign(flags, { access: true });
	Object.assign(watchTimings, timings);
	({ owner, stranger } = await twoUsers());
});

afterEach(async () => {
	for (const s of streams.splice(0)) await s.cancel().catch(() => undefined);
	for (const m of open.splice(0)) m.close();
	await new Promise((r) => setTimeout(r, 100));
	principals.clear();
	await cleanupTestData();
});

const CAPABILITIES = {
	files: true,
	fileWrite: true,
	fileDelete: true,
	fileDownload: true,
	folderDownload: true,
	fileSearch: true,
	fileUpload: true,
	fileWatch: true,
};
const POLICY = {
	workspaceRoots: [],
	allowFreeModels: false,
	files: "read" as const,
	fileWrite: "allowed" as const,
};
const FULL: Options = { machine: { capabilities: CAPABILITIES }, policy: POLICY };

async function machine(options: Options = FULL, id: string = randomUUID()) {
	principals.set(id, {
		userId: owner.user._id,
		sub: owner.user.hfUserId,
		iss: "http://fake-issuer.invalid",
		exp: Math.floor(Date.now() / 1000) + 3600,
		machineId: id,
		machineName: "Fake",
	});
	const m = new FakeMachine(
		`ws://127.0.0.1:${port}/api/v2/code/machine`,
		{ "x-test-machine": id },
		options
	);
	open.push(m);
	const { deviceId } = await m.hello();
	const row = await db().codeDevices.findOne({ _id: new ObjectId(deviceId) });
	if (row && row.status === "pending") await confirmPendingDevice(row);
	return { m, deviceId, id };
}

interface Send {
	query?: Record<string, string | string[]>;
	body?: unknown;
	bytes?: Uint8Array;
	type?: string;
	method?: string;
}

/** A request of a v3 entry, through the real hook. */
async function send(entry: Endpoint, as: Who, options: Send = {}) {
	const handler = routes[`/src/routes${routeIdOf(entry)}/+server.ts`][entry.method];
	const query = new URLSearchParams();
	for (const [name, value] of Object.entries(options.query ?? {})) {
		for (const v of [value].flat()) query.append(name, v);
	}
	const headers: Record<string, string> =
		as === "signedOut" ? { origin: TEST_ORIGIN } : { authorization: `Bearer ${as.token}` };
	let body: BodyInit | undefined;
	if (options.body !== undefined) {
		headers["content-type"] = "application/json";
		body = JSON.stringify(options.body);
	}
	if (options.bytes) {
		body = options.bytes as BodyInit;
		headers["content-length"] = String(options.bytes.length);
		if (options.type !== "") headers["content-type"] = options.type ?? "application/octet-stream";
	}
	return testRequest(handler, {
		path: `${entry.path}?${query}`,
		method: options.method ?? entry.method,
		routeId: routeIdOf(entry) as never,
		headers,
		body,
	});
}

const named = (name: string) => workspaceFileEndpoints.find((e) => e.name === name) as Endpoint;
const app = () => appToken(owner);

/** Sends as the owner's app and reads the JSON answer, if there is one. */
async function ask(name: string, options: Send) {
	const res = await send(named(name), await app(), options);
	const text = await res.text();
	return { status: res.status, body: text ? JSON.parse(text) : undefined, res };
}

const at = (deviceId: string, extra: Record<string, string> = {}) => ({
	computerId: deviceId,
	workspaceId: "ws1",
	...extra,
});

const ENTRY = {
	name: "a.txt",
	path: "a.txt",
	type: "file" as const,
	size: 3,
	mtime: "2026-01-01T00:00:00.000Z",
	revision: "r1",
	hidden: false,
	ignored: false,
	redacted: false,
};

/** What every call of this file needs, for the loops over them. */
const SAMPLES: Record<string, (deviceId: string) => Send> = {
	listWorkspaceFiles: (d) => ({ query: at(d) }),
	getWorkspaceFile: (d) => ({ query: at(d, { path: "a" }) }),
	getWorkspaceFileStatus: (d) => ({ query: at(d) }),
	getWorkspaceFileContent: (d) => ({ query: at(d, { path: "a" }) }),
	saveWorkspaceFileContent: (d) => ({
		body: { ...at(d), path: "a", content: "x", baseRevision: null },
	}),
	deleteWorkspaceFile: (d) => ({ query: at(d, { path: "a", baseRevision: "r1" }) }),
	downloadWorkspaceFile: (d) => ({ query: at(d, { path: "a" }) }),
	searchWorkspaceFiles: (d) => ({ query: at(d, { in: "names", q: "a" }) }),
	watchWorkspaceFiles: (d) => ({ query: at(d) }),
	startWorkspaceUpload: (d) => ({ body: { ...at(d), path: "a", size: 1 } }),
	sendWorkspaceUploadBytes: (d) => ({
		query: at(d, { uploadId: "u", offset: "0" }),
		bytes: new Uint8Array([1]),
	}),
	finishWorkspaceUpload: (d) => ({ body: { ...at(d), uploadId: "u" } }),
	cancelWorkspaceUpload: (d) => ({ query: at(d, { uploadId: "u" }) }),
};

const code = async (res: Response) => (await res.json()).code as string;

const auditRows = async (deviceId: string) =>
	(
		await db()
			.codeAudit.find({ deviceId: new ObjectId(deviceId) })
			.sort({ _id: 1 })
			.toArray()
	).map(({ _id, at, userId, deviceId: d, ip, userAgent, ...row }: Record<string, unknown>) => {
		void [_id, at, userId, d, ip, userAgent];
		return row;
	});

describe("who may call", () => {
	it("has a sample for every entry", () => {
		expect(Object.keys(SAMPLES).sort()).toEqual(workspaceFileEndpoints.map((e) => e.name).sort());
	});

	it("refuses all but the owner's fresh sign-in on a computer that runs agents", async () => {
		const { m, deviceId } = await machine();
		const files = await machine({ machine: { mode: "connectors", capabilities: { mcp: true } } });
		await db().users.updateOne({ _id: stranger.user._id }, { $set: { isAdmin: true } });
		const admin = await appToken(stranger);
		const stale = {
			token: (
				await signIn(owner.user._id, {
					boundUntil: new Date(Date.now() + 3_600_000),
					authTime: new Date(Date.now() - 8 * 24 * 3_600_000),
				})
			).accessToken,
		};
		const mine = await app();
		const sent = m.opLog.length;
		for (const entry of workspaceFileEndpoints) {
			const sample = SAMPLES[entry.name];
			const answer = async (as: Who, d = deviceId) => {
				const res = await send(entry, as, sample(d));
				return [entry.name, res.status, await code(res)];
			};
			expect(await answer("signedOut")).toEqual([entry.name, 401, "unauthenticated"]);
			expect(await answer(stale)).toEqual([entry.name, 401, "reauth_required"]);
			expect(await answer(admin)).toEqual([entry.name, 404, "not_found"]);
			expect(await answer(mine, files.deviceId)).toEqual([entry.name, 404, "not_found"]);
			flags.access = false;
			expect(await answer(mine)).toEqual([entry.name, 404, "not_found"]);
			flags.access = true;
		}
		expect(m.opLog.slice(sent)).toEqual([]);
	});

	it("says what the computer's policy and galopin do not allow", async () => {
		const off = await machine({
			machine: { capabilities: CAPABILITIES },
			policy: { ...POLICY, files: "off" },
		});
		for (const name of Object.keys(SAMPLES)) {
			const res = await ask(name, SAMPLES[name](off.deviceId));
			expect([name, res.status, res.body.code]).toEqual([name, 403, "refused_by_computer"]);
		}
		const old = await machine({
			machine: { capabilities: { files: true, fileWrite: true } },
			policy: POLICY,
		});
		for (const name of [
			"deleteWorkspaceFile",
			"downloadWorkspaceFile",
			"searchWorkspaceFiles",
			"watchWorkspaceFiles",
			"startWorkspaceUpload",
		]) {
			const res = await ask(name, SAMPLES[name](old.deviceId));
			expect([name, res.body.code]).toEqual([name, "not_supported_by_computer"]);
		}
		const readOnly = await machine({
			machine: { capabilities: CAPABILITIES },
			policy: { ...POLICY, fileWrite: undefined },
		});
		for (const name of [
			"saveWorkspaceFileContent",
			"deleteWorkspaceFile",
			"startWorkspaceUpload",
		]) {
			const res = await ask(name, SAMPLES[name](readOnly.deviceId));
			expect([name, res.body.code]).toEqual([name, "refused_by_computer"]);
		}
	});
});

describe("reading", () => {
	it("sends a folder, an entry and the status as the computer says them, and nothing more", async () => {
		const { m, deviceId } = await machine();
		const link = {
			...ENTRY,
			type: "symlink",
			symlink: { target: "/etc", escapes: true, dangling: false },
		};
		let listed: unknown;
		m.onOp("files.list", (args) => {
			listed = args;
			return { path: ".", entries: [{ ...link, secret: "no" }], truncated: true };
		});
		m.onOp("files.stat", () => ({ entry: ENTRY }));
		m.onOp("files.status", () => ({
			isGitRepo: true,
			branch: "main",
			entries: [{ path: "a", x: "R", y: ".", origPath: "b" }],
			truncated: false,
		}));
		expect((await ask("listWorkspaceFiles", { query: at(deviceId) })).body).toEqual({
			path: ".",
			entries: [link],
			truncated: true,
		});
		expect(listed).toEqual({ workspaceId: "ws1", path: ".", ignored: true });
		await ask("listWorkspaceFiles", { query: at(deviceId, { path: "src", ignored: "false" }) });
		expect(listed).toEqual({ workspaceId: "ws1", path: "src", ignored: false });
		expect(
			(await ask("getWorkspaceFile", { query: at(deviceId, { path: "a.txt" }) })).body
		).toEqual({ entry: ENTRY });
		expect((await ask("getWorkspaceFileStatus", { query: at(deviceId) })).body).toMatchObject({
			branch: "main",
			entries: [{ path: "a", x: "R", y: ".", origPath: "b" }],
		});
	});

	it("sends a window of text, and no bytes of a picture", async () => {
		const { m, deviceId } = await machine();
		const read = {
			path: "a",
			revision: "r1",
			size: 2,
			offset: 0,
			length: 2,
			eof: true,
			kind: "text",
			mime: "text/plain",
			encoding: "utf-8",
			content: "hi",
		};
		let asked: unknown;
		m.onOp("files.read", (args) => {
			asked = args;
			return read;
		});
		const query = at(deviceId, { path: "a", offset: "4", length: "8" });
		expect((await ask("getWorkspaceFileContent", { query })).body).toEqual(read);
		expect(asked).toEqual({ workspaceId: "ws1", path: "a", offset: 4, length: 8 });
		m.onOp("files.read", () => ({ ...read, kind: "image", encoding: "base64" }));
		const image = (await ask("getWorkspaceFileContent", { query })).body;
		expect(image.content).toBeUndefined();
		expect(image.encoding).toBe("none");
	});

	it("answers what the computer says of a path that leaves the workspace", async () => {
		const { m, deviceId } = await machine();
		const refuse = (code: "forbidden" | "invalid") => () => {
			throw new OpError(code, "the path leaves the workspace");
		};
		for (const op of ["files.list", "files.read", "files.download", "files.zip.begin"]) {
			m.onOp(op, refuse("forbidden"));
		}
		const out = at(deviceId, { path: "../x" });
		const through = at(deviceId, { path: "link-out/x" });
		for (const query of [out, through]) {
			for (const name of ["listWorkspaceFiles", "getWorkspaceFileContent"]) {
				expect((await ask(name, { query })).body.code).toBe("refused_by_computer");
			}
			for (const as of ["file", "zip", "image"]) {
				const res = await ask("downloadWorkspaceFile", { query: { ...query, as } });
				expect(res.body.code).toBe("refused_by_computer");
			}
		}
		for (const op of ["files.write", "files.delete", "files.upload.begin"]) {
			m.onOp(op, refuse("invalid"));
		}
		for (const [name, options] of [
			["saveWorkspaceFileContent", { body: { ...through, content: "x", baseRevision: null } }],
			["deleteWorkspaceFile", { query: { ...through, baseRevision: "r" } }],
			["startWorkspaceUpload", { body: { ...through, size: 1 } }],
		] as const) {
			expect((await ask(name, options)).body.code).toBe("invalid_request");
		}
	});

	it("searches names and contents", async () => {
		const { m, deviceId } = await machine();
		const asked: unknown[] = [];
		m.onOp("files.find", (args) => {
			asked.push(args);
			return { paths: ["a"], truncated: false };
		});
		m.onOp("files.grep", (args) => {
			asked.push(args);
			return {
				matches: [{ path: "a", line: 1, column: 2, text: "xy" }],
				truncated: true,
				engine: "git",
			};
		});
		const names = at(deviceId, { in: "names", q: " a ", limit: "900" });
		expect((await ask("searchWorkspaceFiles", { query: names })).body).toEqual({
			paths: ["a"],
			truncated: false,
		});
		const contents = at(deviceId, {
			in: "contents",
			q: "y",
			glob: "*.go",
			regex: "true",
			caseSensitive: "true",
		});
		expect((await ask("searchWorkspaceFiles", { query: contents })).body).toMatchObject({
			matches: [{ line: 1, column: 2 }],
			engine: "git",
		});
		expect(asked).toEqual([
			{ workspaceId: "ws1", query: "a", limit: 200 },
			{
				workspaceId: "ws1",
				pattern: "y",
				regex: true,
				caseSensitive: true,
				glob: "*.go",
				limit: 200,
			},
		]);
		const blank = at(deviceId, { in: "names", q: "  " });
		expect((await ask("searchWorkspaceFiles", { query: blank })).body.code).toBe("invalid_request");
	});
});

describe("writing", () => {
	it("saves only against a revision, and says what is there on a conflict", async () => {
		const { m, deviceId } = await machine();
		const save = (extra: object) =>
			ask("saveWorkspaceFileContent", {
				body: { ...at(deviceId), path: "a", content: "x", ...extra },
			});
		expect((await save({})).body.code).toBe("invalid_request");
		expect(m.opLog.filter((o) => o.op === "files.write")).toEqual([]);
		m.onOp("files.write", () => ({ entry: ENTRY }));
		expect((await save({ baseRevision: "r0" })).body).toEqual({ entry: ENTRY });
		for (const revision of ["r2", null]) {
			m.onOp("files.write", () => {
				throw new OpError("conflict", "changed", { revision });
			});
			const res = await save({ baseRevision: "r0" });
			expect([res.status, res.body.code, res.body.details]).toEqual([
				409,
				"file_changed",
				{ revision },
			]);
		}
		const big = await save({ content: "x".repeat(1024 * 1024 + 1), baseRevision: null });
		expect(big.body.code).toBe("file_too_large");
		expect((await auditRows(deviceId)).map((r) => r.outcome)).toEqual([
			"ok",
			"conflict",
			"conflict",
			"too_large",
		]);
	});

	it("deletes only against a revision", async () => {
		const { m, deviceId } = await machine();
		const remove = () =>
			ask("deleteWorkspaceFile", { query: at(deviceId, { path: "a", baseRevision: "r1" }) });
		m.onOp("files.delete", () => ({}));
		expect((await remove()).status).toBe(204);
		m.onOp("files.delete", () => {
			throw new OpError("conflict", "gone", { revision: null });
		});
		expect((await remove()).body).toMatchObject({
			code: "file_changed",
			details: { revision: null },
		});
		const without = await ask("deleteWorkspaceFile", { query: at(deviceId, { path: "a" }) });
		expect(without.body.code).toBe("invalid_request");
	});
});

/** A machine that sends a file of `parts`, one per chunk. */
function serves(m: Machine, parts: string[], revisions: string[] = []) {
	const size = parts.join("").length;
	m.onOp<{ offset: number }>("files.download", ({ offset }) => {
		let start = 0;
		const index = parts.findIndex((p) => {
			if (start === offset) return true;
			start += p.length;
			return false;
		});
		return {
			path: "d/a.html",
			revision: revisions[index] ?? "r1",
			size,
			offset,
			length: parts[index].length,
			eof: index === parts.length - 1,
			kind: "text",
			mime: "text/html",
			encoding: "base64",
			content: Buffer.from(parts[index]).toString("base64"),
		};
	});
}

describe("downloading", () => {
	const download = async (deviceId: string, extra: Record<string, string>, method?: string) =>
		send(named("downloadWorkspaceFile"), await app(), { query: at(deviceId, extra), method });

	it("streams a file as an attachment that is never a page", async () => {
		const { m, deviceId } = await machine();
		serves(m, ["<a>", "<b>"]);
		const res = await download(deviceId, { path: "d/a.html" });
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("<a><b>");
		expect(res.headers.get("content-type")).toBe("application/octet-stream");
		expect(res.headers.get("content-disposition")).toContain('attachment; filename="a.html"');
		expect(res.headers.get("content-length")).toBe("6");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
	});

	it("breaks off when the file changes, and asks nothing for a HEAD", async () => {
		const { m, deviceId } = await machine();
		serves(m, ["aaa", "bbb"], ["r1", "r2"]);
		const res = await download(deviceId, { path: "a" });
		await expect(res.text()).rejects.toThrow();
		const sent = m.opLog.length;
		for (const as of ["file", "zip"]) {
			expect((await download(deviceId, { path: "a", as }, "HEAD")).status).toBe(200);
		}
		expect(m.opLog.length).toBe(sent);
	});

	it("sends a folder as a zip", async () => {
		const { m, deviceId } = await machine();
		m.onOp("files.zip.begin", () => ({ zipId: "z", name: "d", files: 1, bytes: 2, skipped: 0 }));
		m.onOp("files.zip.read", () => ({
			content: Buffer.from("PK").toString("base64"),
			eof: true,
		}));
		const res = await download(deviceId, { path: "d", as: "zip" });
		expect(await res.text()).toBe("PK");
		expect(res.headers.get("content-type")).toBe("application/zip");
		expect(res.headers.get("content-disposition")).toContain('attachment; filename="d.zip"');
	});

	it("shows inline only the four pictures the bytes prove", async () => {
		const { m, deviceId } = await machine();
		const file = (bytes: Buffer, mime = "image/png") =>
			m.onOp("files.read", () => ({
				path: "a.png",
				revision: "r",
				size: bytes.length,
				offset: 0,
				length: bytes.length,
				eof: true,
				kind: "image",
				mime,
				encoding: "base64",
				content: bytes.toString("base64"),
			}));
		const pictures: [string, Buffer][] = [
			["image/png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
			["image/jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xe0])],
			["image/gif", Buffer.from("GIF89a..")],
			["image/webp", Buffer.from("RIFF0000WEBP")],
		];
		for (const [mime, bytes] of pictures) {
			// The name says PNG whatever the bytes are.
			file(bytes);
			const res = await download(deviceId, { path: "a.png", as: "image" });
			expect([res.headers.get("content-type"), res.headers.get("content-disposition")]).toEqual([
				mime,
				"inline",
			]);
			expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		}
		file(Buffer.from("<svg onload=alert(1)>"));
		const res = await download(deviceId, { path: "a.png", as: "image" });
		expect([res.status, await code(res)]).toEqual([415, "unsupported_file_type"]);
	});
});

/** galopin's chunked upload, for one file at a time. */
function uploads(m: Machine) {
	let next = 0;
	const held = new Map<string, { size: number; data: Buffer }>();
	const gone = () => new OpError("not_found", "no such upload (it may have timed out)");
	m.onOp<{ size: number }>("files.upload.begin", ({ size }) => {
		const uploadId = `u${++next}-${randomUUID()}`;
		held.set(uploadId, { size, data: Buffer.alloc(0) });
		return { uploadId };
	});
	m.onOp<{ uploadId: string; offset: number; content: string }>("files.upload.chunk", (a) => {
		const u = held.get(a.uploadId);
		if (!u) throw gone();
		if (a.offset !== u.data.length) {
			throw new OpError("invalid", `chunk offset ${a.offset}, expected ${u.data.length}`);
		}
		u.data = Buffer.concat([u.data, Buffer.from(a.content, "base64")]);
		return { received: u.data.length };
	});
	m.onOp<{ uploadId: string }>("files.upload.commit", ({ uploadId }) => {
		const u = held.get(uploadId);
		if (!u) throw gone();
		held.delete(uploadId);
		return { entry: { ...ENTRY, size: u.data.length } };
	});
	m.onOp<{ uploadId: string }>("files.upload.abort", ({ uploadId }) => {
		held.delete(uploadId);
		return {};
	});
	return held;
}

describe("uploading", () => {
	async function start(deviceId: string, extra: object = {}) {
		return ask("startWorkspaceUpload", {
			body: { ...at(deviceId), dir: "d", path: "a", size: 4, ...extra },
		});
	}
	const piece = (
		deviceId: string,
		uploadId: string,
		offset: number,
		text: string,
		extra: Record<string, string> = {}
	) =>
		ask("sendWorkspaceUploadBytes", {
			query: at(deviceId, { uploadId, offset: String(offset), ...extra }),
			bytes: Buffer.from(text),
		});
	const finish = (deviceId: string, uploadId: string) =>
		ask("finishWorkspaceUpload", { body: { ...at(deviceId), uploadId } });

	it("goes in pieces, repeats safely and finishes once", async () => {
		const { m, deviceId } = await machine();
		const held = uploads(m);
		const started = await start(deviceId);
		expect(started.status).toBe(201);
		const { uploadId } = started.body;
		const first = await piece(deviceId, uploadId, 0, "ab");
		expect([first.status, first.res.headers.get("upload-offset")]).toEqual([204, "2"]);
		const again = await piece(deviceId, uploadId, 0, "ab");
		expect([again.status, again.body.code, again.body.details]).toEqual([
			409,
			"conflict",
			{ received: 2 },
		]);
		expect((await piece(deviceId, uploadId, 2, "cd")).status).toBe(204);
		expect(held.get(uploadId)?.data.toString()).toBe("abcd");
		const done = await finish(deviceId, uploadId);
		expect(done.body.entry.size).toBe(4);
		expect((await finish(deviceId, uploadId)).body).toEqual(done.body);
		expect(await auditRows(deviceId)).toEqual([
			{ action: "files.upload", workspaceId: "ws1", path: "d/a", bytes: 4, outcome: "ok" },
		]);
	});

	it("keeps an upload to its workspace and computer", async () => {
		const { m, deviceId } = await machine();
		const other = await machine();
		uploads(m);
		uploads(other.m);
		const { uploadId } = (await start(deviceId)).body;
		const elsewhere: Record<string, string>[] = [
			{ workspaceId: "ws2" },
			{ computerId: other.deviceId },
		];
		for (const extra of elsewhere) {
			expect((await piece(deviceId, uploadId, 0, "ab", extra)).body.code).toBe("not_found");
			const where = { ...at(deviceId), uploadId, ...extra };
			expect((await ask("finishWorkspaceUpload", { body: where })).body.code).toBe("not_found");
			expect((await ask("cancelWorkspaceUpload", { query: where })).body.code).toBe("not_found");
		}
		const strange = await send(named("sendWorkspaceUploadBytes"), await appToken(stranger), {
			query: at(deviceId, { uploadId, offset: "0" }),
			bytes: Buffer.from("ab"),
		});
		expect(await code(strange)).toBe("not_found");
		const query = at(deviceId, { uploadId });
		expect((await ask("cancelWorkspaceUpload", { query })).status).toBe(204);
		expect((await piece(deviceId, uploadId, 0, "ab")).body.code).toBe("not_found");
	});

	it("holds the limits, and takes bytes on this path only, with their type", async () => {
		const { m, deviceId } = await machine();
		uploads(m);
		const big = await start(deviceId, { size: 200 * 1024 * 1024 + 1 });
		expect([big.status, big.body.code]).toEqual([413, "file_too_large"]);
		expect((await auditRows(deviceId))[0]).toMatchObject({ outcome: "too_large", path: "d/a" });
		const { uploadId } = (await start(deviceId)).body;
		const over = await piece(deviceId, uploadId, 0, "x".repeat(8 * 1024 * 1024 + 1));
		expect([over.status, over.body.code]).toEqual([413, "body_too_large"]);
		const query = at(deviceId, { uploadId, offset: "0" });
		for (const type of ["", "text/plain"]) {
			const res = await send(named("sendWorkspaceUploadBytes"), await app(), {
				query,
				bytes: Buffer.from("ab"),
				type,
			});
			expect(res.status).toBe(415);
		}
		const elsewhere = await send(named("finishWorkspaceUpload"), await app(), {
			bytes: Buffer.from("ab"),
		});
		expect(elsewhere.status).toBe(415);
		expect(m.opLog.filter((o) => o.op === "files.upload.chunk")).toEqual([]);
	});

	const cancel = (deviceId: string, uploadId: string) =>
		ask("cancelWorkspaceUpload", { query: at(deviceId, { uploadId }) });

	/** An upload of "abcd", sent and not yet finished, whose commit waits for `release`. */
	async function held() {
		const { m, deviceId } = await machine();
		uploads(m);
		let release: (err?: Error) => void = () => undefined;
		const answer = new Promise<Error | undefined>((resolve) => (release = resolve));
		m.onOp("files.upload.commit", async () => {
			const err = await answer;
			if (err) throw err;
			return { entry: { ...ENTRY, size: 4 } };
		});
		const { uploadId } = (await start(deviceId)).body;
		await piece(deviceId, uploadId, 0, "abcd");
		const sent = (op: string) => m.opLog.filter((o) => o.op === op).length;
		return { m, deviceId, uploadId, release, sent };
	}

	/** Time for a request to reach the upload it names. */
	const settle = () => new Promise((r) => setTimeout(r, 200));

	it("sends one commit however many finishes overlap, and answers them alike", async () => {
		const { deviceId, uploadId, release, sent } = await held();
		const first = finish(deviceId, uploadId);
		await vi.waitFor(() => expect(sent("files.upload.commit")).toBe(1));
		const second = finish(deviceId, uploadId);
		await settle();
		release();
		const [a, b] = await Promise.all([first, second]);
		expect([a.status, b.status]).toEqual([200, 200]);
		expect(b.body).toEqual(a.body);
		expect((await finish(deviceId, uploadId)).body).toEqual(a.body);
		expect(sent("files.upload.commit")).toBe(1);
		expect((await auditRows(deviceId)).map((row) => row.outcome)).toEqual(["ok"]);
	});

	it("gives overlapping finishes the computer's refusal, once", async () => {
		const { deviceId, uploadId, release, sent } = await held();
		const first = finish(deviceId, uploadId);
		await vi.waitFor(() => expect(sent("files.upload.commit")).toBe(1));
		const second = finish(deviceId, uploadId);
		await settle();
		release(new OpError("conflict", "changed", { revision: "r9" }));
		for (const res of await Promise.all([first, second])) {
			expect(res.body).toMatchObject({ code: "file_changed", details: { revision: "r9" } });
		}
		expect((await finish(deviceId, uploadId)).body.code).toBe("not_found");
		expect((await auditRows(deviceId)).map((row) => row.outcome)).toEqual(["conflict"]);
	});

	it("neither cancels nor takes bytes while finishing, nor once finished", async () => {
		const { deviceId, uploadId, release, sent } = await held();
		const first = finish(deviceId, uploadId);
		await vi.waitFor(() => expect(sent("files.upload.commit")).toBe(1));
		const refused = async () => {
			const dropped = await cancel(deviceId, uploadId);
			expect([dropped.status, dropped.body?.code]).toEqual([409, "conflict"]);
			const more = await piece(deviceId, uploadId, 4, "e");
			expect([more.status, more.body?.code]).toEqual([409, "conflict"]);
		};
		await refused();
		release();
		expect((await first).status).toBe(200);
		await refused();
		expect(sent("files.upload.abort")).toBe(0);
		expect(sent("files.upload.chunk")).toBe(1);
		expect((await finish(deviceId, uploadId)).status).toBe(200);
	});

	it("asks again after a lost answer, and does not claim to cancel what may be in place", async () => {
		const { deviceId, uploadId, release, sent } = await held();
		release(new OpError("unavailable", "Timed out.", { linkLost: true }));
		for (let attempt = 1; attempt <= 2; attempt++) {
			expect((await finish(deviceId, uploadId)).body.code).toBe("computer_did_not_answer");
			expect(sent("files.upload.commit")).toBe(attempt);
		}
		expect((await cancel(deviceId, uploadId)).body.code).toBe("conflict");
		expect(sent("files.upload.abort")).toBe(0);
	});

	it("cancels after a finish that never reached the computer", async () => {
		const { deviceId, uploadId, release } = await held();
		release(new OpError("unavailable", "Not connected.", { notConnected: true }));
		expect((await finish(deviceId, uploadId)).body.code).toBe("computer_offline");
		expect((await cancel(deviceId, uploadId)).status).toBe(204);
	});

	it("takes the computer's count of bytes from the error's details", async () => {
		const { m, deviceId } = await machine();
		uploads(m);
		const { uploadId } = (await start(deviceId)).body;
		m.onOp("files.upload.chunk", () => {
			throw new OpError("invalid", "not where the file ends", { received: 3 });
		});
		const res = await piece(deviceId, uploadId, 0, "ab");
		expect([res.body.code, res.body.details]).toEqual(["conflict", { received: 3 }]);
	});

	it("takes no bytes on a session's cookie from another origin", async () => {
		const { m, deviceId } = await machine();
		uploads(m);
		const { uploadId } = (await start(deviceId)).body;
		await db().sessions.updateOne(
			{ sessionId: owner.session.sessionId },
			{ $set: { authTime: new Date() } }
		);
		const entry = named("sendWorkspaceUploadBytes");
		const from = (origin: string) =>
			testRequest(routes[`/src/routes${routeIdOf(entry)}/+server.ts`].PATCH, {
				path: `${entry.path}?${new URLSearchParams(at(deviceId, { uploadId, offset: "0" }))}`,
				method: "PATCH",
				routeId: routeIdOf(entry) as never,
				headers: { cookie: owner.cookie, origin, "content-type": "application/octet-stream" },
				body: "ab",
			});
		expect((await from("https://elsewhere.example")).status).toBe(403);
		expect(m.opLog.filter((o) => o.op === "files.upload.chunk")).toEqual([]);
		expect((await from(TEST_ORIGIN)).status).toBe(204);
	});

	it("says a file is in the way", async () => {
		const { m, deviceId } = await machine();
		m.onOp("files.upload.begin", () => {
			throw new OpError("conflict", "exists", { revision: "r9" });
		});
		expect((await start(deviceId)).body).toMatchObject({
			code: "file_changed",
			details: { revision: "r9" },
		});
	});
});

describe("file events", () => {
	async function watch(deviceId: string, as?: { token: string }, path: string[] = ["a", "b"]) {
		const res = await send(named("watchWorkspaceFiles"), as ?? (await app()), {
			query: { ...at(deviceId), path },
		});
		if (res.status !== 200) return { res, reader: undefined as never };
		const reader = eventReader(res);
		streams.push(reader);
		return { res, reader };
	}
	function watching(m: Machine) {
		const ops: [string, unknown][] = [];
		m.onOp("files.watch", (args) => {
			ops.push(["watch", args]);
			return { watchId: "w1", ttlSeconds: 60 };
		});
		m.onOp("files.unwatch", (args) => {
			ops.push(["unwatch", args]);
			return {};
		});
		return ops;
	}
	const released = (ops: [string, unknown][]) =>
		vi.waitFor(() => expect(ops).toContainEqual(["unwatch", { watchId: "w1" }]));

	it("says ready, then what changed, padded, and releases the lease", async () => {
		const { m, deviceId } = await machine();
		const ops = watching(m);
		const { res, reader } = await watch(deviceId);
		expect(res.headers.get("cache-control")).toBe("no-store, no-transform");
		const first = await reader.next();
		expect(first).toMatchObject({ event: "ready" });
		expect(ops[0]).toEqual(["watch", { workspaceId: "ws1", paths: ["a", "b"] }]);
		m.ws.send(
			JSON.stringify({
				type: "notice",
				scope: { workspaceId: "ws1" },
				event: { kind: "files.changed", paths: ["a/c"] },
			})
		);
		const changed = await reader.next();
		expect(changed).toMatchObject({
			event: "changed",
			data: { paths: ["a/c"], overflow: false },
		});
		for (const event of [first, changed]) {
			expect(JSON.stringify((event as { data: object }).data).length % 128).toBe(0);
		}
		await reader.cancel();
		await released(ops);
	});

	it("takes 64 paths and no more", async () => {
		const { m, deviceId } = await machine();
		watching(m);
		const many = Array.from({ length: 65 }, (_, i) => `p${i}`);
		expect((await watch(deviceId, undefined, many)).res.status).toBe(400);
		expect((await watch(deviceId, undefined, many.slice(1))).res.status).toBe(200);
	});

	it("ends when the computer links again", async () => {
		const { m, deviceId, id } = await machine();
		watching(m);
		const { reader } = await watch(deviceId);
		await reader.next();
		await machine(FULL, id);
		expect(await reader.next()).toBe("closed");
	});

	it.each([
		["the right goes", async () => void (flags.access = false)],
		[
			"the computer goes",
			async (deviceId: string) =>
				void (await db().codeDevices.updateOne(
					{ _id: new ObjectId(deviceId) },
					{ $set: { status: "revoked", revokedAt: new Date() } }
				)),
		],
	])("ends when %s", async (_, lose) => {
		watchTimings.renewMs = 50;
		const { m, deviceId } = await machine();
		const ops = watching(m);
		const { reader } = await watch(deviceId);
		await reader.next();
		await lose(deviceId);
		expect(await reader.next()).toBe("closed");
		await released(ops);
	});

	it("goes on, renewing its lease, while nothing is withdrawn", async () => {
		watchTimings.renewMs = 50;
		const { m, deviceId } = await machine();
		const ops = watching(m);
		const { reader } = await watch(deviceId);
		await reader.next();
		await vi.waitFor(() => expect(ops.filter(([op]) => op === "watch").length).toBeGreaterThan(2));
		await reader.cancel();
		await released(ops);
	});

	it("ends when the app's access ends, and at the lifetime", async () => {
		const { m, deviceId } = await machine();
		const ops = watching(m);
		const token = await app();
		const { reader } = await watch(deviceId, token);
		await reader.next();
		const signIns = await db().appSignIns.find({ userId: owner.user._id }).toArray();
		await db().appSignIns.deleteMany({ userId: owner.user._id });
		for (const row of signIns) ringAppSignInEnded(row._id);
		expect(await reader.next()).toBe("closed");
		await released(ops);
		watchTimings.lifetimeMs = 50;
		const short = await watch(deviceId);
		await short.reader.next();
		expect(await short.reader.next()).toBe("closed");
	});

	it("limits the streams of a sign-in, and frees a place with each that ends", async () => {
		const { m, deviceId } = await machine();
		watching(m);
		const token = await app();
		const held = [];
		for (let i = 0; i < 8; i++) held.push(await watch(deviceId, token));
		const over = await watch(deviceId, token);
		expect([over.res.status, await code(over.res)]).toEqual([429, "rate_limited"]);
		await held[0].reader.cancel();
		expect((await watch(deviceId, token)).res.status).toBe(200);
	});

	it("gives the place back when the computer refuses the watch", async () => {
		const { m, deviceId } = await machine();
		m.onOp("files.watch", () => {
			throw new OpError("too_large", "too many leases");
		});
		const token = await app();
		for (let i = 0; i < 9; i++) {
			const { res } = await watch(deviceId, token);
			expect(await code(res)).toBe("rate_limited");
		}
		watching(m);
		expect((await watch(deviceId, token)).res.status).toBe(200);
	});
});

describe("old and new routes on the same computer", () => {
	async function old(
		method: "GET" | "POST",
		deviceId: string,
		sub: string,
		body?: unknown,
		query = "",
		type = "application/json"
	) {
		await db().sessions.updateOne(
			{ sessionId: owner.session.sessionId },
			{ $set: { authTime: new Date() } }
		);
		return testRequest(method === "GET" ? forwarder.GET : forwarder.POST, {
			method,
			path: `/api/v2/code/v1/workspaces/ws1/${sub}?device=${deviceId}${query}`,
			headers: { cookie: owner.cookie, origin: TEST_ORIGIN, "content-type": type },
			body:
				body instanceof Uint8Array ? (body as BodyInit) : body ? JSON.stringify(body) : undefined,
		});
	}

	/** Runs `call` and returns what it answered with and what it wrote to the audit. */
	async function observed<T>(deviceId: string, call: () => Promise<T>) {
		await db().codeAudit.deleteMany({});
		return { answer: await call(), audit: await auditRows(deviceId) };
	}

	it("leave the same audit rows and outcomes", async () => {
		const { m, deviceId } = await machine();
		uploads(m);
		serves(m, ["abc"]);
		m.onOp("files.zip.begin", () => ({ zipId: "z", name: "d", files: 1, bytes: 2, skipped: 0 }));
		m.onOp("files.zip.read", () => ({ content: "", eof: true }));

		const same = async (
			before: () => Promise<Response>,
			after: () => Promise<Response>,
			statuses: [number, number]
		) => {
			const a = await observed(deviceId, before);
			await a.answer.arrayBuffer();
			const b = await observed(deviceId, after);
			await b.answer.arrayBuffer();
			expect([a.answer.status, b.answer.status]).toEqual(statuses);
			expect(a.audit.length).toBeGreaterThan(0);
			expect(b.audit).toEqual(a.audit);
		};
		const v3 = (name: string, options: Send) => async () => send(named(name), await app(), options);
		const file = at(deviceId, { path: "d/a.html" });
		const save = { path: "d/a", content: "héllo", baseRevision: "r0" };
		const write = () => old("POST", deviceId, "files/content", save);
		const put = v3("saveWorkspaceFileContent", { body: { ...at(deviceId), ...save } });

		m.onOp("files.write", () => ({ entry: ENTRY }));
		await same(write, put, [200, 200]);
		m.onOp("files.write", () => {
			throw new OpError("conflict", "changed", { revision: "r2" });
		});
		await same(write, put, [409, 409]);
		const oldConflict = superjson.parse(await (await write()).text());
		expect(oldConflict).toEqual({ code: "conflict", message: "changed", revision: "r2" });

		m.onOp("files.delete", () => ({}));
		const gone = { path: "d/a", baseRevision: "r1" };
		await same(
			() => old("POST", deviceId, "files/delete", gone),
			v3("deleteWorkspaceFile", { query: at(deviceId, gone) }),
			[200, 204]
		);

		await same(
			() => old("GET", deviceId, "files/download", undefined, "&path=d/a.html"),
			v3("downloadWorkspaceFile", { query: file }),
			[200, 200]
		);
		await same(
			() => old("GET", deviceId, "files/zip", undefined, "&path=d"),
			v3("downloadWorkspaceFile", { query: at(deviceId, { path: "d", as: "zip" }) }),
			[200, 200]
		);

		const upload = { dir: ".", path: "a", size: 2 };
		await same(
			async () => {
				const begun = await old("POST", deviceId, "files/upload/begin", upload);
				const { uploadId } = superjson.parse<{ uploadId: string }>(await begun.text());
				await old(
					"POST",
					deviceId,
					"files/upload/chunk",
					Buffer.from("ab"),
					`&uploadId=${uploadId}&offset=0`,
					"application/octet-stream"
				);
				return old("POST", deviceId, "files/upload/commit", { uploadId, path: "a" });
			},
			async () => {
				const { uploadId } = (
					await ask("startWorkspaceUpload", { body: { ...at(deviceId), ...upload } })
				).body;
				await ask("sendWorkspaceUploadBytes", {
					query: at(deviceId, { uploadId, offset: "0" }),
					bytes: Buffer.from("ab"),
				});
				return v3("finishWorkspaceUpload", { body: { ...at(deviceId), uploadId } })();
			},
			[200, 200]
		);
	});

	it("audit the same refusals, and the old words are unchanged", async () => {
		const { deviceId } = await machine({
			machine: { capabilities: { files: true, fileWrite: true } },
			policy: POLICY,
		});
		const cases: [string, "GET" | "POST", string, unknown, string, string, Send][] = [
			[
				"deleteWorkspaceFile",
				"POST",
				"files/delete",
				{ path: "a", baseRevision: "r" },
				"",
				"galopin on this computer cannot delete files yet: update it to delete files here.",
				{ query: at(deviceId, { path: "a", baseRevision: "r" }) },
			],
			[
				"searchWorkspaceFiles",
				"GET",
				"files/find",
				undefined,
				"&q=a",
				"galopin on this computer cannot search files yet: update it to search files here.",
				{ query: at(deviceId, { in: "names", q: "a" }) },
			],
			[
				"downloadWorkspaceFile",
				"GET",
				"files/download",
				undefined,
				"&path=a",
				"galopin on this computer cannot send downloads yet: update it to download files here.",
				{ query: at(deviceId, { path: "a" }) },
			],
			[
				"startWorkspaceUpload",
				"POST",
				"files/upload/begin",
				{ path: "a", size: 1 },
				"",
				"galopin on this computer cannot take uploads yet: update it to upload files here.",
				{ body: { ...at(deviceId), path: "a", size: 1 } },
			],
		];
		for (const [name, method, sub, body, query, words, options] of cases) {
			const a = await observed(deviceId, () => old(method, deviceId, sub, body, query));
			const b = await observed(deviceId, () => ask(name, options));
			expect([a.answer.status, await a.answer.json()]).toEqual([
				403,
				{ message: words, status: 403 },
			]);
			expect([b.answer.status, b.answer.body.code, b.answer.body.detail]).toEqual([
				409,
				"not_supported_by_computer",
				words,
			]);
			expect(b.audit).toEqual(a.audit);
			expect(a.audit).toHaveLength(1);
		}
	});
});
