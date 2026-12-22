/**
 * Characterisation of the code panel's forwarder routes (ADR 0165): the proof that splitting the
 * catch-all into one route per resource changes nothing on the wire.
 *
 * It enumerates the allowlist the catch-all once held (`ENTRIES`: its 55 `RULES` entries, one row per alternative) and,
 * for every row, records what a request does: its status, its error message, and the ordered
 * calls it makes on the way (the machine ops it forwards, the audit rows it writes). The same
 * requests run against devices that refuse (files off, terminal vetoed, no capabilities), a
 * signed-out caller, no device, a device that is not the caller's, a wrong method, a POST
 * without a JSON content type, and a list of unknown paths. `routes-characterisation.expected.json`
 * holds the answers as the catch-all gave them, recorded before the split. It is never
 * regenerated to make a refactor pass: a difference is a wire change.
 *
 * The machine link is stubbed to answer its first op with a conflict, so what is recorded is the
 * route's own gate order and the first op it reaches, not the machine. The deep behaviour is the
 * job of the neighbouring specs, which drive a fake machine end to end.
 *
 * `UPDATE_CHARACTERISATION=1` rewrites the expected file (used once, on the catch-all).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ObjectId } from "mongodb";
import superjson from "superjson";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ log: [] as string[] }));

vi.mock("#lib/server/code/machines.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("#lib/server/code/machines.ts")>();
	const { OpError } = await import("#lib/types/machineProtocol.ts");
	class StubLink {
		constructor() {
			return new Proxy(this, {
				get: (_target, name) => {
					if (typeof name !== "string" || name === "then") return undefined;
					return async () => {
						calls.log.push(`link.${name}`);
						throw new OpError("conflict", "stub");
					};
				},
			});
		}
	}
	return { ...original, MachineLink: StubLink };
});

vi.mock("#lib/server/code/audit.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("#lib/server/code/audit.ts")>();
	return {
		...original,
		recordCodeAudit: async (_event: unknown, input: { action: string; outcome?: string }) => {
			calls.log.push(`audit.${input.action}${input.outcome ? `:${input.outcome}` : ""}`);
		},
	};
});

vi.mock("#lib/server/codeEnabled.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("#lib/server/codeEnabled.ts")>();
	return { ...original, codeTerminalEnabled: () => true };
});

import { collections, ready } from "#lib/server/database.ts";
import {
	cleanupTestData,
	createTestUser,
	type TestUser,
} from "#lib/server/api/__tests__/testHelpers.ts";
import { TEST_ORIGIN, testRequest } from "#lib/server/__tests__/testRequest.ts";
import { params as matchers } from "../../../../../params/index.ts";
import { dispatch, methodsOf, resolve } from "./forwarder";

type Method = "GET" | "POST" | "DELETE";

interface Entry {
	method: Method;
	/** Under `/api/v2/code/`, with sample ids. */
	path: string;
	/** A JSON body that passes the route's own check, so the request reaches its op. */
	body?: unknown;
	/** Raw bytes, not JSON (the upload chunk). */
	raw?: boolean;
}

const SHA = "a".repeat(64);
const W = "v1/workspaces/w1";
const A = "v1/agents/a1";

/** The catch-all's 55 `RULES` entries, as 71 rows: several entries are alternations (the file
 * sub-paths, the git ops, the upload phases), and each alternative is a row. In its order. */
