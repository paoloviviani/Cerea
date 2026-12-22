// Client project: the bundler parses the page with DOMParser, which Chromium has.
import { describe, it, expect } from "vitest";
import {
	bundlePage,
	isSecretPath,
	PageFileTooLarge,
	PAGE_MAX_EMITTED,
	PAGE_MAX_FILES,
	parseSrcset,
	relativeImports,
	resolvePageRef,
	summarizeNotLoaded,
	type PageFileReader,
} from "./pageBundle";

const enc = (s: string) => new TextEncoder().encode(s);
const b64 = (s: string) => btoa(s);

/** A reader over an in-memory tree that records every path it was asked for. */
function tree(files: Record<string, string | Uint8Array>) {
	const asked: string[] = [];
	const read: PageFileReader = async (path, remaining) => {
		asked.push(path);
		const f = files[path];
		if (f === undefined) throw new Error("not found");
		const bytes = typeof f === "string" ? enc(f) : f;
		if (bytes.length > remaining) throw new PageFileTooLarge();
		return bytes;
	};
	return { read, asked };
}

describe("resolvePageRef", () => {
	const r = (ref: string, from = "site/index.html", root = "site") =>
		resolvePageRef(ref, from, root);

	it("resolves a relative path against the file that holds it, inside the page's folder", () => {
		expect(r("a.css")).toMatchObject({ kind: "local", path: "site/a.css" });
		expect(r("./img/a.png?v=2#x")).toMatchObject({
			kind: "local",
			path: "site/img/a.png",
			ref: "./img/a.png",
		});
		expect(r("../img/a.png", "site/css/main.css")).toMatchObject({
			kind: "local",
			path: "site/img/a.png",
		});
		expect(r("css/../a.css")).toMatchObject({ kind: "local", path: "site/a.css" });
		expect(r("my%20file.png")).toMatchObject({ kind: "local", path: "site/my file.png" });
	});

	it("keeps the page's folder as the ceiling", () => {
		for (const ref of [
			"../x.css",
			"a/../../x.css",
			"..",
			"%2e%2e/x.css",
			"a\\b.css",
			"a%5cb.css",
			"a%5Cb.css",
			"%00",
			"%zz",
			".",
		]) {
			expect(r(ref).kind, ref).toBe("outside");
		}
		// from a deeper file, still not above the page's folder
		expect(r("../../x.css", "site/css/main.css").kind).toBe("outside");
	});

	it("takes a page at the workspace root, whose folder is the whole workspace", () => {
		expect(resolvePageRef("a/b.css", "index.html", "")).toMatchObject({ path: "a/b.css" });
		expect(resolvePageRef("../b.css", "index.html", "").kind).toBe("outside");
	});

	it("never reads an absolute, protocol-relative or URL reference, and ignores what is already inline", () => {
		for (const ref of [
			"/etc/passwd",
			"//cdn.x/a.js",
			"https://x/a.js",
			"http://x/a.js",
			"file:///etc/passwd",
			"ftp://x",
			"C:\\x",
		]) {
			expect(r(ref).kind, ref).toBe("external");
		}
		for (const ref of [
			"",
			"#top",
			"data:image/png;base64,AA",
			"blob:x",
			"javascript:void(0)",
			"mailto:a@b",
		]) {
			expect(r(ref).kind, ref).toBe("ignore");
		}
	});
});

