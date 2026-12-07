import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { strToU8, zipSync } from "fflate";

vi.mock("$lib/server/config", () => ({
	config: new Proxy({} as Record<string, string>, { get: (_t, key: string) => process.env[key] }),
}));
vi.mock("$app/paths", () => ({ base: "/chat" }));

import {
	euroOfficeConfig,
	euroOfficeState,
	isEuroOfficeEnabled,
	logEuroOfficeAtBoot,
	readEuroOfficeEnv,
	toServerUrl,
	type EuroOfficeConfig,
} from "./config";
import { bearerOf, signJwt, verifyJwt } from "./jwt";
import { documentKey, mintLink, readLink } from "./tokens";
import { inspectOoxml, MAX_ENTRIES } from "./ooxml";
import { isOwnSave, officeExtension, officeMime } from "./kinds";
import {
	callerAllowed,
	CALLER_BURST_PER_SECOND,
	LINK_PER_MINUTE,
	linkAllowed,
	resetEuroOfficeLimits,
} from "./rateLimit";
import {
	editorLooksUp,
	euroOfficeHealth,
	peekEuroOfficeHealth,
	resetEuroOfficeHealth,
	versionFromDiscovery,
	versionFromIndex,
} from "./health";
import { isDocumentServerRoute, loggablePath } from "./hook";
import { safeRequestFields } from "$lib/server/hooks/safeLogFields";
import { makeOffice } from "./testOoxml";

const SECRET = "s".repeat(48);
const KEYS = [
	"CHAT_EURO_OFFICE_URL",
	"CHAT_EURO_OFFICE_JWT_SECRET",
	"CHAT_EURO_OFFICE_INTERNAL_URL",
	"CHAT_EURO_OFFICE_CALLBACK_URL",
	"PUBLIC_ORIGIN",
	"CHAT_SECRET_KEY",
];
let saved: Record<string, string | undefined>;

beforeEach(() => {
	saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
	for (const k of KEYS) delete process.env[k];
	process.env.CHAT_EURO_OFFICE_URL = "https://chat.example.org/office/";
	process.env.CHAT_EURO_OFFICE_JWT_SECRET = SECRET;
	process.env.PUBLIC_ORIGIN = "https://chat.example.org";
	resetEuroOfficeLimits();
});
afterEach(() => {
	for (const k of KEYS) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
});

const env = (over: Partial<Parameters<typeof readEuroOfficeEnv>[0]> = {}) =>
	readEuroOfficeEnv({
		url: "https://office.example.org",
		secret: SECRET,
		publicOrigin: "https://chat.example.org",
		basePath: "/chat",
		...over,
	});
const problemsOf = (state: ReturnType<typeof readEuroOfficeEnv>) =>
	state.state === "invalid" ? state.problems.join("\n") : "";

