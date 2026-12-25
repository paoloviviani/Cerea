import { describe, expect, it } from "vitest";
import { chipUrl, linkKey } from "./linkKey";

const same = (...spellings: string[]) => {
	const keys = new Set(spellings.map(linkKey));
	expect(keys.size, spellings.join(" ")).toBe(1);
	expect([...keys][0]).not.toBeNull();
};

describe("linkKey", () => {
	it("gives spellings of one page one form", () => {
		same(
			"https://site.org/a/b",
			"http://site.org/a/b",
			"https://WWW.Site.org:443/a/b/",
			"http://site.org:80/a/b#part",
			"https://site.org/a/b?utm_source=x&fbclid=1&gclid=2"
		);
		same("https://site.org", "https://site.org/", "http://www.site.org/#top");
		same("https://site.org/a%7Eb%28c%29/é", "https://site.org/a~b(c)/%c3%a9");
	});

	it("keeps what names another page", () => {
		for (const [a, b] of [
			["https://site.org/a", "https://site.org/A"],
			["https://site.org/a?id=1", "https://site.org/a?id=2"],
			["https://site.org/a", "https://site.org:8443/a"],
			["https://site.org/a", "https://other.site.org/a"],
		]) {
			expect(linkKey(a)).not.toBe(linkKey(b));
		}
		expect(linkKey("https://site.org/a?id=1&utm_medium=x")).toBe("https://site.org/a?id=1");
	});

	it("reads the spellings of a query as one", () => {
		same("https://site.org/a?q=x+y", "https://site.org/a?q=x%20y");
		same("https://site.org/a?p=%2Fb&k%5B0%5D=1%3B%24", "https://site.org/a?p=/b&k[0]=1;$");
		for (const [a, b] of [
			["%26", "&"],
			["%3D", "="],
			["%2B", "+"],
			["%23", "#"],
		]) {
			expect(linkKey(`https://site.org/a?q=1${a}2`)).not.toBe(
				linkKey(`https://site.org/a?q=1${b}2`)
			);
		}
	});

	it("reads a chip's address up to its line numbers", () => {
		for (const inner of [
			"4†https://site.org/a†L1-L3",
			"https://site.org/a.",
			"https://site.org/a |x",
		]) {
			expect(chipUrl(inner)).toBe("https://site.org/a");
		}
		expect(chipUrl("4†source")).toBeUndefined();
	});

	it("survives a malformed escape", () => {
		expect(linkKey("https://site.org/100%/%zz")).toBe("https://site.org/100%/%zz");
		expect(linkKey("https://doi.org/10.1/%E0%A4%A")).not.toBeNull();
	});

	it("knows a DOI and an arXiv paper by any of their addresses", () => {
		same(
			"https://doi.org/10.1000/ABC(1)",
			"http://dx.doi.org/10.1000/abc%281%29",
			"https://doi.org/10.1000%2Fabc(1)"
		);
		same(
			"https://arxiv.org/abs/2101.00001",
			"https://arxiv.org/pdf/2101.00001v2.pdf",
			"http://www.arxiv.org/html/2101.00001v3",
			"https://doi.org/10.48550/arXiv.2101.00001"
		);
	});

	it("knows a YouTube video by any of its addresses", () => {
		same(
			"https://youtube.com/watch?v=dQw4w9WgXcQ",
			"https://youtu.be/dQw4w9WgXcQ?si=abc&t=10",
			"https://www.youtube.com/watch?list=PL1&v=dQw4w9WgXcQ&t=3s",
			"https://m.youtube.com/watch?v=dQw4w9WgXcQ",
			"https://youtube.com/embed/dQw4w9WgXcQ",
			"https://youtube.com/shorts/dQw4w9WgXcQ/"
		);
		expect(linkKey("https://youtu.be/dQw4w9WgXcQ")).toBe("https://youtube.com/watch?v=dQw4w9WgXcQ");
		expect(linkKey("https://youtu.be/dQw4w9WgXcq")).not.toBe(
			linkKey("https://youtu.be/dQw4w9WgXcQ")
		);
		expect(linkKey("https://youtube.com/embed/videoseries?list=a")).toBe(
			"https://youtube.com/embed/videoseries?list=a"
		);
		expect(linkKey("https://youtube.com/@channel")).toBe("https://youtube.com/@channel");
	});

	it.each([
		"mailto:a@site.org",
		"ftp://site.org/a",
		"/relative/path",
		"#here",
		"//site.org/a",
		"http://localhost:5173/a",
		"http://intranet/a",
		"http://127.0.0.1/a",
		"http://10.1.2.3/a",
		"http://172.20.0.1/a",
		"http://192.168.1.1/a",
		"http://[::1]/a",
		"https://example.com/a",
		"https://docs.example.org/a",
		"https://my.example/a",
		"https://a.test/a",
		"https://a.invalid/a",
		"https://printer.local/a",
		"https://a.localhost/a",
		"https://db.internal/a",
		"https://",
	])("does not judge %s", (href) => {
		expect(linkKey(href)).toBeNull();
	});
});