describe("bundlePage", () => {
	it("inlines a stylesheet, a script and an image the page names", async () => {
		const { read, asked } = tree({
			"site/s.css": "body{color:red}",
			"site/app.js": "var x=1;",
			"site/p.png": "PNG",
		});
		const out = await bundlePage(
			`<html><head><link rel="stylesheet" href="s.css" media="print"><script src="app.js" type="text/javascript"></script></head><body><img alt="a" src="p.png"></body></html>`,
			"site/index.html",
			read
		);
		expect(out.html).toContain(`<style media="print">body{color:red}</style>`);
		expect(out.html).toContain(`<script type="text/javascript">var x=1;</script>`);
		expect(out.html).toContain(`src="data:image/png;base64,${b64("PNG")}"`);
		expect(out.html).not.toContain("s.css");
		expect(out.loaded).toBe(3);
		expect(out.bytes).toBe(15 + 8 + 3);
		expect(out.notLoaded).toEqual([]);
		expect(asked.sort()).toEqual(["site/app.js", "site/p.png", "site/s.css"]);
	});

	it("rewrites CSS url() and @import relative to the CSS file, to any depth", async () => {
		const { read } = tree({
			"site/css/main.css": `@import "base.css"; @import url('./theme/dark.css') screen; a{background:url(../img/bg.png)} @font-face{src:url("f.woff2") format("woff2")}`,
			"site/css/base.css": `h1{background:url(i.gif)}`,
			"site/css/theme/dark.css": `p{background:url(../d.svg)}`,
			"site/css/i.gif": "GIF",
			"site/css/f.woff2": "FONT",
			"site/img/bg.png": "BG",
			"site/css/d.svg": "<svg/>",
		});
		const out = await bundlePage(
			`<link rel=stylesheet href=css/main.css>`,
			"site/index.html",
			read
		);
		expect(out.notLoaded).toEqual([]);
		expect(out.html).toContain(`h1{background:url("data:image/gif;base64,${b64("GIF")}")}`);
		expect(out.html).toContain(
			`@media screen{p{background:url("data:image/svg+xml;base64,${b64("<svg/>")}")}}`
		);
		expect(out.html).toContain(`url("data:image/png;base64,${b64("BG")}")`);
		expect(out.html).toContain(`url("data:font/woff2;base64,${b64("FONT")}") format("woff2")`);
		expect(out.html).not.toContain("@import");
	});

	it("survives an @import cycle and a runaway chain", async () => {
		const files: Record<string, string> = {
			"a.css": `@import "b.css"; a{}`,
			"b.css": `@import "a.css"; b{}`,
		};
		for (let i = 0; i < 12; i++) files[`c${i}.css`] = `@import "c${i + 1}.css"; .c${i}{}`;
		const out = await bundlePage(
			`<link rel=stylesheet href=a.css><link rel=stylesheet href=c0.css>`,
			"index.html",
			tree(files).read
		);
		expect(out.html).toContain("b{}");
		expect(out.html).toContain(".c0{}");
		expect(out.html).toContain(".c7{}");
		expect(out.html).not.toContain(".c9{}");
	});

	it("inlines <style> and style-attribute urls, <source>, <video poster>, srcset and svg <image>", async () => {
		const { read } = tree({
			"a.png": "A",
			"b.png": "B",
			"c.webp": "C",
			"v.mp4": "V",
			"p.jpg": "P",
			"i.png": "I",
		});
		const out = await bundlePage(
			`<style>.x{background:url(a.png)}</style><div style="background: url('b.png')"></div>` +
				`<picture><source srcset="c.webp 1x, a.png 2x" type="image/webp"><img src="b.png" srcset="a.png, c.webp 2x"></picture>` +
				`<video poster="p.jpg"><source src="v.mp4" type="video/mp4"></video><svg><image href="i.png"/></svg>`,
			"index.html",
			read
		);
		expect(out.notLoaded).toEqual([]);
		expect(out.html).not.toMatch(/\b(?:a|b|c|i)\.(?:png|webp)|p\.jpg|v\.mp4/);
		expect(out.html).toContain(
			`data:image/webp;base64,${b64("C")} 1x, data:image/png;base64,${b64("A")} 2x`
		);
		expect(out.html).toContain(`data:video/mp4;base64,${b64("V")}`);
		// each file is read once however often it is named
		expect(out.loaded).toBe(6);
	});

	it("moves a deferred script to the end of the page, keeps modules and drops integrity", async () => {
		const { read } = tree({ "d.js": "D();", "m.js": "M();" });
		const out = await bundlePage(
			`<head><script defer src="d.js" integrity="sha384-x" crossorigin></script><script type="module" src="m.js"></script></head><body><p>hi</p></body>`,
			"index.html",
			read
		);
		expect(out.html).toContain(`<head><script type="module">M();</script></head>`);
		expect(out.html).toContain(`<body><p>hi</p><script>D();</script></body>`);
		expect(out.html).not.toContain("integrity");
	});

	it("keeps a closing script tag in a file from ending the inline script", async () => {
		const out = await bundlePage(
			`<script src="a.js"></script>`,
			"index.html",
			tree({ "a.js": `var s="</script><b>";` }).read
		);
		expect(out.html).toContain(`<script>var s="<\\/script><b>";</script>`);
	});

	it("leaves the page's own comments and scripts alone", async () => {
		const html = `<!-- <img src="x.png"> --><script>var t='<img src="y.png">';</script>`;
		const { read, asked } = tree({});
		expect((await bundlePage(html, "index.html", read)).html).toBe(html);
		expect(asked).toEqual([]);
	});

	it("never asks the reader for an absolute, external or escaping reference, and lists them", async () => {
		const { read, asked } = tree({ "site/ok.css": "x{}" });
		const out = await bundlePage(
			`<link rel=stylesheet href="ok.css"><link rel=stylesheet href="/abs.css"><img src="//cdn.x/a.png"><img src="https://x.y/b.png"><img src="../secret.png"><script src="../../x.js"></script><img src="data:image/gif;base64,R0">`,
			"site/index.html",
			read
		);
		expect(asked).toEqual(["site/ok.css"]);
		expect(out.notLoaded).toEqual([
			{ ref: "/abs.css", reason: "external" },
			{ ref: "//cdn.x/a.png", reason: "external" },
			{ ref: "https://x.y/b.png", reason: "external" },
			{ ref: "../secret.png", reason: "outside" },
			{ ref: "../../x.js", reason: "outside" },
		]);
		expect(out.html).toContain(`src="../secret.png"`);
		expect(out.html).toContain(`src="data:image/gif;base64,R0"`);
	});

	it("does not call a CDN the preview's CSP allows for scripts and styles 'not loaded'", async () => {
		const out = await bundlePage(
			`<script src="https://cdn.tailwindcss.com"></script><script src="https://unpkg.com/react@18/umd/react.js"></script><script src="https://evil.example/x.js"></script><link rel=stylesheet href="https://cdn.tailwindcss.com/x.css"><img src="https://cdn.jsdelivr.net/a.png">`,
			"index.html",
			tree({}).read
		);
		expect(out.notLoaded.map((n) => n.ref)).toEqual([
			"https://evil.example/x.js",
			"https://cdn.jsdelivr.net/a.png",
		]);
	});

	it("lists what the machine refuses or cannot find, and leaves the tag as it was", async () => {
		const out = await bundlePage(
			`<link rel=stylesheet href=gone.css><img src=".env">`,
			"index.html",
			tree({}).read
		);
		expect(out.notLoaded).toEqual([
			{ ref: "gone.css", reason: "refused" },
			{ ref: ".env", reason: "refused" },
		]);
		expect(out.html).toContain(`href=gone.css`);
	});

	it("stops at 64 files, in reading order, and says which were left out", async () => {
		const files: Record<string, string> = {};
		let html = "";
		for (let i = 0; i < PAGE_MAX_FILES + 3; i++) {
			files[`i${i}.png`] = "x";
			html += `<img src="i${i}.png">`;
		}
		const out = await bundlePage(html, "index.html", tree(files).read);
		expect(out.loaded).toBe(PAGE_MAX_FILES);
		expect(out.notLoaded).toEqual([
			{ ref: "i64.png", reason: "limit" },
			{ ref: "i65.png", reason: "limit" },
			{ ref: "i66.png", reason: "limit" },
		]);
	});

	it("stops at 16 MiB read in total, counting a repeated file once", async () => {
		const big = new Uint8Array((16 << 20) / 2 - 1);
		const { read, asked } = tree({
			"a.bin": big,
			"b.bin": big,
			"c.bin": new Uint8Array(1),
			"d.bin": big,
		});
		const out = await bundlePage(
			`<img src=a.bin><img src=a.bin><img src=b.bin><img src=c.bin><img src=d.bin>`,
			"index.html",
			read,
			{ maxEmitted: 1 << 30 } // this is about what is read, not what is written
		);
		expect(out.loaded).toBe(3);
		expect(out.bytes).toBe(2 * big.length + 1);
		expect(out.notLoaded).toEqual([{ ref: "d.bin", reason: "limit" }]);
		expect(asked.filter((p) => p === "a.bin")).toHaveLength(1);
	});

	it("caps what is written into the page, so a file named often cannot multiply", async () => {
		const img = new Uint8Array(1 << 20);
		const { read, asked } = tree({ "i.png": img });
		const copies = 25;
		const out = await bundlePage(`<img src="i.png">`.repeat(copies), "index.html", read);
		// read once, written at each name until the cap, the rest left as written
		expect(asked).toEqual(["i.png"]);
		expect(out.loaded).toBe(1);
		expect(out.emitted).toBeLessThanOrEqual(PAGE_MAX_EMITTED);
		const inlined = out.html.split("data:image/png;base64,").length - 1;
		expect(inlined).toBeGreaterThan(10);
		expect(inlined).toBeLessThan(copies);
		expect(out.html.split(`src="i.png"`).length - 1).toBe(copies - inlined);
		expect(out.notLoaded).toEqual([{ ref: "i.png", reason: "limit" }]);
	});

	it("caps a diamond of imports and a repeated stylesheet by what they write", async () => {
		const sheet = "x{}".repeat(1000);
		const { read, asked } = tree({
			"a.css": `@import "c.css"; @import "d.css";`,
			"c.css": `@import "e.css"; c{}`,
			"d.css": `@import "e.css"; d{}`,
			"e.css": sheet,
		});
		const out = await bundlePage(`<link rel=stylesheet href=a.css>`, "index.html", read);
		expect(asked.sort()).toEqual(["a.css", "c.css", "d.css", "e.css"]);
		// the shared sheet is in twice, as the browser would apply it twice
		expect(out.html.split(sheet).length - 1).toBe(2);
		expect(out.notLoaded).toEqual([]);
		const tight = await bundlePage(`<link rel=stylesheet href=a.css>`, "index.html", read, {
			maxEmitted: 6000,
		});
		expect(tight.html.split(sheet).length - 1).toBe(1);
		expect(tight.notLoaded).toEqual([{ ref: "e.css", reason: "limit" }]);
	});

	it("stops asking the reader after twice the file bound, refused ones included", async () => {
		let calls = 0;
		const read: PageFileReader = async () => {
			calls++;
			throw new Error("refused");
		};
		let html = "";
		for (let i = 0; i < 300; i++) html += `<img src="m${i}.png">`;
		const out = await bundlePage(html, "index.html", read);
		expect(calls).toBe(2 * PAGE_MAX_FILES);
		expect(out.notLoaded.filter((n) => n.reason === "limit")).toHaveLength(
			300 - 2 * PAGE_MAX_FILES
		);
	});

	it("never asks the reader for a file that holds secrets, and says it was refused", async () => {
		const { read, asked } = tree({ ".env": "K=1", "site/.env.local": "K=2", "ok.png": "x" });
		const out = await bundlePage(
			`<img src=".env"><img src="site/.env.local"><img src="keys/server.pem"><img src="ok.png"><link rel=stylesheet href=".aws/credentials">`,
			"index.html",
			read
		);
		expect(asked).toEqual(["ok.png"]);
		expect(out.notLoaded.map((n) => [n.ref, n.reason])).toEqual([
			[".env", "refused"],
			["site/.env.local", "refused"],
			["keys/server.pem", "refused"],
			[".aws/credentials", "refused"],
		]);
	});

	it("takes a reader that returns more than the room it was given as past the bound", async () => {
		const out = await bundlePage(`<img src=a.bin>`, "index.html", async () => new Uint8Array(100), {
			maxBytes: 50,
		});
		expect(out.notLoaded).toEqual([{ ref: "a.bin", reason: "limit" }]);
	});

	it("reads no script of a deck, and says so", async () => {
		const { read, asked } = tree({ "s.css": "h2{}", "a.png": "A", "d.js": "x" });
		const out = await bundlePage(
			`<section><img src="a.png"></section><link rel=stylesheet href=s.css><script src="d.js"></script>`,
			"index.html",
			read,
			{ deck: true }
		);
		expect(asked.sort()).toEqual(["a.png", "s.css"]);
		expect(out.notLoaded).toEqual([{ ref: "d.js", reason: "script" }]);
		expect(out.html).toContain(`<script src="d.js"></script>`);
	});

	it("escapes only a closing script tag in an inlined script, and keeps <!-- as it is", async () => {
		const out = await bundlePage(
			`<script src="a.js"></script>`,
			"index.html",
			tree({ "a.js": `var a="<!-- x"; var b="</SCRIPT>";` }).read
		);
		expect(out.html).toContain(`<script>var a="<!-- x"; var b="<\\/script>";</script>`);
	});

	it("keeps `<!--` before `<script` in a script from swallowing the rest of the page", async () => {
		const out = await bundlePage(
			`<script src="a.js"></script><p id="after">x</p>`,
			"index.html",
			tree({ "a.js": `var a="<!--"; var b="<script>";` }).read
		);
		expect(out.html).toContain(`\\x3C!--`);
		const doc = new DOMParser().parseFromString(out.html, "text/html");
		expect(doc.getElementById("after")).not.toBeNull();
		expect(doc.querySelectorAll("script")).toHaveLength(1);
	});

	it("moves every classic deferred script, CDN ones included, in document order", async () => {
		const out = await bundlePage(
			`<head><script defer src="https://cdn.jsdelivr.net/npm/chart.js"></script><script defer src="app.js"></script></head><body><p>hi</p></body>`,
			"index.html",
			tree({ "app.js": "APP();" }).read
		);
		const doc = new DOMParser().parseFromString(out.html, "text/html");
		expect(doc.head.querySelectorAll("script")).toHaveLength(0);
		const scripts = [...doc.body.querySelectorAll("script")];
		expect(scripts.map((x) => x.getAttribute("src") ?? x.textContent)).toEqual([
			"https://cdn.jsdelivr.net/npm/chart.js",
			"APP();",
		]);
		expect(scripts.some((x) => x.hasAttribute("defer"))).toBe(false);
	});

	it("drops noscript blocks, and a head one does not leak into the body", async () => {
		const out = await bundlePage(
			`<head><noscript><div id="leak">x</div><img src="n.png"></noscript></head><body><noscript><img src="m.png"></noscript><img src="i.png"></body>`,
			"index.html",
			tree({ "i.png": "I", "n.png": "N", "m.png": "M" }).read
		);
		const doc = new DOMParser().parseFromString(out.html, "text/html");
		expect(doc.getElementById("leak")).toBeNull();
		expect(doc.querySelectorAll("noscript")).toHaveLength(0);
		expect(out.html).toContain(`data:image/png;base64,${b64("I")}`);
		expect(out.html).not.toContain(b64("N"));
		expect(out.html).not.toContain(b64("M"));
	});

	it("hoists an @import left as written above the inlined sheets", async () => {
		const { read } = tree({ "a.css": "a{color:red}" });
		const out = await bundlePage(
			`<style>@import "a.css"; @import url("https://cdn.tailwindcss.com/x.css"); b{}</style>`,
			"index.html",
			read
		);
		const css =
			new DOMParser().parseFromString(out.html, "text/html").querySelector("style")?.textContent ??
			"";
		expect(css.indexOf("@import")).toBe(0);
		expect(css.indexOf("@import")).toBeLessThan(css.indexOf("a{color:red}"));
		expect(css).toContain("https://cdn.tailwindcss.com/x.css");
	});

	it("keeps a closing style tag in a stylesheet from ending the inline style", async () => {
		const out = await bundlePage(
			`<link rel=stylesheet href=a.css>`,
			"index.html",
			tree({ "a.css": `a::after{content:"</style><b>"}` }).read
		);
		expect(out.html).toContain(`<style>a::after{content:"<\\/style><b>"}</style>`);
		expect(
			new DOMParser().parseFromString(out.html, "text/html").querySelectorAll("b")
		).toHaveLength(0);
	});

	it("finds references in CSS that sit after a comment or a string, and skips those inside them", async () => {
		const { read, asked } = tree({ "real.png": "R", "gone.png": "G" });
		const css = `/* url(gone.png) */ a{content:"/* not a comment url(gone.png)"; background:url(real.png)} b{content:'/*'}`;
		const out = await bundlePage(`<style>${css}</style>`, "index.html", read);
		expect(asked).toEqual(["real.png"]);
		expect(out.html).toContain(`/* url(gone.png) */`);
		expect(out.html).toContain(`content:"/* not a comment url(gone.png)"`);
		expect(out.html).toContain(`url("data:image/png;base64,${b64("R")}")`);
	});

	it("keeps an @import's layer, supports and media conditions as wrappers", async () => {
		const { read } = tree({
			"l.css": "l{}",
			"s.css": "s{}",
			"m.css": "m{}",
			"all.css": "z{}",
		});
		const out = await bundlePage(
			`<style>@import "l.css" layer(base); @import url(s.css) supports(display:grid); @import "m.css" screen and (min-width:600px); @import "all.css" layer supports((a:b)) print;</style>`,
			"index.html",
			read
		);
		expect(out.html).toContain("@layer base{l{}}");
		expect(out.html).toContain("@supports (display:grid){s{}}");
		expect(out.html).toContain("@media screen and (min-width:600px){m{}}");
		expect(out.html).toContain("@layer{@supports (a:b){@media print{z{}}}}");
	});

	it("does not inline an alternate or disabled stylesheet", async () => {
		const { read, asked } = tree({ "a.css": "a{}", "b.css": "b{}", "c.css": "c{}" });
		const out = await bundlePage(
			`<link rel="alternate stylesheet" href="a.css" title="x"><link rel=stylesheet href="b.css" disabled><link rel=stylesheet href="c.css">`,
			"index.html",
			read
		);
		expect(asked).toEqual(["c.css"]);
		expect(out.html).toContain(`href="a.css"`);
		expect(out.html).toContain(`href="b.css"`);
	});

	it("reads a reference only where the page really has one, not inside another attribute's value", async () => {
		const { read, asked } = tree({ "real.png": "R" });
		const html =
			`<a title='<img src="fake.png">' data-x="src=&quot;fake2.png&quot;">x</a>` +
			`<svg viewBox="0 0 1 1"><text>t</text><image href="real.png"/></svg>`;
		const out = await bundlePage(html, "index.html", read);
		expect(asked).toEqual(["real.png"]);
		expect(out.html).toContain(`title="&lt;img src=&quot;fake.png&quot;&gt;"`);
		expect(out.html).toContain(`data:image/png;base64,${b64("R")}`);
	});

	it("lists the relative module imports of a script as not loaded", async () => {
		const out = await bundlePage(
			`<script type="module">import { a } from "./lib/a.js"; import "./b.js"; const c = await import('../c.js'); import d from "https://cdn/x.js";</script><script src="m.js"></script>`,
			"site/index.html",
			tree({ "site/m.js": `export * from './sub/m2.js';` }).read
		);
		expect(out.notLoaded).toEqual([
			{ ref: "site/lib/a.js", reason: "script" },
			{ ref: "site/b.js", reason: "script" },
			{ ref: "../c.js", reason: "script" },
			{ ref: "site/sub/m2.js", reason: "script" },
		]);
	});

	it("returns a page with no references unchanged", async () => {
		const html = `<!doctype html><title>t</title><h1 class="a">Hello</h1><a href="other.html">x</a>`;
		const out = await bundlePage(html, "index.html", tree({}).read);
		expect(out.html).toBe(html);
		expect(out.loaded).toBe(0);
	});
});