const ENTRIES: Entry[] = [
	{ method: "GET", path: "v1/workspaces" },
	{ method: "POST", path: "v1/workspaces", body: { path: "/repo" } },
	{ method: "GET", path: "v1/workspaces/suggest?prefix=a" },
	{ method: "GET", path: W },
	{ method: "POST", path: `${W}/title`, body: { title: "t" } },
	{ method: "GET", path: `${W}/agents` },
	{ method: "GET", path: `${W}/files?path=.` },
	{ method: "GET", path: `${W}/files/stat?path=a` },
	{ method: "GET", path: `${W}/files/content?path=a` },
	{ method: "GET", path: `${W}/files/raw?path=a` },
	{ method: "GET", path: `${W}/files/status` },
	{ method: "GET", path: `${W}/files/download?path=a` },
	{ method: "GET", path: `${W}/files/zip?path=a` },
	{ method: "GET", path: `${W}/files/find?q=a` },
	{ method: "GET", path: `${W}/files/grep?q=a` },
	{ method: "GET", path: `${W}/git/status` },
	{ method: "GET", path: `${W}/git/diff?path=a` },
	{ method: "GET", path: `${W}/git/branches` },
	{ method: "POST", path: `${W}/git/stage`, body: { paths: ["a"] } },
	{ method: "POST", path: `${W}/git/unstage`, body: { paths: ["a"] } },
	{ method: "POST", path: `${W}/git/commit`, body: { message: "m" } },
	{ method: "POST", path: `${W}/git/branch`, body: { action: "create", name: "b" } },
	{
		method: "POST",
		path: `${W}/files/content`,
		body: { path: "a", content: "x", baseRevision: null },
	},
	{ method: "POST", path: `${W}/files/delete`, body: { path: "a", baseRevision: "r" } },
	{ method: "POST", path: `${W}/files/upload/begin`, body: { path: "a", size: 1 } },
	{ method: "POST", path: `${W}/files/upload/chunk?uploadId=u&offset=0`, raw: true },
	{ method: "POST", path: `${W}/files/upload/commit`, body: { uploadId: "u", path: "a" } },
	{ method: "POST", path: `${W}/files/upload/abort`, body: { uploadId: "u" } },
	{ method: "GET", path: `${W}/terminals` },
	{ method: "POST", path: `${W}/terminals`, body: { cols: 80, rows: 24 } },
	{ method: "POST", path: "v1/terminals/t1/name", body: { title: "t" } },
	{ method: "POST", path: "v1/terminals/t1/ticket", body: {} },
	{ method: "DELETE", path: "v1/terminals/t1" },
	{ method: "GET", path: "v1/agents" },
	{ method: "POST", path: "v1/agents", body: { workspaceId: "w1" } },
	{ method: "GET", path: "v1/permissions/pending" },
	{ method: "GET", path: "v1/providers" },
	{ method: "GET", path: "v1/providers/opencode/modes" },
	{ method: "GET", path: "v1/providers/opencode/models" },
	{ method: "GET", path: "v1/profiles" },
	{ method: "POST", path: "v1/profiles", body: { default: null, profiles: [] } },
	{ method: "GET", path: A },
	{ method: "DELETE", path: A },
	{ method: "GET", path: `${A}/attachments/${SHA}` },
	{ method: "GET", path: `${A}/subagents` },
	{ method: "GET", path: `${A}/subagents/s1/timeline` },
	{ method: "GET", path: `${A}/history?before=m&limit=10` },
	{ method: "POST", path: `${A}/messages`, body: { text: "hi" } },
	{ method: "GET", path: `${A}/commands` },
	{ method: "POST", path: `${A}/command`, body: { name: "c", arguments: "" } },
	{ method: "POST", path: `${A}/handoff`, body: { prompt: "p", carry: false } },
	{ method: "POST", path: `${A}/permissions/p1`, body: { decision: "once" } },
	{ method: "POST", path: `${A}/questions/q1`, body: { decision: "decline" } },
	{ method: "POST", path: `${A}/mode`, body: { modeId: "m" } },
	{ method: "POST", path: `${A}/model`, body: { modelId: "m" } },
	{ method: "POST", path: `${A}/cancel`, body: {} },
	{ method: "POST", path: `${A}/dequeue`, body: { id: "i" } },
	{ method: "POST", path: `${A}/compact`, body: {} },
	{ method: "POST", path: `${A}/revert`, body: { messageId: "m" } },
	{ method: "POST", path: `${A}/effort`, body: { effort: null } },
	{ method: "POST", path: `${A}/unrevert`, body: {} },
	{ method: "POST", path: `${A}/name`, body: { name: "n" } },
	{ method: "POST", path: `${A}/archive`, body: {} },
	{ method: "POST", path: `${W}/archive`, body: {} },
	{ method: "GET", path: `${A}/diff` },
	{ method: "GET", path: `${A}/changes` },
	{ method: "GET", path: `${A}/review-marks?turn=t` },
	{
		method: "POST",
		path: `${A}/review-marks`,
		body: { turn: "t", path: "a", pair: "p", kept: true, keptHunks: [], reverted: [] },
	},
	{ method: "GET", path: `${A}/permission-rules` },
	{ method: "POST", path: `${A}/permission-mode`, body: { mode: "deny" } },
	{ method: "DELETE", path: `${A}/permission-approvals/x1` },
];

