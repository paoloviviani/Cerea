import { describe, expect, it } from "vitest";
import { render } from "svelte/server";
import Page from "./+page.svelte";

describe("the consent page", () => {
	const { body } = render(Page, {
		props: {
			data: {
				view: "consent",
				nonce: "n",
				appName: "Some app",
				deviceName: "Some device",
				redirectUri: "http://127.0.0.1:1/",
				account: "ada",
				renew: false,
			},
			form: null,
		} as never,
	});

	it("marks both names as the app's own words", () => {
		expect(body.match(/Given by the app, not verified by Cerea/g)).toHaveLength(2);
	});

	it("isolates both names from the text around them", () => {
		for (const name of ["Some app", "Some device"]) {
			expect(body).toMatch(
				new RegExp(`<bdi class="\\[unicode-bidi:isolate\\]">(<!--[^>]*-->)*${name}`)
			);
		}
	});

	it("centres the word of its main button, which has no icon", () => {
		expect(body).toMatch(/<button class="[^"]* pr-3 pl-2 [^"]* pl-3"[^>]*value="allow"/);
	});
});

describe("a request that cannot go on", () => {
	const show = (data: object, form: object | null = null) =>
		render(Page, { props: { data, form } as never }).body;
	const back = "http://127.0.0.1:1/?error=access_denied&state=s";

	it.each(["renew", "reauth", "access"])("offers the way back to the app (%s)", (problem) => {
		const body = show({ view: "problem", problem, back });
		expect(body).toContain('href="http://127.0.0.1:1/?error=access_denied&amp;state=s"');
		expect(body).toContain("Back to the app");
	});

	it("offers it after the click too", () => {
		expect(show({ view: "consent", nonce: "n" }, { problem: "access", back })).toContain(
			"Back to the app"
		);
	});

	it("offers none where there is no address to go back to", () => {
		expect(show({ view: "problem", problem: "limited" })).not.toContain("Back to the app");
		// The answer to a form counts, not the page loaded under it.
		expect(show({ view: "problem", problem: "renew", back }, { problem: "expired" })).not.toContain(
			"Back to the app"
		);
	});
});