describe("settings, checked at boot", () => {
	it("is off, silently, when nothing is set", () => {
		expect(readEuroOfficeEnv({})).toEqual({ state: "off" });
		expect(readEuroOfficeEnv({ url: "  ", secret: "" })).toEqual({ state: "off" });
	});

	it("is on with a URL and a long enough secret, and the callback follows the public origin and base path", () => {
		const state = env();
		expect(state).toMatchObject({
			state: "on",
			config: {
				publicUrl: "https://office.example.org",
				internalUrl: "https://office.example.org",
				callbackBase: "https://chat.example.org/chat",
			},
		});
	});

	it("takes an internal URL and a callback URL, trailing slashes dropped", () => {
		expect(
			env({ internalUrl: "http://euro-office/", callbackUrl: "http://chat:3000/chat/" })
		).toMatchObject({
			state: "on",
			config: { internalUrl: "http://euro-office", callbackBase: "http://chat:3000/chat" },
		});
	});

	it("says exactly what is wrong, naming the variable, for each mistake", () => {
		expect(problemsOf(env({ url: "" }))).toContain("CHAT_EURO_OFFICE_URL is empty");
		expect(problemsOf(env({ url: "file:///etc/passwd" }))).toContain("must start with http");
		expect(problemsOf(env({ url: "not a url" }))).toContain("not a valid URL");
		expect(problemsOf(env({ url: "https://u:p@office.example.org" }))).toContain("user name");
		expect(problemsOf(env({ url: "https://office.example.org/?a=1" }))).toContain("query");
		expect(problemsOf(env({ secret: "" }))).toContain("CHAT_EURO_OFFICE_JWT_SECRET is empty");
		expect(problemsOf(env({ secret: "short" }))).toContain("shorter than 32");
		expect(problemsOf(env({ internalUrl: "ftp://x" }))).toContain("CHAT_EURO_OFFICE_INTERNAL_URL");
		expect(problemsOf(env({ callbackUrl: "http://chat:3000" }))).toContain(
			"must include the app's path (/chat)"
		);
		expect(problemsOf(env({ publicOrigin: "" }))).toContain(
			"CHAT_EURO_OFFICE_CALLBACK_URL is empty"
		);
	});

	it("refuses http for the editor when the chat is served over https (browsers block it)", () => {
		expect(problemsOf(env({ url: "http://office.example.org" }))).toContain("over https");
		// Plain http on both sides (a local trial) is fine.
		expect(env({ url: "http://localhost:8080", publicOrigin: "http://localhost:3000" }).state).toBe(
			"on"
		);
	});

	it("a half-set configuration is invalid, not off, so it is reported", () => {
		expect(env({ url: "", secret: SECRET }).state).toBe("invalid");
		expect(readEuroOfficeEnv({ internalUrl: "http://x" }).state).toBe("invalid");
	});

	it("never puts the secret in a problem", () => {
		expect(problemsOf(env({ url: "ftp://x", secret: "short-secret" }))).not.toContain(
			"short-secret"
		);
	});

	it("reads the process environment: the secret from the environment only", () => {
		expect(isEuroOfficeEnabled()).toBe(true);
		expect(euroOfficeConfig()).toMatchObject({
			publicUrl: "https://chat.example.org/office",
			callbackBase: "https://chat.example.org/chat",
		});
		process.env.CHAT_EURO_OFFICE_JWT_SECRET = "short";
		expect(euroOfficeConfig()).toBeNull();
		expect(euroOfficeState().state).toBe("invalid");
	});

	it("logs one error line per problem and one info line when on, and refuses nothing", () => {
		const log = { info: vi.fn(), error: vi.fn() };
		logEuroOfficeAtBoot(log, env({ secret: "short", url: "ftp://x" }));
		expect(log.error).toHaveBeenCalledTimes(2);
		expect(String(log.error.mock.calls[0][1])).toContain("[euro-office] Office editor stays off");
		logEuroOfficeAtBoot(log, env());
		expect(log.info).toHaveBeenCalledTimes(1);
		const quiet = { info: vi.fn(), error: vi.fn() };
		logEuroOfficeAtBoot(quiet, { state: "off" });
		expect(quiet.info).not.toHaveBeenCalled();
		expect(quiet.error).not.toHaveBeenCalled();
	});
});

describe("toServerUrl: Cerea fetches only what the configured server names", () => {
	const cfg = (): EuroOfficeConfig => {
		const c = euroOfficeConfig();
		if (!c) throw new Error("not configured");
		return c;
	};

	it("follows the configured server, at its internal address", () => {
		process.env.CHAT_EURO_OFFICE_INTERNAL_URL = "http://euro-office";
		expect(toServerUrl("https://chat.example.org/office/cache/files/a/out.docx?md5=1", cfg())).toBe(
			"http://euro-office/cache/files/a/out.docx?md5=1"
		);
		expect(toServerUrl("http://euro-office/cache/files/a/out.docx", cfg())).toBe(
			"http://euro-office/cache/files/a/out.docx"
		);
	});

	it("refuses another host, another scheme or port, and cloud metadata or loopback addresses", () => {
		for (const url of [
			"https://evil.example.net/office/cache/a.docx",
			"http://169.254.169.254/latest/meta-data/",
			"http://localhost:3000/chat/api",
			"http://127.0.0.1/office/x",
			"http://chat.example.org/office/x", // scheme differs
			"https://chat.example.org:8443/office/x", // port differs
			"file:///etc/passwd",
			"javascript:alert(1)",
			"https://chat.example.org@evil.example.net/office/x",
			"https://user:pass@chat.example.org/office/x",
			"not a url",
			"",
		]) {
			expect(toServerUrl(url, cfg()), url).toBeNull();
		}
	});

	it("refuses a path outside the server's prefix, a lookalike prefix, and a climb out of it", () => {
		expect(toServerUrl("https://chat.example.org/chat/api/x", cfg())).toBeNull();
		expect(toServerUrl("https://chat.example.org/office-evil/x", cfg())).toBeNull();
		expect(toServerUrl("https://chat.example.org/office/../chat/x", cfg())).toBeNull();
		expect(toServerUrl("https://chat.example.org/office/%2e%2e/chat/x", cfg())).toBeNull();
	});
});

