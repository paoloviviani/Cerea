import { describe, expect, it } from "vitest";
import { cookieBelongsToSite, siteOf } from "../src/main/siteData.ts";

describe("siteOf", () => {
	it("gives the origin, host and the label without www", () => {
		expect(siteOf("https://www.Google.com/flights?x=1")).toEqual({
			origin: "https://www.google.com",
			host: "www.google.com",
			label: "google.com",
		});
	});
	it("keeps the port in the origin only", () => {
		const s = siteOf("http://localhost:8080/a");
		expect(s).toEqual({ origin: "http://localhost:8080", host: "localhost", label: "localhost" });
	});
	it("handles IPv4 and IPv6 literals", () => {
		expect(siteOf("http://127.0.0.1:3000/")?.host).toBe("127.0.0.1");
		expect(siteOf("http://[::1]:3000/")?.host).toBe("::1");
	});
	it("refuses what is not a web page", () => {
		for (const u of [
			"about:blank",
			"file:///etc/passwd",
			"javascript:1",
			"chrome://gpu",
			"nope",
			"",
		])
			expect(siteOf(u)).toBeNull();
	});
});

describe("cookieBelongsToSite", () => {
	const host = "www.google.com";
	it("includes the host's own and its parent domain's cookies", () => {
		expect(cookieBelongsToSite("www.google.com", host)).toBe(true);
		expect(cookieBelongsToSite(".www.google.com", host)).toBe(true);
		expect(cookieBelongsToSite(".google.com", host)).toBe(true);
		expect(cookieBelongsToSite("google.com", host)).toBe(true);
	});
	it("leaves other sites and siblings alone", () => {
		expect(cookieBelongsToSite(".other.com", host)).toBe(false);
		expect(cookieBelongsToSite(".notgoogle.com", host)).toBe(false);
		expect(cookieBelongsToSite("google.com.evil.com", host)).toBe(false);
		expect(cookieBelongsToSite("mail.google.com", host)).toBe(false);
		expect(cookieBelongsToSite(".com", host)).toBe(false);
		expect(cookieBelongsToSite("", host)).toBe(false);
	});
	it("a bare host reaches its own subdomain cookies' parent only, never down", () => {
		expect(cookieBelongsToSite(".google.com", "google.com")).toBe(true);
		expect(cookieBelongsToSite("www.google.com", "google.com")).toBe(false);
	});
	it("a deep host reaches every parent below the public suffix", () => {
		expect(cookieBelongsToSite(".example.co.uk", "a.b.example.co.uk")).toBe(true);
		expect(cookieBelongsToSite(".b.example.co.uk", "a.b.example.co.uk")).toBe(true);
		expect(cookieBelongsToSite(".other.co.uk", "a.b.example.co.uk")).toBe(false);
	});
	it("localhost and IP addresses match exactly", () => {
		expect(cookieBelongsToSite("localhost", "localhost")).toBe(true);
		expect(cookieBelongsToSite("127.0.0.1", "127.0.0.1")).toBe(true);
		expect(cookieBelongsToSite("0.0.1", "127.0.0.1")).toBe(false);
		expect(cookieBelongsToSite(".0.0.1", "127.0.0.1")).toBe(false);
		expect(cookieBelongsToSite("::1", "::1")).toBe(true);
		expect(cookieBelongsToSite("127.0.0.1", "localhost")).toBe(false);
		expect(cookieBelongsToSite("localhost", "127.0.0.1")).toBe(false);
		expect(cookieBelongsToSite("x.localhost", "a.x.localhost")).toBe(true);
	});
});