describe("parseSrcset", () => {
	it("keeps a data: URL's comma inside the URL", () => {
		expect(parseSrcset("a.png 1x, data:image/png;base64,AA== 2x,b.png")).toEqual([
			{ url: "a.png", descriptor: "1x" },
			{ url: "data:image/png;base64,AA==", descriptor: "2x" },
			{ url: "b.png", descriptor: "" },
		]);
	});
});

describe("summarizeNotLoaded", () => {
	it("names the first few once each, and counts the rest", () => {
		expect(summarizeNotLoaded(["a", "b", "a", "c", "d", "e", "f"])).toEqual({
			files: "a, b, c, d",
			more: 2,
		});
		expect(summarizeNotLoaded([])).toEqual({ files: "", more: 0 });
		expect(summarizeNotLoaded(["x".repeat(100)]).files).toHaveLength(60);
	});
});

describe("isSecretPath", () => {
	it("names the env family and the credential files", () => {
		for (const p of [
			".env",
			"a/.env.production",
			".envrc",
			"k/server.pem",
			"x.KEY",
			"id_rsa",
			"id_ed25519.pub",
			"secrets.yml",
			"secrets.yaml",
			"a/.netrc",
			".aws/credentials",
			"x/.docker/config.json",
			"terraform.tfstate",
			".ssh/config",
		]) {
			expect(isSecretPath(p), p).toBe(true);
		}
		for (const p of [
			".env.example",
			"env.js",
			"a/.env.sample",
			"app.js",
			"credentials.txt",
			"config.json",
		]) {
			expect(isSecretPath(p), p).toBe(false);
		}
	});
});

describe("relativeImports", () => {
	it("takes relative specifiers only", () => {
		expect(
			relativeImports(
				`import a from "./a.js"; import "../b.js"; export { c } from './c.js'; import('./d.js'); import e from "pkg"; import f from "/abs.js";`
			)
		).toEqual(["./a.js", "../b.js", "./c.js", "./d.js"]);
	});
});
