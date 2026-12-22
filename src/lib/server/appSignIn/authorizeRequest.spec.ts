import { describe, expect, it } from "vitest";
import {
	authRecentEnough,
	parseAuthorizeRequest,
	validName,
	validRedirectUri,
} from "./authorizeRequest.ts";

const CHALLENGE = "a".repeat(43);

function query(change: Record<string, string | null> = {}) {
	const q = new URLSearchParams({
		response_type: "code",
		client_id: "My app",
		device_name: "Laptop",
		redirect_uri: "http://127.0.0.1:5000/cb",
		state: "xyz",
		code_challenge: CHALLENGE,
		code_challenge_method: "S256",
	});
	for (const [name, value] of Object.entries(change)) {
		if (value === null) q.delete(name);
		else q.set(name, value);
	}
	return q;
}

describe("redirect addresses", () => {
	it.each([
		"http://127.0.0.1:1/",
		"http://127.0.0.1:65535/cb?x=1",
		"http://127.0.0.1:8080",
		"http://[::1]:5000/callback",
		"com.example.app:/oauth",
		"com.example.app://callback",
		"org.cerea.my-app:callback",
	])("accepts %s", (uri) => expect(validRedirectUri(uri)).toBe(true));

	it.each([
		"",
		"http://localhost:5000/cb",
		"http://127.0.0.1/cb",
		"http://127.0.0.1:0/cb",
		"http://127.0.0.1:70000/cb",
		"http://127.1:5000/cb",
		"http://0x7f.0.0.1:5000/cb",
		"http://[::ffff:127.0.0.1]:5000/",
		"https://127.0.0.1:5000/cb",
		"http://example.com:80/",
		"https://example.com/cb",
		"http://127.0.0.1:80@example.com/",
		"http://user@127.0.0.1:80/",
		"http://127.0.0.1.example.com:80/",
		"http://127.0.0.1:80\\@example.com/",
		"http://127.0.0.1:80/cb#frag",
		"com.example.app:/cb#frag",
		"com.example.app://user@host/",
		"javascript:alert(1)",
		"data:text/html,hi",
		"file:///etc/passwd",
		"blob:https://example.com/x",
		"web+app:cb",
		"web+com.example:cb",
		"myapp:cb",
		"mailto:a@example.com",
		"//127.0.0.1:80/",
		"/relative",
		"com.example.app:/a b",
		"com.example.app:/é",
		`com.example.app:/${"a".repeat(3000)}`,
	])("refuses %j", (uri) => expect(validRedirectUri(uri)).toBe(false));
});

describe("names", () => {
	it("allows ordinary names in any script", () => {
		for (const name of ["Cerea for Mac", "Café", "アプリ", "a".repeat(64)]) {
			expect(validName(name), name).toBe(true);
		}
	});

	it.each([
		["empty", ""],
		["too long", "a".repeat(65)],
		["padded", " app"],
		["newline", "a\nb"],
		["nul", "a\u0000b"],
		["right-to-left override", "a\u202Eb"],
		["isolate", "a\u2067b"],
		["right-to-left mark", "a\u200Fb"],
		["zero width", "a\u200Bb"],
		["invisible filler", "\u3164"],
		["line separator", "a\u2028b"],
		["private use", "a\uE000"],
	])("refuses %s", (_, name) => expect(validName(name)).toBe(false));
});

describe("the whole request", () => {
	it("reads a good one", () => {
		const parsed = parseAuthorizeRequest(
			query({ max_age: "600", sign_in_id: "0123456789abcdef01234567" })
		);
		expect(parsed).toMatchObject({
			ok: true,
			value: { appName: "My app", maxAge: 600, renewId: "0123456789abcdef01234567" },
		});
	});

	it.each([
		[{ redirect_uri: "https://example.com/" }, "redirect_uri"],
		[{ redirect_uri: null }, "redirect_uri"],
		[{ code_challenge: null }, "pkce"],
		[{ code_challenge_method: null }, "pkce"],
		[{ code_challenge_method: "plain" }, "pkce"],
		[{ code_challenge: "short" }, "pkce"],
		[{ client_id: null }, "name"],
		[{ device_name: "a\u202Eb" }, "name"],
		[{ response_type: "token" }, "parameters"],
		[{ state: null }, "parameters"],
		[{ state: "x".repeat(513) }, "parameters"],
		[{ max_age: "-1" }, "parameters"],
		[{ sign_in_id: "zz" }, "parameters"],
	] as const)("refuses %j as %s", (change, problem) => {
		expect(parseAuthorizeRequest(query(change))).toEqual({ ok: false, problem });
	});

	it("refuses a repeated parameter", () => {
		const q = query();
		q.append("redirect_uri", "https://example.com/");
		expect(parseAuthorizeRequest(q).ok).toBe(false);
	});
});

describe("names", () => {
	it.each([
		["Hindi", "मेरा फ़ोन हूँ"],
		["Thai", "โทรศัพท์ของฉันที่บ้าน"],
		["Vietnamese", "Điện thoại của Nguyễn"],
		["Vietnamese, decomposed", "Điện thoại của Nguyễn".normalize("NFD")],
		["Hindi with three marks in a row", "ज़ूं"],
		["Arabic with vowel marks", "هَاتِفُ مُحَمَّدٍ"],
		["digits only", "42"],
		["a typographic apostrophe", "Ada’s laptop"],
	])("takes a %s name", (_, name) => {
		expect(validName(name)).toBe(true);
	});

	it.each([
		["punctuation only", "..."],
		["a symbol only", "★"],
		["stacked combining marks", "a\u0301\u0301\u0301\u0301"],
		["stacked enclosing marks", "a\u20DD\u0301\u0301\u0301"],
		["an empty braille pattern", "a\u2800b"],
		["a Hangul filler", "a\u3164b"],
		["a no-break space", "a\u00A0b"],
		["an ideographic space", "a\u3000b"],
		["a null notehead", "a\u{1D159}"],
		["a blank hieroglyph", "a\u{13441}"],
		["an object placeholder", "a\uFFFC"],
		["a variation selector", "a\uFE0F"],
		["a right-to-left mark", "a\u200Fb"],
	])("refuses %s", (_, name) => {
		expect(validName(name)).toBe(false);
	});
});

describe("max_age", () => {
	const now = new Date("2026-01-01T00:00:00Z");
	const ago = (seconds: number) => new Date(now.getTime() - seconds * 1000);
	it("is measured from auth_time, with a floor for the round trip", () => {
		expect(authRecentEnough(ago(30), 0, now)).toBe(true);
		expect(authRecentEnough(ago(61), 0, now)).toBe(false);
		expect(authRecentEnough(ago(599), 600, now)).toBe(true);
		expect(authRecentEnough(ago(601), 600, now)).toBe(false);
		expect(authRecentEnough(undefined, 600, now)).toBe(false);
	});
});
