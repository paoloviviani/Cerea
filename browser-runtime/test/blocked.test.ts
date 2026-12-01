import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { after, before, describe, it } from "node:test";
import { blockedSchema } from "../src/contract.ts";
import { classifyBlocked, type PageFacts } from "../src/blocked.ts";
import { rig, type Rig } from "./helpers.ts";

const facts = (over: Partial<PageFacts> = {}): PageFacts => ({
	url: "https://example.test/",
	title: "Example",
	frameSrcs: [],
	captchaMarker: false,
	cloudflareMarker: false,
	...over,
});

describe("blocked: the decision, from the facts of a page", () => {
	it("Google's /sorry/ page is 'unusual-traffic', on Google's hosts only", () => {
		const sorry =
			"https://www.google.com/sorry/index?continue=https://www.google.com/travel/flights";
		assert.equal(classifyBlocked(facts({ url: sorry }))?.kind, "unusual-traffic");
		assert.equal(
			classifyBlocked(facts({ url: "https://www.google.co.uk/sorry/index" }))?.kind,
			"unusual-traffic"
		);
		assert.equal(classifyBlocked(facts({ url: "https://example.test/sorry/index" })), undefined);
		assert.equal(
			classifyBlocked(facts({ url: "https://www.google.com/search?q=sorry" })),
			undefined
		);
	});

	it("a reCAPTCHA or hCaptcha frame, or their markers, is 'captcha'", () => {
		for (const src of [
			"https://www.google.com/recaptcha/api2/anchor?k=1",
			"https://www.recaptcha.net/recaptcha/enterprise/anchor",
			"https://newassets.hcaptcha.com/captcha/v1/static/hcaptcha.html",
		]) {
			assert.equal(classifyBlocked(facts({ frameSrcs: [src] }))?.kind, "captcha", src);
		}
		assert.equal(classifyBlocked(facts({ captchaMarker: true }))?.kind, "captcha");
		assert.equal(classifyBlocked(facts({ frameSrcs: ["https://ads.example/frame"] })), undefined);
	});

	it("Cloudflare's 'Just a moment...' is an 'interstitial', even though it is served as a 403", () => {
		assert.equal(classifyBlocked(facts({ title: "Just a moment..." }))?.kind, "interstitial");
		assert.equal(
			classifyBlocked(facts({ cloudflareMarker: true, status: 403 }))?.kind,
			"interstitial"
		);
	});

	it("an HTTP 403 or 429 on the page itself, and no other status", () => {
		assert.equal(classifyBlocked(facts({ status: 403 }))?.kind, "http-403");
		assert.equal(classifyBlocked(facts({ status: 429 }))?.kind, "http-429");
		for (const status of [200, 301, 401, 404, 500, 503]) {
			assert.equal(classifyBlocked(facts({ status })), undefined, String(status));
		}
		assert.equal(classifyBlocked(facts()), undefined);
	});

	it("every kind carries a short, truthful hint that points at signing in or taking over", () => {
		const all = [
			facts({ url: "https://www.google.com/sorry/index" }),
			facts({ captchaMarker: true }),
			facts({ title: "Just a moment..." }),
			facts({ status: 403 }),
			facts({ status: 429 }),
		].map((f) => classifyBlocked(f)!);
		assert.deepEqual(
			all.map((b) => b.kind),
			["unusual-traffic", "captcha", "interstitial", "http-403", "http-429"]
		);
		for (const b of all) {
			blockedSchema.parse(b);
			assert.ok(b.hint.length < 300, b.kind);
			assert.match(b.hint, /sign|human check|security check|many requests/i, b.kind);
			assert.doesNotMatch(b.hint, /bypass|evade|solve it for/i, b.kind);
		}
	});
});

describe("blocked: on real pages, in the snapshot and the diff", () => {
	let r: Rig;
	before(async () => {
		r = await rig();
		// The third-party frames and Google's block page are answered here and go nowhere.
		await r.session.withPage(async (page) => {
			await page.route(/^https:\/\/(www\.google\.com|newassets\.hcaptcha\.com)\//, (route) => {
				const sorry = route.request().url().includes("/sorry/");
				route.fulfill({
					status: sorry ? 429 : 200,
					contentType: "text/html",
					body: sorry
						? "<title>https://www.google.com/travel/flights</title><p>Our systems have detected unusual traffic from your computer network.</p>"
						: "<p>stub</p>",
				});
			});
		});
	});
	after(() => r.close());

	for (const [path, kind] of [
		["/blocked?kind=recaptcha", "captcha"],
		["/blocked?kind=hcaptcha", "captcha"],
		["/blocked?kind=cloudflare&status=403", "interstitial"],
		["/blocked?kind=denied&status=403", "http-403"],
		["/blocked?kind=busy&status=429", "http-429"],
		[
			"https://www.google.com/sorry/index?continue=https://www.google.com/travel/flights",
			"unusual-traffic",
		],
	] as const) {
		it(`reports ${kind} for ${path.replace(/\?.*/, "")}${path.includes("kind=") ? ` (${path.split("kind=")[1]})` : ""}`, async () => {
			const snap = await r.goto(path);
			assert.equal(snap.blocked?.kind, kind, snap.text);
			assert.match(snap.text, new RegExp(`^blocked: ${kind} \\(`, "m"));
			const diff = await r.diff();
			assert.equal(diff.blocked?.kind, kind);
			// A diff of the same page carries it too, and says it in the text the model reads.
			const again = await r.diff();
			assert.equal(again.blocked?.kind, kind);
			assert.match(again.text, new RegExp(`^blocked: ${kind} \\(`, "m"));
		});
	}

	it("reports nothing on ordinary pages, whatever their status", async () => {
		for (const path of ["/blocked?kind=none", "/form", "/blocked?kind=none&status=404"]) {
			const snap = await r.goto(path);
			assert.equal(snap.blocked, undefined, path);
			assert.ok(!/^blocked:/m.test(snap.text), path);
		}
	});

	it("never clicks, solves or changes anything: the page is as it was", async () => {
		await r.goto("/blocked?kind=recaptcha");
		const title = await r.session.withPage((p) => p.title());
		await r.snapshot();
		await r.diff();
		assert.equal(await r.session.withPage((p) => p.title()), title);
	});
});

describe("blocked: no fingerprint evasion anywhere in the runtime", () => {
	it("the runtime's code never changes how the browser presents itself", async () => {
		const dir = new URL("../src/", import.meta.url);
		const evasion =
			/addInitScript|setUserAgent|userAgent\s*:|extraHTTPHeaders|setExtraHTTPHeaders|navigator\.webdriver|window\.chrome|sec-ch-ua|--user-agent|AutomationControlled/;
		for (const name of await readdir(dir)) {
			if (!name.endsWith(".ts")) continue;
			const code = (await readFile(new URL(name, dir), "utf8"))
				.replace(/\/\*[\s\S]*?\*\//g, "")
				.replace(/^\s*\/\/.*$/gm, "");
			assert.doesNotMatch(code, evasion, `${name} must not touch the browser's fingerprint`);
		}
	});
});