/** Paths the allowlist never admitted, each tried with every method. */
const UNKNOWN_PATHS = [
	"",
	"v1",
	"v1/",
	"v1/nope",
	"v2/workspaces",
	"v1/workspaces/",
	"v1/workspaces/a%20b",
	"v1/workspaces/a%2Fb",
	// An encoded slash inside an id. The old catch-all decoded the path and served these
	// (`v1/workspaces/w1%2Fagents` as the workspace's agents, `v1/agents/a1%2Fcancel` as
	// sessionCancel, `v1/terminals/t1%2Fname` as the terminal's name); a route file's pattern
	// matches `%2F` only inside one segment, so they are now 404. A deliberate, safer narrowing.
	"v1/workspaces/w1%2Fagents",
	"v1/agents/a1%2Fcancel",
	"v1/terminals/t1%2Fname",
	"v1/workspaces/w1/files/unknown",
	"v1/workspaces/w1/files/upload/nope",
	"v1/workspaces/w1/git/nope",
	"v1/workspaces/w1/nope",
	"v1/terminals",
	"v1/terminals/t1/other",
	"v1/agents/a1/unknown",
	"v1/agents/a1/attachments/short",
	`v1/agents/a1/attachments/${"A".repeat(64)}`,
	"v1/agents/a%20b",
	"v1/agents/a1/subagents/s1",
	"v1/agents/a1/permission-approvals",
	"v1/providers/opencode",
	"v1/providers//modes",
	"v1/providers/opencode/modes/extra",
	"v1/permissions",
	"v1/profiles/x",
];

/** A valid id written with an encoded character, which the matcher must accept. */
const ENCODED_ID_PATHS = [
	"v1/workspaces/w%3A1",
	"v1/agents/a%3A1/cancel",
	"v1/providers/acp:@x%2Fy/models",
	"v1/providers/acp%3A%40x%2Fy/modes",
];

interface Fixture {
	user: TestUser;
	stranger: TestUser;
	devices: Record<string, string>;
}

let fx: Fixture;

const FULL_CAPS = {
	files: true,
	fileSearch: true,
	fileWrite: true,
	git: true,
	fileUpload: true,
	fileDownload: true,
	fileDelete: true,
	folderDownload: true,
	terminal: true,
	sessionChanges: true,
};

async function insertDevice(
	userId: ObjectId,
	status: "paired" | "pending",
	over: Record<string, unknown>
): Promise<string> {
	const _id = new ObjectId();
	await collections.codeDevices.insertOne({
		_id,
		userId,
		machineId: `m-${_id}`,
		name: "stub",
		status,
		sub: "s",
		iss: "i",
		backends: [{ id: "opencode" }, { id: "acp:@x/y" }],
		credentialState: "ok",
		createdAt: new Date(),
		updatedAt: new Date(),
		...over,
	} as never);
	return _id.toString();
}

beforeAll(async () => {
	await ready;
	const user = await createTestUser();
	const stranger = await createTestUser();
	const full = { machine: { capabilities: FULL_CAPS }, policy: policy("allowed") };
	fx = {
		user,
		stranger,
		devices: {
			full: await insertDevice(user.user._id, "paired", full),
			limited: await insertDevice(user.user._id, "paired", {
				machine: { capabilities: {} },
				policy: { ...policy("denied"), files: "off" },
			}),
			noWrite: await insertDevice(user.user._id, "paired", {
				machine: { capabilities: FULL_CAPS },
				policy: { ...policy("denied"), files: "read" },
			}),
			unpaired: await insertDevice(user.user._id, "pending", full),
			connectors: await insertDevice(user.user._id, "paired", {
				...full,
				machine: { mode: "connectors", capabilities: FULL_CAPS },
			}),
			foreign: await insertDevice(stranger.user._id, "paired", full),
			expired: await insertDevice(user.user._id, "paired", { ...full, credentialState: "expired" }),
		},
	};
}, 30_000);

afterAll(async () => {
	await cleanupTestData();
});

function policy(write: "allowed" | "denied") {
	return {
		workspaceRoots: [],
		allowFreeModels: false,
		files: "read",
		fileWrite: write,
		terminal: write,
	};
}

interface Probe {
	method: string;
	path: string;
	body?: unknown;
	raw?: boolean;
	noContentType?: boolean;
	device?: string | null;
	signedOut?: boolean;
}