describe("JWT", () => {
	it("signs and verifies, and refuses a wrong key, a tampered body, alg none and an expired token", async () => {
		const token = await signJwt({ a: 1 }, SECRET);
		expect(await verifyJwt(token, SECRET)).toMatchObject({ a: 1 });
		expect(await verifyJwt(token, "x".repeat(48))).toBeNull();
		const [h, p, s] = token.split(".");
		const tampered = Buffer.from(JSON.stringify({ a: 2 })).toString("base64url");
		expect(await verifyJwt(`${h}.${tampered}.${s}`, SECRET)).toBeNull();
		const none = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${p}.`;
		expect(await verifyJwt(none, SECRET)).toBeNull();
		const expired = await signJwt({ a: 1 }, SECRET, { expiresInSeconds: -10 });
		expect(await verifyJwt(expired, SECRET)).toBeNull();
		expect(await verifyJwt(undefined, SECRET)).toBeNull();
		expect(await verifyJwt("garbage", SECRET)).toBeNull();
	});

	it("takes the token from a Bearer header", () => {
		expect(bearerOf("Bearer abc.def")).toBe("abc.def");
		expect(bearerOf("bearer abc")).toBe("abc");
		expect(bearerOf("Basic abc")).toBeNull();
		expect(bearerOf(null)).toBeNull();
	});
});

describe("links and document keys", () => {
	const scope = { cid: "c1", name: "a.docx", sha: "a".repeat(64), mid: "m1" };

	it("a link opens only for its own purpose and carries its scope", async () => {
		const file = await mintLink("eo-file", scope);
		expect(await readLink("eo-file", file)).toEqual(scope);
		expect(await readLink("eo-callback", file)).toBeNull();
		expect(await readLink("eo-file", "x.y.z")).toBeNull();
	});

	it("a link signed with the shared secret itself is not one of Cerea's", async () => {
		const forged = await signJwt({ ...scope, purpose: "eo-file" }, SECRET);
		expect(await readLink("eo-file", forged)).toBeNull();
	});

	it("the file link lives 15 minutes, the callback link a day", async () => {
		const file = await mintLink("eo-file", scope);
		const callback = await mintLink("eo-callback", scope);
		const exp = (jwt: string) =>
			JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString()).exp -
			Math.floor(Date.now() / 1000);
		expect(exp(file)).toBeLessThanOrEqual(15 * 60);
		expect(exp(file)).toBeGreaterThan(14 * 60);
		expect(exp(callback)).toBeLessThanOrEqual(24 * 60 * 60);
		expect(exp(callback)).toBeGreaterThan(23 * 60 * 60);
	});

	it("a link is no longer read once expired", async () => {
		vi.useFakeTimers();
		try {
			const file = await mintLink("eo-file", scope);
			vi.setSystemTime(Date.now() + 16 * 60 * 1000);
			expect(await readLink("eo-file", file)).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps a version's key, and gives another version, file or chat another one", () => {
		const key = documentKey(scope);
		expect(documentKey({ ...scope })).toBe(key);
		expect(documentKey({ ...scope, sha: "b".repeat(64) })).not.toBe(key);
		expect(documentKey({ ...scope, name: "b.docx" })).not.toBe(key);
		expect(documentKey({ ...scope, cid: "c2" })).not.toBe(key);
		expect(key).toMatch(/^[A-Za-z0-9_-]{40}$/);
	});

	it("uses CHAT_SECRET_KEY for links when set, so a leaked shared secret cannot forge one", async () => {
		process.env.CHAT_SECRET_KEY = "k".repeat(40);
		const file = await mintLink("eo-file", scope);
		expect(await readLink("eo-file", file)).toEqual(scope);
		delete process.env.CHAT_SECRET_KEY;
		expect(await readLink("eo-file", file)).toBeNull();
	});
});

describe("Office package check", () => {
	it("accepts a package of the kind that was opened and ignores dates in the digest", () => {
		for (const kind of ["docx", "xlsx", "pptx"] as const) {
			const a = inspectOoxml(makeOffice(kind, "same", { stamp: "2026-01-01" }), kind);
			const b = inspectOoxml(makeOffice(kind, "same", { stamp: "2026-02-02" }), kind);
			const c = inspectOoxml(makeOffice(kind, "other"), kind);
			expect(a.ok && b.ok && c.ok).toBe(true);
			if (a.ok && b.ok && c.ok) {
				expect(a.digest).toBe(b.digest);
				expect(a.digest).not.toBe(c.digest);
			}
		}
	});

	it("refuses what is not a zip, a package of another kind, or a zip without an Office manifest", () => {
		expect(inspectOoxml(Buffer.from("hello world, this is not a zip"), "docx")).toMatchObject({
			ok: false,
		});
		expect(inspectOoxml(Buffer.alloc(0), "docx")).toMatchObject({ ok: false });
		expect(inspectOoxml(makeOffice("xlsx", "x"), "docx")).toMatchObject({
			ok: false,
			reason: "not a docx package",
		});
		const bare = Buffer.from(zipSync({ "readme.txt": strToU8("hi") }));
		expect(inspectOoxml(bare, "docx")).toMatchObject({ ok: false });
		// A zip signature with a broken directory.
		expect(
			inspectOoxml(Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.alloc(40)]), "docx")
		).toMatchObject({
			ok: false,
		});
	});

	it("refuses entries that try to climb out or name an absolute path", () => {
		for (const name of ["../evil.txt", "/etc/passwd", "a\\b.txt", "word/../../x"]) {
			const bytes = makeOffice("docx", "x", { extra: { [name]: strToU8("x") } });
			expect(inspectOoxml(bytes, "docx"), name).toMatchObject({
				ok: false,
				reason: "an entry has an unsafe path",
			});
		}
	});

	it("refuses a package with too many entries", () => {
		const extra: Record<string, Uint8Array> = {};
		for (let i = 0; i <= MAX_ENTRIES; i += 1) extra[`e/${i}`] = new Uint8Array(0);
		expect(inspectOoxml(makeOffice("docx", "x", { extra }), "docx")).toMatchObject({
			ok: false,
			reason: "too many entries",
		});
	});

	it("refuses a package that would unpack to far more than it weighs (a zip bomb)", () => {
		// Zeros deflate a thousandfold: refused on the size the zip declares, never unpacked.
		const big = new Uint8Array(8 * 1024 * 1024);
		const bytes = makeOffice("docx", "x", { extra: { "word/media/bomb.bin": big } });
		expect(bytes.byteLength).toBeLessThan(100 * 1024);
		expect(inspectOoxml(bytes, "docx", { maxUnpackedBytes: 1024 * 1024 })).toMatchObject({
			ok: false,
			reason: "unpacks to too much data",
		});
		// The real limit is 256 MiB: an ordinary package is far under it.
		expect(inspectOoxml(makeOffice("docx", "x"), "docx").ok).toBe(true);
	});

	it("refuses a large part that expands far more than a document ever does, whatever the total", () => {
		// 4 MiB of zeros packs to a few KB: over the 200x ratio for a part past 1 MiB.
		const bomb = makeOffice("docx", "x", {
			extra: { "word/media/zeros.bin": new Uint8Array(4 * 1024 * 1024) },
		});
		expect(inspectOoxml(bomb, "docx")).toMatchObject({
			ok: false,
			reason: "unpacks to too much data",
		});
		// A small part may compress as well as it likes.
		const small = makeOffice("docx", "x", {
			extra: { "word/media/zeros.bin": new Uint8Array(512 * 1024) },
		});
		expect(inspectOoxml(small, "docx").ok).toBe(true);
	});

	it("counts what actually unpacks, not what the directory claims", () => {
		const bytes = makeOffice("docx", "x", {
			extra: { "word/media/a.bin": new Uint8Array(900 * 1024) },
		});
		// The claim is within the cap but what inflates is not: refused while streaming.
		expect(inspectOoxml(bytes, "docx", { maxUnpackedBytes: 1024 * 1024 }).ok).toBe(true);
		expect(inspectOoxml(bytes, "docx", { maxUnpackedBytes: 800 * 1024 })).toMatchObject({
			ok: false,
			reason: "unpacks to too much data",
		});
	});
});

describe("file kinds", () => {
	it("knows the three Office extensions and their types", () => {
		expect(officeExtension("A.DOCX")).toBe("docx");
		expect(officeExtension("b.xlsx")).toBe("xlsx");
		expect(officeExtension("c.pptx")).toBe("pptx");
		expect(officeExtension("d.pdf")).toBeNull();
		expect(officeMime("a.xlsx")).toContain("spreadsheetml");
		expect(officeMime("a.txt")).toBe("application/octet-stream");
	});
});

describe("session ownership of saves", () => {
	const key = "K";
	it("the newest version is the session's own when it is what it opened or one of its saves", () => {
		expect(isOwnSave(null, "a", key)).toBe(true);
		expect(isOwnSave({ sha256: "a" }, "a", key)).toBe(true);
		expect(isOwnSave({ sha256: "b", tool: "office_editor", editorSession: key }, "a", key)).toBe(
			true
		);
		// The assistant's edit, another session's save, a restore: not its own.
		expect(isOwnSave({ sha256: "b", tool: "doc_edit" }, "a", key)).toBe(false);
		expect(
			isOwnSave({ sha256: "b", tool: "office_editor", editorSession: "other" }, "a", key)
		).toBe(false);
	});
});

describe("rate limits", () => {
	it("stops a caller that bursts, and a file that loops, and counts per file", () => {
		const now = 1_000_000;
		for (let i = 0; i < CALLER_BURST_PER_SECOND; i += 1)
			expect(callerAllowed("1.2.3.4", now)).toBe(true);
		expect(callerAllowed("1.2.3.4", now)).toBe(false);
		expect(callerAllowed("5.6.7.8", now)).toBe(true);
		for (let i = 0; i < LINK_PER_MINUTE; i += 1)
			expect(linkAllowed("c1", "a.docx", now)).toBe(true);
		expect(linkAllowed("c1", "a.docx", now)).toBe(false);
		expect(linkAllowed("c1", "b.docx", now)).toBe(true);
	});
});

describe("version from the server's discovery document", () => {
	it("reads the version out of the editors' addresses", () => {
		expect(
			versionFromDiscovery(
				'<action urlsrc="https://h/office/9.3.8-12/web-apps/apps/documenteditor/main/index.html?"/>'
			)
		).toBe("9.3.8");
		expect(versionFromDiscovery("<wopi-discovery/>")).toBeUndefined();
	});

	it("reads it from the stock server's start page when there is no discovery document", () => {
		expect(versionFromIndex("<html><body>Version: 9.3.8. Build: 37</body></html>")).toBe("9.3.8");
		expect(versionFromIndex("<html>no version here</html>")).toBeUndefined();
	});
});

describe("is the server up", () => {
	const answer = (up: boolean) =>
		vi.fn(async (url: string) =>
			String(url).endsWith("/healthcheck")
				? new Response(up ? "true" : "false")
				: new Response('<x urlsrc="https://h/office/9.3.8-12/web-apps/"/>')
		);
	afterEach(() => {
		vi.unstubAllGlobals();
		resetEuroOfficeHealth();
	});

	it("says up with its version, down when it does not say true, and unreachable when it does not answer", async () => {
		vi.stubGlobal("fetch", answer(true));
		expect(await euroOfficeHealth(1_000)).toEqual({ reachable: true, version: "9.3.8" });
		resetEuroOfficeHealth();
		vi.stubGlobal("fetch", answer(false));
		expect(await euroOfficeHealth(1_000)).toEqual({ reachable: false });
		resetEuroOfficeHealth();
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Promise.reject(new Error("connect ECONNREFUSED")))
		);
		expect(await euroOfficeHealth(1_000)).toEqual({ reachable: false });
	});

	it("finds the version on the start page when discovery answers 404 (the stock server), and leaves it out when neither says", async () => {
		const stock = (index: string | null) =>
			vi.fn(async (url: string) => {
				const u = String(url);
				if (u.endsWith("/healthcheck")) return new Response("true");
				if (u.endsWith("/index.html") && index !== null) return new Response(index);
				return new Response("not found", { status: 404 });
			});
		vi.stubGlobal("fetch", stock("<p>Version: 9.3.8. Build: 37</p>"));
		expect(await euroOfficeHealth(1_000)).toEqual({ reachable: true, version: "9.3.8" });
		resetEuroOfficeHealth();
		vi.stubGlobal("fetch", stock(null));
		expect(await euroOfficeHealth(1_000)).toEqual({ reachable: true });
	});

	it("remembers an answer for a while, and a down answer for less", async () => {
		const spy = answer(true);
		vi.stubGlobal("fetch", spy);
		await euroOfficeHealth(1_000);
		const calls = spy.mock.calls.length;
		await euroOfficeHealth(20_000);
		expect(spy.mock.calls.length).toBe(calls);
		await euroOfficeHealth(40_000);
		expect(spy.mock.calls.length).toBeGreaterThan(calls);
	});

	it("is never asked for the page: unknown counts as up, then the remembered answer rules, without waiting", async () => {
		let release: (r: Response) => void = () => undefined;
		const slow = vi.fn(() => new Promise<Response>((resolve) => (release = resolve)));
		vi.stubGlobal("fetch", slow);
		expect(peekEuroOfficeHealth()).toBeUndefined();
		// The first look starts a probe in the background and does not wait for it.
		expect(editorLooksUp(1_000)).toBe(true);
		expect(slow).toHaveBeenCalledTimes(1);
		release(new Response("false"));
		await vi.waitFor(() => expect(peekEuroOfficeHealth()).toEqual({ reachable: false }));
		// Known down: no editor offered, and a stale answer is refreshed in the background.
		expect(editorLooksUp(2_000)).toBe(false);
		vi.stubGlobal("fetch", answer(true));
		expect(editorLooksUp(60_000)).toBe(false);
		await vi.waitFor(() => expect(peekEuroOfficeHealth()?.reachable).toBe(true));
		expect(editorLooksUp(60_100)).toBe(true);
	});

	it("offers nothing when no editor is configured, and asks nothing", () => {
		delete process.env.CHAT_EURO_OFFICE_URL;
		const spy = answer(true);
		vi.stubGlobal("fetch", spy);
		expect(editorLooksUp()).toBe(false);
		expect(spy).not.toHaveBeenCalled();
	});
});

describe("no session on the server's routes", () => {
	it("logs the route, never the signed token, in the fields a request is logged with", () => {
		const token = "eyJhbGciOiJIUzI1NiJ9.payload.signature";
		const fields = safeRequestFields({
			locals: {},
			route: { id: "/euro-office/callback/[token]" },
			url: new URL(`http://x/chat/euro-office/callback/${token}`),
			params: { token },
		} as never);
		expect(JSON.stringify(fields)).not.toContain(token);
		expect(fields).toMatchObject({
			url: "/euro-office/callback/[token]",
			routeId: "/euro-office/callback/[token]",
		});
		expect(fields.params).toBeUndefined();
		// Every other route keeps its path and params.
		const other = safeRequestFields({
			locals: {},
			route: { id: "/conversation/[id]" },
			url: new URL("http://x/chat/conversation/1"),
			params: { id: "1" },
		} as never);
		expect(other).toMatchObject({ url: "/chat/conversation/1", params: { id: "1" } });
	});

	it("knows its two routes and logs the route instead of the signed path", () => {
		expect(isDocumentServerRoute("/euro-office/file/[token]")).toBe(true);
		expect(isDocumentServerRoute("/euro-office/callback/[token]")).toBe(true);
		expect(isDocumentServerRoute("/conversation/[id]/euro-office")).toBe(false);
		expect(isDocumentServerRoute(null)).toBe(false);
		const path = "/chat/euro-office/file/eyJhbGciOiJIUzI1NiJ9.secret.sig";
		expect(
			loggablePath({
				route: { id: "/euro-office/file/[token]" },
				url: new URL(`http://x${path}`),
			} as never)
		).toBe("/euro-office/file/[token]");
		expect(
			loggablePath({
				route: { id: "/conversation/[id]" },
				url: new URL("http://x/chat/conversation/1"),
			} as never)
		).toBe("/chat/conversation/1");
	});
});
