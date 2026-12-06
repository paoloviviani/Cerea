import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$lib/server/config", () => ({
	config: new Proxy({} as Record<string, string>, { get: (_t, key: string) => process.env[key] }),
}));
vi.mock("$app/paths", () => ({ base: "/chat" }));

import { euroOfficeConfig, toServerUrl, isEuroOfficeEnabled } from "./config";
import { bearerOf, signJwt, verifyJwt } from "./jwt";
import { documentKey, mintLink, readLink } from "./tokens";
import { isOwnSave, officeExtension, officeMime } from "./store";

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
});
afterEach(() => {
	for (const k of KEYS) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
});

describe("euroOfficeConfig", () => {
	it("is off without a URL or with a short secret", () => {
		expect(isEuroOfficeEnabled()).toBe(true);
		process.env.CHAT_EURO_OFFICE_JWT_SECRET = "short";
		expect(euroOfficeConfig()).toBeNull();
		process.env.CHAT_EURO_OFFICE_JWT_SECRET = SECRET;
		delete process.env.CHAT_EURO_OFFICE_URL;
		expect(euroOfficeConfig()).toBeNull();
	});

	it("takes the callback base from the public origin and the app's base path", () => {
		expect(euroOfficeConfig()).toMatchObject({
			publicUrl: "https://chat.example.org/office",
			internalUrl: "https://chat.example.org/office",
			callbackBase: "https://chat.example.org/chat",
		});
		process.env.CHAT_EURO_OFFICE_CALLBACK_URL = "http://chat:3000/chat/";
		process.env.CHAT_EURO_OFFICE_INTERNAL_URL = "http://euro-office";
		expect(euroOfficeConfig()).toMatchObject({
			internalUrl: "http://euro-office",
			callbackBase: "http://chat:3000/chat",
		});
	});

	it("refuses a non-http URL", () => {
		process.env.CHAT_EURO_OFFICE_URL = "file:///etc/passwd";
		expect(euroOfficeConfig()).toBeNull();
	});
});

describe("toServerUrl", () => {
	const cfg = () => {
		const c = euroOfficeConfig();
		if (!c) throw new Error("not configured");
		return c;
	};

	it("follows only the configured server, at its internal address", () => {
		process.env.CHAT_EURO_OFFICE_INTERNAL_URL = "http://euro-office";
		expect(toServerUrl("https://chat.example.org/office/cache/files/a/out.docx?md5=1", cfg())).toBe(
			"http://euro-office/cache/files/a/out.docx?md5=1"
		);
	});

	it("refuses other hosts, other paths on the same host, and other schemes", () => {
		expect(toServerUrl("http://169.254.169.254/latest/meta-data", cfg())).toBeNull();
		expect(toServerUrl("https://chat.example.org/chat/api/v2/user", cfg())).toBeNull();
		expect(toServerUrl("https://chat.example.org/office-evil/x", cfg())).toBeNull();
		expect(toServerUrl("file:///etc/passwd", cfg())).toBeNull();
		expect(toServerUrl("not a url", cfg())).toBeNull();
	});
});

describe("links and keys", () => {
	const scope = { cid: "c1", name: "report.docx", sha: "a".repeat(64), mid: "m1", uid: "u1" };

	it("round-trips a link and refuses one minted for another purpose", async () => {
		const file = await mintLink("eo-file", scope);
		expect(await readLink("eo-file", file)).toEqual(scope);
		expect(await readLink("eo-callback", file)).toBeNull();
		expect(await readLink("eo-file", file + "x")).toBeNull();
	});

	it("is not forgeable with the shared secret alone when CHAT_SECRET_KEY is set", async () => {
		process.env.CHAT_SECRET_KEY = "k".repeat(40);
		const real = await mintLink("eo-file", scope);
		const forged = await signJwt({ ...scope, purpose: "eo-file" }, SECRET, {
			expiresInSeconds: 60,
		});
		expect(await readLink("eo-file", real)).toEqual(scope);
		expect(await readLink("eo-file", forged)).toBeNull();
	});

	it("gives a new document key per version and the same key per version", () => {
		const a = documentKey(scope);
		expect(a).toMatch(/^[A-Za-z0-9_-]{40}$/);
		expect(documentKey({ ...scope })).toBe(a);
		expect(documentKey({ ...scope, sha: "b".repeat(64) })).not.toBe(a);
		expect(documentKey({ ...scope, cid: "c2" })).not.toBe(a);
	});
});

describe("jwt", () => {
	it("verifies HS256 with the right secret only", async () => {
		const token = await signJwt({ hello: "world" }, SECRET);
		expect((await verifyJwt(token, SECRET))?.hello).toBe("world");
		expect(await verifyJwt(token, "x".repeat(48))).toBeNull();
		expect(await verifyJwt(undefined, SECRET)).toBeNull();
	});

	it("rejects an expired token and an unsigned one", async () => {
		const expired = await signJwt({ a: 1 }, SECRET, { expiresInSeconds: -10 });
		expect(await verifyJwt(expired, SECRET)).toBeNull();
		const none = `${btoa('{"alg":"none"}')}.${btoa('{"a":1}')}.`;
		expect(await verifyJwt(none, SECRET)).toBeNull();
	});

	it("reads a bearer header", () => {
		expect(bearerOf("Bearer abc.def")).toBe("abc.def");
		expect(bearerOf("Basic abc")).toBeNull();
		expect(bearerOf(null)).toBeNull();
	});
});

describe("store helpers", () => {
	it("knows the three Office types", () => {
		expect(officeExtension("A.DOCX")).toBe("docx");
		expect(officeExtension("a.pdf")).toBeNull();
		expect(officeMime("a.xlsx")).toContain("spreadsheetml");
	});

	it("tells the session's own save from a later write", () => {
		const opened = "a".repeat(64);
		expect(isOwnSave(null, opened)).toBe(true);
		expect(isOwnSave({ sha256: opened, size: 1 }, opened)).toBe(true);
		expect(
			isOwnSave(
				{ sha256: "b".repeat(64), size: 1, tool: "euro_office", derivedFromSha256: opened },
				opened
			)
		).toBe(true);
		expect(
			isOwnSave(
				{ sha256: "b".repeat(64), size: 1, tool: "doc_edit", derivedFromSha256: opened },
				opened
			)
		).toBe(false);
		expect(
			isOwnSave(
				{ sha256: "c".repeat(64), size: 1, tool: "euro_office", derivedFromSha256: "b".repeat(64) },
				opened
			)
		).toBe(false);
	});
});