/** What one request did: status, message, and the calls it made, in order. */
async function run(probe: Probe): Promise<string> {
	calls.log.length = 0;
	const [pathname, query = ""] = probe.path.split("?");
	const search = new URLSearchParams(query);
	if (probe.device !== null) search.set("device", fx.devices[probe.device ?? "full"]);
	const headers: Record<string, string> = {};
	if (!probe.noContentType) {
		headers["content-type"] = probe.raw ? "application/octet-stream" : "application/json";
	} else {
		// A form-typed POST must carry an Origin to pass the hook's CSRF check and reach the route.
		headers["content-type"] = "text/plain";
		headers.origin = TEST_ORIGIN;
	}
	const hasBody = probe.method !== "GET" && probe.method !== "HEAD";
	const res = await testRequest(dispatch, {
		method: probe.method,
		path: `/api/v2/code/${pathname}?${search}`,
		headers,
		body: hasBody
			? probe.raw
				? new Uint8Array([1, 2, 3])
				: JSON.stringify(probe.body ?? {})
			: undefined,
		locals: { ...fx.user.locals, ...(probe.signedOut ? { user: undefined } : {}) },
	});
	const text = await res.text();
	let message = "";
	if (res.status >= 400 || !res.headers.get("content-type")?.includes("json")) {
		try {
			// An `error()` body is plain JSON; a `superjsonResponse` body wraps it in `json`.
			const parsed = JSON.parse(text) as { message?: string; json?: { message?: string } };
			message = parsed.message ?? superjson.parse<{ message?: string }>(text)?.message ?? "";
		} catch {
			message = text.slice(0, 80);
		}
	}
	const allow = res.status === 405 ? ` allow=${res.headers.get("allow")}` : "";
	return `${res.status} ${message}${allow} | ${calls.log.join(",")}`;
}

const ALLOWED = new Map<string, Set<string>>();
for (const entry of ENTRIES) {
	const key = entry.path.split("?")[0];
	ALLOWED.set(key, (ALLOWED.get(key) ?? new Set()).add(entry.method));
}

async function record(): Promise<Record<string, string>> {
	const out: Record<string, string> = {};
	for (const entry of ENTRIES) {
		const base = `${entry.method} ${entry.path}`;
		const probe = { ...entry };
		for (const device of ["full", "limited", "noWrite", "expired"]) {
			out[`${base} [${device}]`] = await run({ ...probe, device });
		}
		out[`${base} [signed out]`] = await run({ ...probe, signedOut: true });
		out[`${base} [no device]`] = await run({ ...probe, device: null });
		for (const device of ["foreign", "unpaired", "connectors"]) {
			out[`${base} [${device}]`] = await run({ ...probe, device });
		}
		if (entry.method !== "GET" && !entry.raw) {
			out[`${base} [no content type]`] = await run({ ...probe, noContentType: true });
		}
		const allowed = ALLOWED.get(entry.path.split("?")[0]) ?? new Set();
		for (const method of ["GET", "POST", "DELETE", "PUT", "PATCH"]) {
			if (allowed.has(method)) continue;
			const key = `${method} ${entry.path.split("?")[0]} [wrong method]`;
			out[key] ??= await run({ method, path: entry.path.split("?")[0], body: {} });
		}
	}
	for (const path of [...UNKNOWN_PATHS, ...ENCODED_ID_PATHS]) {
		for (const method of ["GET", "POST", "DELETE", "PUT", "PATCH"]) {
			out[`${method} ${path || "(empty)"} [unknown]`] = await run({ method, path, body: {} });
			if (method === "POST") {
				out[`${method} ${path || "(empty)"} [unknown, no content type]`] = await run({
					method,
					path,
					body: {},
					noContentType: true,
				});
			}
		}
		out[`GET ${path || "(empty)"} [unknown, signed out]`] = await run({
			method: "GET",
			path,
			signedOut: true,
		});
	}
	return out;
}

const EXPECTED_FILE = fileURLToPath(
	new URL("./routes-characterisation.expected.json", import.meta.url)
);

describe("the code panel's forwarder routes keep their wire behaviour", () => {
	it("has a row for each alternative of the 55 allowlist entries", () => {
		expect(ENTRIES).toHaveLength(71);
	});

	it("serves every allowlisted path and method, refuses the rest, and gates in the same order", async () => {
		const actual = await record();
		if (process.env.UPDATE_CHARACTERISATION) {
			writeFileSync(EXPECTED_FILE, `${JSON.stringify(actual, null, "\t")}\n`);
			return;
		}
		const expected = JSON.parse(readFileSync(EXPECTED_FILE, "utf8")) as Record<string, string>;
		expect(Object.keys(actual)).toEqual(Object.keys(expected));
		expect(actual).toEqual(expected);
	}, 300_000);

	it("routes every allowlisted entry to a route file that serves its method itself", () => {
		for (const entry of ENTRIES) {
			const match = resolve(`/api/v2/code/${entry.path.split("?")[0]}`);
			expect(match, entry.path).not.toBeNull();
			expect(match?.route.file, entry.path).toContain("v1/");
			expect(methodsOf(match?.route.mod ?? {}), entry.path).toContain(entry.method);
		}
	});
});

