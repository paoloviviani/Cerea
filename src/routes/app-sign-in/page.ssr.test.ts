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
});
