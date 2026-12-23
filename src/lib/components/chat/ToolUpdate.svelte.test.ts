import ToolUpdate from "./ToolUpdate.svelte";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import { describe, expect, it } from "vitest";
import { page as browserPage } from "vitest/browser";
import { MessageToolUpdateType, MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import type { MessageToolUpdate } from "#lib/types/MessageUpdate.ts";
import { ToolResultStatus } from "#lib/types/Tool.ts";
import { CODE_SESSION_LINKS } from "#lib/utils/codeSessionLinks.ts";

const call = {
	type: MessageUpdateType.Tool,
	subtype: MessageToolUpdateType.Call,
	uuid: "c1",
	call: { name: "playwright_screenshot", parameters: {} },
} as MessageToolUpdate;

const resultOf = (outputs: unknown[]): MessageToolUpdate =>
	({
		type: MessageUpdateType.Tool,
		subtype: MessageToolUpdateType.Result,
		uuid: "c1",
		result: {
			status: ToolResultStatus.Success,
			call: { name: "playwright_screenshot", parameters: {} },
			outputs,
			display: true,
		},
	}) as MessageToolUpdate;

const result = (blocks: unknown[]): MessageToolUpdate =>
	resultOf([{ text: "took a screenshot" }, { content: blocks }]);

/** The card is collapsed until its header is opened. */
async function open(tool: MessageToolUpdate[]) {
	const view = await renderWithApp(ToolUpdate, { tool });
	const header = view.baseElement.querySelector<HTMLButtonElement>("button[aria-label='Expand']");
	header?.click();
	await new Promise((resolve) => setTimeout(resolve, 0));
	return view.baseElement.querySelectorAll<HTMLImageElement>("img[alt^='Tool result image']");
}

describe("a tool result's images", () => {
	it("renders an inline data image, as it always has", async () => {
		const images = await open([
			call,
			result([{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }]),
		]);
		expect(images).toHaveLength(1);
		expect(images[0].getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");
	});

	it("renders a coding-agent image from its same-origin url, beside a data one", async () => {
		const url = `/api/v2/code/v1/agents/s1/attachments/${"a".repeat(64)}?device=${"b".repeat(24)}`;
		const images = await open([
			call,
			result([
				{ type: "image", mimeType: "image/png", url },
				{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
			]),
		]);
		expect([...images].map((i) => i.getAttribute("src"))).toEqual([
			url,
			"data:image/png;base64,iVBORw0KGgo=",
		]);
	});

	it("loads nothing but the attachment route, even from this origin", async () => {
		const sha = "a".repeat(64);
		const device = "b".repeat(24);
		const hostile = [
			"/api/v2/conversation/abc/delete",
			"/logout",
			`/api/v2/code/v1/agents/s1/attachments/${sha}?device=${device}&x=1`,
			`/api/v2/code/v1/agents/s1/attachments/${sha}`,
			`/api/v2/code/v1/agents/s1/attachments/${"A".repeat(64)}?device=${device}`,
			`/api/v2/code/v1/agents/s1/attachments/${sha}?device=d1`,
			`/api/v2/code/v1/agents/../../../logout/attachments/${sha}?device=${device}`,
			`/api/v2/code/v1/agents/s1/attachments/${sha}?device=${device}#frag`,
		];
		const images = await open([
			call,
			result(hostile.map((url) => ({ type: "image", mimeType: "image/png", url }))),
		]);
		expect(images).toHaveLength(0);
	});

	it("does not load a url that leaves this origin", async () => {
		const images = await open([
			call,
			result([
				{ type: "image", mimeType: "image/png", url: "https://evil.example/x.png" },
				{ type: "image", mimeType: "image/png", url: "//evil.example/x.png" },
				{ type: "image", mimeType: "image/png", url: "javascript:alert(1)" },
				{ type: "image", mimeType: "image/png", url: "/\\evil.example/x.png" },
			]),
		]);
		expect(images).toHaveLength(0);
	});
});

describe("the card's Input when the Call's parameters are empty", () => {
	/** The Input block is the expanded card's first `pre`. */
	async function inputOf(tool: MessageToolUpdate[]) {
		const view = await renderWithApp(ToolUpdate, { tool });
		const header = view.baseElement.querySelector<HTMLButtonElement>("button[aria-label='Expand']");
		header?.click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		return view.baseElement.querySelector("pre")?.textContent;
	}

	const callWith = (parameters: Record<string, unknown>): MessageToolUpdate =>
		({
			...call,
			call: { name: "bash", parameters },
		}) as MessageToolUpdate;
	const resultWith = (parameters: Record<string, unknown>): MessageToolUpdate =>
		({
			...resultOf([{ text: "done" }]),
			result: {
				status: ToolResultStatus.Success,
				call: { name: "bash", parameters },
				outputs: [{ text: "done" }],
				display: true,
			},
		}) as MessageToolUpdate;

	it("the Result's parameters stand in for a Call that arrived empty", async () => {
		await expect(inputOf([callWith({}), resultWith({ command: "ls -la" })])).resolves.toBe(
			'{\n  "command": "ls -la"\n}'
		);
	});

	it("a filled Call keeps its own parameters", async () => {
		await expect(
			inputOf([callWith({ command: "git status" }), resultWith({ command: "ls -la" })])
		).resolves.toBe('{\n  "command": "git status"\n}');
	});

	it("no parameters on either side stays an empty object", async () => {
		await expect(inputOf([callWith({}), resultWith({})])).resolves.toBe("{}");
	});
});

describe("the card's Input for an object argument (a document spec)", () => {
	async function inputOf(parameters: Record<string, unknown>) {
		const tool = [{ ...call, call: { name: "doc_create", parameters } } as MessageToolUpdate];
		const view = await renderWithApp(ToolUpdate, { tool });
		view.baseElement.querySelector<HTMLButtonElement>("button[aria-label='Expand']")?.click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		return view.baseElement.querySelector("pre")?.textContent ?? "";
	}

	it("shows the spec pretty-printed beside the other arguments", async () => {
		const spec = { slides: [{ shapes: [{ kind: "ellipse", y_cm: -2 }] }] };
		const text = await inputOf({ format: "pptx", spec: JSON.stringify(spec) });
		expect(JSON.parse(text)).toEqual({ format: "pptx", spec });
		expect(text).toContain('\n            "kind": "ellipse"');
	});

	it("shows cut-off spec text as it is, with its count", async () => {
		const cut = '{"slides":[{"title":"xx… (1234 more characters)';
		const text = await inputOf({ spec: cut });
		expect(JSON.parse(text)).toEqual({ spec: cut });
	});
});

describe("the collapsed card's thumbnail strip", () => {
	const device = "b".repeat(24);
	const urlOf = (n: number) =>
		`/api/v2/code/v1/agents/s1/attachments/${n.toString(16).padStart(64, "0")}?device=${device}`;
	const urlImage = (n: number, size = 1000) => ({
		type: "image",
		mimeType: "image/png",
		url: urlOf(n),
		size,
	});
	const withNotShown = (blocks: unknown[], imagesNotShown: number): MessageToolUpdate =>
		resultOf([
			{ text: "took a screenshot" },
			{ content: blocks },
			{ text: `${imagesNotShown} not shown`, imagesNotShown },
		]);

	const strip = (view: Awaited<ReturnType<typeof renderWithApp>>) =>
		view.container.querySelector<HTMLElement>("[data-testid='tool-image-strip']");
	const thumbs = (view: Awaited<ReturnType<typeof renderWithApp>>) =>
		view.container.querySelectorAll<HTMLImageElement>("[data-testid='tool-image-strip'] img");
	const more = (view: Awaited<ReturnType<typeof renderWithApp>>) =>
		view.container.querySelector<HTMLElement>("[data-testid='tool-image-more']");

	it("shows nothing for a result without images", async () => {
		const view = await renderWithApp(ToolUpdate, { tool: [call, resultOf([{ text: "hi" }])] });
		expect(strip(view)).toBeNull();
	});

	it("shows one image as one 48px thumbnail with its alt text, and no chip", async () => {
		const view = await renderWithApp(ToolUpdate, { tool: [call, result([urlImage(1)])] });
		expect(thumbs(view)).toHaveLength(1);
		expect(thumbs(view)[0].alt).toBe("Tool result image 1 of 1");
		expect(thumbs(view)[0].getAttribute("loading")).toBe("lazy");
		expect(thumbs(view)[0].getAttribute("decoding")).toBe("async");
		expect(more(view)).toBeNull();
		const box = thumbs(view)[0].parentElement?.getBoundingClientRect();
		expect([box?.width, box?.height]).toEqual([48, 48]);
	});

	it("shows three of five, and counts the rest in a +N chip", async () => {
		const view = await renderWithApp(ToolUpdate, {
			tool: [call, result([1, 2, 3, 4, 5].map((n) => urlImage(n)))],
		});
		expect(thumbs(view)).toHaveLength(3);
		expect(thumbs(view)[2].alt).toBe("Tool result image 3 of 5");
		expect(more(view)?.textContent?.trim()).toBe("+2");
	});

	it("dedupes a repeated screenshot by its hash", async () => {
		const view = await renderWithApp(ToolUpdate, {
			tool: [call, result([urlImage(1), urlImage(1), urlImage(2), urlImage(1)])],
		});
		expect(thumbs(view)).toHaveLength(2);
		expect(more(view)).toBeNull();
	});

	it("adds images the machine or Cerea left out to the chip", async () => {
		const view = await renderWithApp(ToolUpdate, {
			tool: [
				call,
				withNotShown(
					[1, 2, 3, 4].map((n) => urlImage(n)),
					3
				),
			],
		});
		expect(more(view)?.textContent?.trim()).toBe("+4");
		const onlyOmitted = await renderWithApp(ToolUpdate, { tool: [call, withNotShown([], 2)] });
		expect(thumbs(onlyOmitted)).toHaveLength(0);
		expect(more(onlyOmitted)?.textContent?.trim()).toBe("+2");
	});

	it("holds a large image back until it is tapped", async () => {
		const view = await renderWithApp(ToolUpdate, {
			tool: [call, result([urlImage(1, 5.2 * 1024 * 1024), urlImage(2, 1000)])],
		});
		const gated = view.container.querySelector<HTMLButtonElement>(
			"[data-testid='tool-image-gated']"
		);
		expect(gated?.textContent?.replace(/\s+/g, " ").trim()).toBe("image · 5.2 MB — tap to load");
		// Only the small one has a request behind it.
		expect(thumbs(view)).toHaveLength(1);
		expect(gated?.getBoundingClientRect().height).toBe(48);
		// Position in the name, so several gated images are told apart.
		expect(gated?.getAttribute("aria-label")).toBe("Load image 1 of 2 (5.2 MB)");
		gated?.click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(thumbs(view)).toHaveLength(2);
		expect(view.container.querySelector("[data-testid='tool-image-gated']")).toBeNull();
	});

	it("reserves each box before its image arrives: nothing moves when it loads", async () => {
		const view = await renderWithApp(ToolUpdate, {
			tool: [call, result([urlImage(1), urlImage(2)])],
		});
		const rect = () => strip(view)?.getBoundingClientRect().toJSON();
		const before = rect();
		const img = thumbs(view)[0];
		// The thumbnail is lazy: a browser that has not scrolled it into view may never fetch it, and
		// then neither load nor error fires. Ask for it now so the wait below always ends.
		const settled = new Promise<void>((resolve) => {
			img.addEventListener("load", () => resolve());
			img.addEventListener("error", () => resolve());
		});
		img.loading = "eager";
		if (!img.complete) await settled;
		expect(rect()).toEqual(before);
		expect(before?.height).toBe(48);
	});

	it("keeps the header on one line at a narrow width, the strip on its own line under it", async () => {
		await browserPage.viewport(320, 700);
		const view = await renderWithApp(ToolUpdate, {
			tool: [call, result([1, 2, 3, 4].map((n) => urlImage(n)))],
		});
		const header = view.container.querySelector<HTMLElement>("button[aria-label='Expand']");
		expect(header?.getBoundingClientRect().height).toBeLessThan(28);
		const stripBox = strip(view)?.getBoundingClientRect();
		expect(stripBox?.top).toBeGreaterThanOrEqual(header?.getBoundingClientRect().bottom ?? 0);
		expect(stripBox?.right).toBeLessThanOrEqual(320);
		expect(thumbs(view)).toHaveLength(3);
		await browserPage.viewport(1200, 800);
		const wide = await renderWithApp(ToolUpdate, { tool: [call, result([urlImage(1)])] });
		expect(thumbs(wide)).toHaveLength(1);
	});

	it("opens the image on tap and the whole card from the chip; expanding hides the strip", async () => {
		const view = await renderWithApp(ToolUpdate, {
			tool: [call, result([1, 2, 3, 4].map((n) => urlImage(n)))],
		});
		thumbs(view)[0].parentElement?.click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(document.querySelector("[aria-label='Close']")).not.toBeNull();
		document.querySelector<HTMLElement>("[aria-label='Close']")?.click();
		await new Promise((resolve) => setTimeout(resolve, 0));

		more(view)?.click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(strip(view)).toBeNull();
		expect(view.container.querySelectorAll("img[alt^='Tool result image']")).toHaveLength(4);
	});
});

describe("between-session tools in an agent transcript", () => {
	const links = {
		href: (id: string) => `/code?device=d1&ws=w1&agent=${id}`,
		title: (id: string) => (id === "ses_b" ? "Docs agent" : undefined),
	};
	const withLinks = (tool: MessageToolUpdate[]) =>
		renderWithApp(ToolUpdate, { tool }, { context: new Map([[CODE_SESSION_LINKS, links]]) });
	const tool = (name: string, parameters: Record<string, unknown>, text?: string) =>
		[
			{
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.Call,
				uuid: name,
				call: { name, parameters },
			},
			...(text === undefined
				? []
				: [
						{
							type: MessageUpdateType.Tool,
							subtype: MessageToolUpdateType.Result,
							uuid: name,
							result: {
								status: ToolResultStatus.Success,
								call: { name, parameters },
								outputs: [{ text }],
								display: true,
							},
						},
					]),
		] as MessageToolUpdate[];

	it("reads a send as Sent to ‹title›, linked to the target", async () => {
		const view = await withLinks(tool("session_send", { target: "ses_b", text: "hi" }, "{}"));
		await expect.element(view.getByText("Sent to")).toBeVisible();
		const link = view.baseElement.querySelector<HTMLAnchorElement>("[data-testid='session-link']");
		expect(link?.textContent?.trim()).toBe("Docs agent");
		expect(link?.getAttribute("href")).toBe("/code?device=d1&ws=w1&agent=ses_b");
	});

	it("reads a spawn as Spawned ‹title›, linked to the child it returned", async () => {
		const view = await withLinks(
			tool("session_spawn", { title: "Migration review", prompt: "x" }, '{"sessionId":"ses_c"}')
		);
		await expect.element(view.getByText("Spawned")).toBeVisible();
		const link = view.baseElement.querySelector<HTMLAnchorElement>("[data-testid='session-link']");
		expect(link?.textContent?.trim()).toBe("Migration review");
		expect(link?.getAttribute("href")).toContain("agent=ses_c");
	});

	it("reads a cleanup as Cleaned up ‹title› with the list of what was stopped and deleted", async () => {
		const view = await withLinks(
			tool(
				"session_cleanup",
				{ target: "ses_k" },
				JSON.stringify({
					target: "ses_k",
					sessions: [
						{ sessionId: "ses_g", title: "Grand", stopped: true, deleted: true },
						{ sessionId: "ses_k", title: "Kid", deleted: true },
					],
					remote: ['on Laptop: "Docs" (c:s) not cleaned up from here; clean it up there'],
				})
			)
		);
		await expect.element(view.getByText("Cleaned up", { exact: true })).toBeVisible();
		// The session is gone: its title is shown, not linked.
		expect(view.baseElement.querySelector("[data-testid='session-link']")).toBeNull();
		const list = view.baseElement.querySelector("[data-testid='cleanup-list']");
		expect(list?.textContent).toContain("Grand: stopped and deleted");
		expect(list?.textContent).toContain("Kid: deleted");
		expect(list?.textContent).toContain("clean it up there");
		expect(view.baseElement.querySelector("[data-testid='auto-approved-badge']")).toBeNull();
	});

	it("names what a cleanup could not do", async () => {
		const partial = await withLinks(
			tool(
				"session_cleanup",
				{ target: "ses_k" },
				JSON.stringify({
					sessions: [{ sessionId: "ses_k", title: "Kid", failed: "could not delete it: busy" }],
				})
			)
		);
		await expect.element(partial.getByText("Cleaned up", { exact: true })).toBeVisible();
		expect(
			partial.baseElement.querySelector("[data-testid='cleanup-list']")?.textContent
		).toContain("Kid: not cleaned up (could not delete it: busy)");
	});

	it("does not say a refused cleanup happened", async () => {
		const refused = await withLinks(
			tool("session_cleanup", { target: "ses_x" }, "that session is not in your spawn tree")
		);
		await expect.element(refused.getByText("Used tool")).toBeVisible();
		expect(refused.baseElement.querySelector("[data-testid='cleanup-list']")).toBeNull();
	});

	it("badges a send the machine approved without a card", async () => {
		const view = await withLinks(
			tool("session_send", { target: "ses_b", text: "hi" }, '{"autoApproved":true}')
		);
		await expect.element(view.getByText("Sent to")).toBeVisible();
		await expect.element(view.getByText("allowed by this computer's rules")).toBeVisible();
	});

	it("shows no badge on a send that was asked", async () => {
		const view = await withLinks(tool("session_send", { target: "ses_b", text: "hi" }, "{}"));
		await expect.element(view.getByText("Sent to")).toBeVisible();
		expect(view.baseElement.querySelector("[data-testid='auto-approved-badge']")).toBeNull();
	});

	it("badges a spawn the machine approved without a card", async () => {
		const view = await withLinks(
			tool(
				"session_spawn",
				{ title: "Migration review", prompt: "x" },
				'{"sessionId":"ses_c","title":"Migration review","mode":"build","autoApproved":true}'
			)
		);
		await expect.element(view.getByText("Spawned")).toBeVisible();
		await expect.element(view.getByText("allowed by this computer's rules")).toBeVisible();
	});

	it("shows no badge on a spawn that was asked", async () => {
		const view = await withLinks(
			tool("session_spawn", { title: "Docs", prompt: "x" }, '{"sessionId":"ses_d"}')
		);
		await expect.element(view.getByText("Spawned")).toBeVisible();
		expect(view.baseElement.querySelector("[data-testid='auto-approved-badge']")).toBeNull();
	});

	it("does not say a refused spawn happened", async () => {
		const view = await withLinks(
			tool("session_spawn", { title: "Docs", prompt: "x" }, "The person declined.")
		);
		await expect.element(view.getByText("Used tool")).toBeVisible();
		expect(view.baseElement.querySelector("[data-testid='session-link']")).toBeNull();
	});

	it("renders as the plain tool card outside an agent view", async () => {
		const view = await renderWithApp(ToolUpdate, {
			tool: tool("session_send", { target: "ses_b", text: "hi" }, "{}"),
		});
		await expect.element(view.getByText("Used tool")).toBeVisible();
		expect(view.baseElement.querySelector("[data-testid='session-link']")).toBeNull();
	});
});

describe("load_tools (ADR 0104)", () => {
	const loadCall = (connectors: unknown): MessageToolUpdate =>
		({
			type: MessageUpdateType.Tool,
			subtype: MessageToolUpdateType.Call,
			uuid: "l1",
			call: { name: "load_tools", parameters: { connectors } },
			builtin: true,
		}) as MessageToolUpdate;
	const loadResult = (text: string): MessageToolUpdate =>
		({
			type: MessageUpdateType.Tool,
			subtype: MessageToolUpdateType.Result,
			uuid: "l1",
			result: {
				status: ToolResultStatus.Success,
				call: { name: "load_tools", parameters: {} },
				outputs: [{ text }],
				display: true,
			},
		}) as MessageToolUpdate;
	const line = (view: Awaited<ReturnType<typeof renderWithApp>>) =>
		view.baseElement.querySelector('[data-testid="load-tools-line"]');

	it("is one quiet line, not a card to open", async () => {
		const view = await renderWithApp(ToolUpdate, {
			tool: [
				loadCall(JSON.stringify(["Maps"])),
				loadResult("Loaded Maps. Its tools are available from now on: route."),
			],
		});
		expect(line(view)?.textContent?.trim()).toBe("Loaded Maps");
		expect(view.baseElement.querySelector("button[aria-label='Expand']")).toBeNull();
	});

	it("keeps a connector's tool named load_tools as a card", async () => {
		const view = await renderWithApp(ToolUpdate, {
			tool: [
				{ ...loadCall(["Maps"]), builtin: undefined } as MessageToolUpdate,
				loadResult("Loaded Maps."),
			],
		});
		expect(line(view)).toBeNull();
	});

	it("says so when a connector could not be loaded", async () => {
		const view = await renderWithApp(ToolUpdate, {
			tool: [
				loadCall(["Maps", "Notion"]),
				loadResult(
					"Loaded Maps. Its tools are available from now on: route.\nNotion: the person needs to sign in to it first, under Resources, Connectors."
				),
			],
		});
		expect(line(view)?.textContent?.trim()).toBe("Could not load Notion");
	});

	it("counts a connector loaded under its longer real name", async () => {
		const view = await renderWithApp(ToolUpdate, {
			tool: [
				loadCall(["ikmail"]),
				loadResult(
					"Loaded ikmail (Infomaniak Mail). Its tools are available from now on: mail_search_emails."
				),
			],
		});
		expect(line(view)?.textContent?.trim()).toBe("Loaded ikmail");
	});

	it("ignores case, and reads the already loaded line", async () => {
		const view = await renderWithApp(ToolUpdate, {
			tool: [
				loadCall(["IKMAIL"]),
				loadResult("ikmail (Infomaniak Mail) is already loaded: mail_search_emails."),
			],
		});
		expect(line(view)?.textContent?.trim()).toBe("Loaded IKMAIL");
	});

	it("still fails when no connector has that name", async () => {
		const view = await renderWithApp(ToolUpdate, {
			tool: [loadCall(["Maps"]), loadResult("Maps: no connector with that name is available.")],
		});
		expect(line(view)?.textContent?.trim()).toBe("Could not load Maps");
	});

	const labelOf = async (asked: unknown, text: string) =>
		line(
			await renderWithApp(ToolUpdate, { tool: [loadCall(asked), loadResult(text)] })
		)?.textContent?.trim();

	it("does not count Mailchimp as Mail", async () => {
		expect(
			await labelOf(
				["Mail", "Mailchimp"],
				"Mail: could not be loaded (it did not answer).\nLoaded Mailchimp. Its tools are available from now on: a."
			)
		).toBe("Could not load Mail");
	});

	it("does not count Google Drive as an ambiguous Google", async () => {
		expect(
			await labelOf(
				["Google", "Google Drive"],
				"Google: ambiguous, it could be Google Drive, Google Mail. Call load_tools again with the exact name of the one you mean.\nLoaded Google Drive. Its tools are available from now on: a."
			)
		).toBe("Could not load Google");
	});

	it("names exactly the failed ones in a mixed list", async () => {
		expect(
			await labelOf(
				["A", "B", "C", "D"],
				[
					"Loaded A. Its tools are available from now on: a.",
					"B: no connector with that name is available.",
					"C is already loaded: c.",
					"D: the person has switched it off. Tell them they can turn it on under Resources, Connectors.",
				].join("\n")
			)
		).toBe("Could not load B, D");
	});

	it("counts a name given as a key", async () => {
		expect(
			await labelOf(
				["connector:abc"],
				"Loaded Infomaniak Mail. Its tools are available from now on: a."
			)
		).toBe("Loaded connector:abc");
	});

	it("reads a comma-separated string as two names", async () => {
		expect(
			await labelOf(
				"ikmail, Notion",
				"Loaded ikmail (Infomaniak Mail). Its tools are available from now on: a.\nLoaded Notion. Its tools are available from now on: b."
			)
		).toBe("Loaded ikmail, Notion");
	});

	it("fails when the tool errored even with a result", async () => {
		const error = {
			type: MessageUpdateType.Tool,
			subtype: MessageToolUpdateType.Error,
			uuid: "l1",
			message: "boom",
		} as MessageToolUpdate;
		const view = await renderWithApp(ToolUpdate, {
			tool: [
				loadCall(["Maps"]),
				loadResult("Loaded Maps. Its tools are available from now on: route."),
				error,
			],
		});
		expect(line(view)?.textContent?.trim()).toBe("Could not load Maps");
	});

	it.each([
		"X: no connector with that name is available.",
		"X: ambiguous, it could be A, B. Call load_tools again with the exact name of the one you mean.",
		"X: the person has switched it off. Tell them they can turn it on under Resources, Connectors.",
		"X: the person needs to sign in to it first, under Resources, Connectors.",
		"X: not available, another connector has the same name. Tell the person to rename it under Resources, Connectors.",
		"X: could not be loaded (refused).",
	])("does not count %s as loaded", async (text) => {
		expect(await labelOf(["X"], text)).toBe("Could not load X");
	});

	it("reads as loading until the answer arrives", async () => {
		const view = await renderWithApp(ToolUpdate, { tool: [loadCall(["Maps"])] });
		expect(line(view)?.textContent?.trim()).toBe("Loading Maps");
	});
});

describe("steps in plain words", () => {
	const tool = (name: string, parameters: Record<string, unknown>, done = true) =>
		[
			{ type: "tool", subtype: "call", uuid: "s1", call: { name, parameters } },
			...(done
				? [
						{
							type: "tool",
							subtype: "result",
							uuid: "s1",
							result: {
								status: ToolResultStatus.Success,
								call: { name, parameters },
								outputs: [{ text: "ok" }],
								display: true,
							},
						},
					]
				: []),
		] as unknown as MessageToolUpdate[];
	const agent = (updates: MessageToolUpdate[]) =>
		renderWithApp(
			ToolUpdate,
			{ tool: updates },
			{
				context: new Map([[CODE_SESSION_LINKS, { title: () => undefined, href: () => "#" }]]),
			}
		);

	it("says what an agent did, with the whole path as the tooltip and the name once opened", async () => {
		const view = await agent(tool("read", { filePath: "/w/src/cart.py" }));
		const label = view.getByText("Read cart.py");
		await expect.element(label).toBeVisible();
		await expect.element(label).toHaveAttribute("title", "/w/src/cart.py");
		expect(view.baseElement.textContent).not.toContain("Used tool");
		expect(view.baseElement.querySelector("code")).toBeNull();
		await view.getByRole("button", { name: "Expand" }).click();
		await expect.element(view.getByText("read", { exact: true })).toBeVisible();
	});

	it("never renders an input as markup", async () => {
		const view = await agent(tool("grep", { pattern: "<img src=x onerror=alert(1)>" }));
		await expect.element(view.getByText(/Searched for/)).toBeVisible();
		expect(view.baseElement.querySelector("img")).toBeNull();
	});

	it("keeps a chat's connector tool named after an engine's tool as it was", async () => {
		const view = await renderWithApp(ToolUpdate, { tool: tool("read", { path: "a" }) });
		await expect.element(view.getByText("Used tool")).toBeVisible();
	});
});

describe("Cerea's own tools and a connector's of the same name", () => {
	const call = (builtin: boolean) =>
		[
			{
				type: "tool",
				subtype: "call",
				uuid: "m1",
				call: { name: "remember", parameters: {} },
				...(builtin ? { builtin: true } : {}),
			},
			{
				type: "tool",
				subtype: "result",
				uuid: "m1",
				result: {
					status: ToolResultStatus.Success,
					call: { name: "remember", parameters: {} },
					outputs: [{ text: "ok" }],
					display: true,
				},
			},
		] as unknown as MessageToolUpdate[];

	it("words a call marked as Cerea's own", async () => {
		const view = await renderWithApp(ToolUpdate, { tool: call(true) });
		await expect.element(view.getByText("Saved to memory")).toBeVisible();
	});

	it("keeps an unmarked call as Used tool: a connector's, or one stored before the mark", async () => {
		const view = await renderWithApp(ToolUpdate, { tool: call(false) });
		await expect.element(view.getByText("Used tool")).toBeVisible();
		expect(view.baseElement.textContent).not.toContain("Saved to memory");
	});
});