/**
 * The harness (`forwarder.ts`) ports SvelteKit's route ranking; this is its check against the real
 * thing. Kit's own `create_manifest_data` parses and orders the route files, and its own
 * `find_route` and `exec` run the patterns and the `src/params` matchers, exactly as `respond` does
 * (the decoded pathname, routes in Kit's order). Kit exports none of this, so the modules are
 * imported by path; a Kit upgrade that moves them fails this spec loudly rather than silently.
 */
describe("the harness routes as SvelteKit's own router does", () => {
	type KitRoute = { id: string; pattern: RegExp; params: unknown[] };
	let kitRoutes: KitRoute[];
	let findRoute: (
		path: string,
		routes: KitRoute[],
		matchers: unknown
	) => { route: KitRoute; params: Record<string, unknown> } | null;
	let decodePathname: (path: string) => string;

	beforeAll(async () => {
		const kit = `${pathToFileURL(`${process.cwd()}/node_modules/@sveltejs/kit/src/`).href}`;
		const manifest = await import(
			/* @vite-ignore */ `${kit}core/sync/create_manifest_data/index.js`
		);
		const config = await import(/* @vite-ignore */ `${kit}core/config/index.js`);
		const routing = await import(/* @vite-ignore */ `${kit}utils/routing.js`);
		const url = await import(/* @vite-ignore */ `${kit}utils/url.js`);
		const validated = config.process_config(config.validate_config({}), process.cwd());
		kitRoutes = manifest.default(validated, process.cwd()).routes;
		findRoute = routing.find_route;
		decodePathname = url.decode_pathname;
	});

	const paths = [
		...new Set([
			...ENTRIES.map((entry) => entry.path.split("?")[0]),
			...UNKNOWN_PATHS,
			...ENCODED_ID_PATHS,
		]),
	];

	/** `/api/v2/code/v1/agents/[id=codeId]` is `v1/agents/[id=codeId]/+server.ts`. */
	const fileOf = (id: string) => `${id.replace("/api/v2/code/", "")}/+server.ts`;

	it("finds the route files this spec's paths are served from in Kit's manifest", () => {
		const served = new Set(kitRoutes.map((route) => fileOf(route.id)));
		for (const route of resolveAll()) expect(served.has(route.file), route.file).toBe(true);
	});

	function resolveAll() {
		return paths.flatMap((path) => {
			const match = resolve(`/api/v2/code/${path}`);
			return match ? [match.route] : [];
		});
	}

	it("picks the same route file and parameters for every allowlisted, refused and encoded path", () => {
		const disagreements: string[] = [];
		for (const path of paths) {
			const pathname = `/api/v2/code/${path}`;
			// Kit matches the decoded pathname and tolerates a trailing slash in the pattern.
			const kit = findRoute(decodePathname(pathname), kitRoutes, matchers);
			const mine = resolve(pathname);
			const kitFile = kit ? fileOf(kit.route.id) : null;
			const mineFile = mine?.route.file ?? null;
			// A trailing slash is a 308 before any handler runs, so its params are never read (Kit keeps
			// the slash in a rest value, the harness drops it).
			const redirected = pathname.endsWith("/");
			const kitParams = kit && !redirected ? JSON.stringify(kit.params) : "";
			const mineParams = mine && !redirected ? JSON.stringify(mine.params) : "";
			if (kitFile !== mineFile || kitParams !== mineParams) {
				disagreements.push(
					`${path || "(empty)"}: kit ${kitFile} ${kitParams}, harness ${mineFile} ${mineParams}`
				);
			}
		}
		expect(disagreements).toEqual([]);
	});

	it("serves every allowlisted entry from a route that is not the catch-all", () => {
		for (const entry of ENTRIES) {
			const pathname = `/api/v2/code/${entry.path.split("?")[0]}`;
			const kit = findRoute(decodePathname(pathname), kitRoutes, matchers);
			expect(kit?.route.id, entry.path).not.toBe("/api/v2/code/[...path]");
		}
	});
});
