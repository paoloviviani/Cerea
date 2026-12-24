import { describe, expect, it } from "vitest";
import { extractMainLinks } from "./links";
import {
	MAX_PICTURES,
	MAX_PICTURES_BYTES,
	extractMainPictures,
	formatPictures,
	type PagePicture,
} from "./pictures";

const BASE = "https://blog.example.test/recipes/biscuits/";
const page = (body: string, head = "", bodyClass = "") =>
	`<html><head>${head}</head><body class="${bodyClass}">${body}</body></html>`;

describe("extractMainPictures", () => {
	it("lists the content's pictures in order, with their description and absolute address", () => {
		expect(
			extractMainPictures(
				page(
					`<main><img src="/up/1.jpg" alt="Work the butter"><p>text</p>
					<figure><img src="2.jpg" alt=""><figcaption>Roll it out</figcaption></figure>
					<img src="http://cdn.example.test/3.webp"></main>`
				),
				BASE
			)
		).toEqual([
			{ text: "Work the butter", url: "https://blog.example.test/up/1.jpg" },
			{ text: "Roll it out", url: `${BASE}2.jpg` },
			{ text: "", url: "https://cdn.example.test/3.webp" },
		]);
	});

	it("keeps the content of a page whose theme names its layout on the body or around the article", () => {
		const html = page(
			`<div class="with-sidebar"><main><img src="/a.jpg" alt="A"><a href="/next">The next one</a></main>
			<div class="sidebar"><img src="/ad.jpg" alt="Ad"><a href="/ad">An advert</a></div></div>`,
			"",
			"single av-sidebar-right"
		);
		expect(extractMainPictures(html, BASE).map((p) => p.text)).toEqual(["A"]);
		expect(extractMainLinks(html, BASE)).toEqual([
			{ text: "The next one", url: "https://blog.example.test/next" },
		]);
	});

	it("skips logos, avatars, icons, thumbnails, SVG and inline data", () => {
		expect(
			extractMainPictures(
				page(
					`<article><img src="/logo.png" class="custom-logo"><img src="/me.jpg" class="avatar avatar-60">
					<img src="/t.jpg" width="60" height="60"><img src="/drawing.svg"><img src="data:image/gif;base64,R0lGOD">
					<img src="https://secure.gravatar.com/avatar/abc?s=200"><img src="/real.jpg" width="800" height="244"></article>`
				),
				BASE
			).map((p) => p.url)
		).toEqual(["https://blog.example.test/real.jpg"]);
	});

	it("finds the address a lazy-loading script or a srcset holds", () => {
		expect(
			extractMainPictures(
				page(
					`<article><img src="data:image/gif;base64,R0lGOD" data-src="/lazy.jpg">
					<img srcset="/s-320.jpg 320w, /s,w_1200.jpg 1200w, /s-720.jpg 720w"></article>`
				),
				BASE
			).map((p) => p.url)
		).toEqual(["https://blog.example.test/lazy.jpg", "https://blog.example.test/s,w_1200.jpg"]);
	});

	it("puts the page's preview picture first, unless the text has it in some size", () => {
		const og = '<meta property="og:image" content="https://blog.example.test/up/cover.jpg">';
		expect(
			extractMainPictures(page('<main><img src="/a.jpg" alt="A"></main>', og), BASE)[0].url
		).toBe("https://blog.example.test/up/cover.jpg");
		expect(
			extractMainPictures(page('<main><img src="/up/cover-720x480.jpg"></main>', og), BASE)
		).toHaveLength(1);
	});

	it("never lets a description pass for another address, or hide characters", () => {
		const [first, second] = extractMainPictures(
			page(
				'<main><img src="/a.jpg" alt="https://good.example"><img src="/b.jpg" alt="a\u202eb\n c"></main>'
			),
			BASE
		);
		expect(first.text).toBe("");
		expect(second.text).toBe("ab c");
	});
});

describe("a page made to be slow", () => {
	it("stops collecting, and does not search a large figure once per picture", () => {
		const images = Array.from({ length: 16_000 }, (_, i) => `<img src="/${i}.jpg">`).join("");
		const started = performance.now();
		const pictures = extractMainPictures(page(`<main><figure>${images}</figure></main>`), BASE);
		// About 20 s when each picture looked through its whole figure for a caption.
		expect(performance.now() - started).toBeLessThan(5_000);
		expect(pictures).toHaveLength(200);
		expect(formatPictures(pictures).text).toContain("(20 of 200 or more):");
	});
});

describe("formatPictures", () => {
	const many = (n: number, pad = 0): PagePicture[] =>
		Array.from({ length: n }, (_, i) => ({
			text: `Step ${i}`,
			url: `https://a.test/${"x".repeat(pad)}${i}.jpg`,
		}));

	it("is empty without pictures, and says when it lists only some", () => {
		expect(formatPictures([]).text).toBe("");
		expect(formatPictures([{ text: "", url: "https://a.test/1.jpg" }]).text).toBe(
			"Main pictures on this page, as text: address:\n- (no description): https://a.test/1.jpg"
		);
		expect(formatPictures(many(30)).text).toContain(`(${MAX_PICTURES} of 30):`);
	});

	it("stays inside its size", () => {
		const text = formatPictures(many(20, 400)).text;
		expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_PICTURES_BYTES);
	});
});
