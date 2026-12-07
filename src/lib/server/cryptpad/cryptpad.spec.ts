import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$lib/server/config", () => ({
	config: new Proxy({}, { get: (_t, key) => process.env[String(key)] }),
}));

const { cryptpadConfig, sessionKey } = await import("./config");
const { looksLikeOfficeZip } = await import("./store");

const SECRET = "a-secret-of-sufficient-length";
const scope = { cid: "c1", name: "report.docx", sha: "a".repeat(64) };

beforeEach(() => {
	delete process.env.CHAT_CRYPTPAD_URL;
	delete process.env.CHAT_CRYPTPAD_KEY_SECRET;
	delete process.env.CHAT_SECRET_KEY;
});

afterEach(() => {
	delete process.env.CHAT_CRYPTPAD_URL;
	delete process.env.CHAT_CRYPTPAD_KEY_SECRET;
	delete process.env.CHAT_SECRET_KEY;
});

describe("cryptpadConfig", () => {
	it("is off without a URL or without a key secret", () => {
		expect(cryptpadConfig()).toBeNull();
		process.env.CHAT_CRYPTPAD_URL = "https://pad.example.org";
		expect(cryptpadConfig()).toBeNull();
		process.env.CHAT_CRYPTPAD_KEY_SECRET = "short";
		expect(cryptpadConfig()).toBeNull();
	});

	it("takes the public URL without a trailing slash, and the key secret or CHAT_SECRET_KEY", () => {
		process.env.CHAT_CRYPTPAD_URL = "https://pad.example.org/";
		process.env.CHAT_SECRET_KEY = SECRET;
		expect(cryptpadConfig()).toEqual({ publicUrl: "https://pad.example.org", secret: SECRET });
		process.env.CHAT_CRYPTPAD_KEY_SECRET = `${SECRET}-2`;
		expect(cryptpadConfig()?.secret).toBe(`${SECRET}-2`);
	});

	it("refuses a URL that is not http(s)", () => {
		process.env.CHAT_CRYPTPAD_URL = "javascript:alert(1)";
		process.env.CHAT_CRYPTPAD_KEY_SECRET = SECRET;
		expect(cryptpadConfig()).toBeNull();
	});
});

describe("sessionKey", () => {
	it("is stable for a version, differs per version, file, conversation and secret", () => {
		const key = sessionKey(scope, SECRET);
		expect(key).toBe(sessionKey(scope, SECRET));
		expect(key).toHaveLength(32);
		expect(sessionKey({ ...scope, sha: "b".repeat(64) }, SECRET)).not.toBe(key);
		expect(sessionKey({ ...scope, name: "other.docx" }, SECRET)).not.toBe(key);
		expect(sessionKey({ ...scope, cid: "c2" }, SECRET)).not.toBe(key);
		expect(sessionKey(scope, `${SECRET}x`)).not.toBe(key);
	});

	it("is url-safe (CryptPad turns it into a hash)", () => {
		expect(sessionKey(scope, SECRET)).toMatch(/^[A-Za-z0-9_-]+$/);
	});
});

describe("looksLikeOfficeZip", () => {
	it("accepts a zip and refuses anything else", () => {
		expect(looksLikeOfficeZip(Buffer.from([0x50, 0x4b, 3, 4, 0]))).toBe(true);
		expect(looksLikeOfficeZip(Buffer.from("<html>"))).toBe(false);
		expect(looksLikeOfficeZip(Buffer.alloc(0))).toBe(false);
	});
});
