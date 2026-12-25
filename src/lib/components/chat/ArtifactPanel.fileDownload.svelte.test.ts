/** The panel's Download of a file: the store's copy, or this tab's own while the store has none. */
import ArtifactPanel from "./ArtifactPanel.svelte";
import { renderWithApp } from "../__tests__/renderWithApp";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page as browserPage } from "vitest/browser";
import { sidePane } from "#lib/stores/sidePane.svelte.ts";
import { cacheFileBytes, clearFileByteCache } from "#lib/utils/execution/fileIdentity.ts";

const SHA = "a".repeat(64);

beforeEach(async () => {
	sidePane.reset();
	await browserPage.viewport(1280, 800);
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	clearFileByteCache();
	sidePane.reset();
});

function openFile(uploaded?: boolean) {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response("stored"))
	);
	sidePane.openArtifact("data.zip");
	const version = { name: "data.zip", size: 3, sha256: SHA, version: 1, messageId: "m1" };
	return renderWithApp(
		ArtifactPanel,
		{
			registry: { artifacts: new Map(), byMessageOp: new Map() },
			fileRegistry: {
				artifacts: new Map([
					[
						"data.zip",
						{
							name: "data.zip",
							versions: [uploaded === undefined ? version : { ...version, uploaded }],
						},
					],
				]),
			},
			items: [],
			loading: false,
			drafts: [],
			canPersistFiles: true,
		},
		{ page: { route: { id: "/conversation/[id]" }, params: { id: "conv123456" }, data: {} } }
	);
}

/** Clicks the header's Download; says whether the link itself was left to the browser. */
async function press(screen: Awaited<ReturnType<typeof openFile>>) {
	const blobs: Blob[] = [];
	vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
		blobs.push(blob as Blob);
		return "blob:mock";
	});
	vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
	let followed = false;
	const onclick = (event: MouseEvent) => {
		followed = !event.defaultPrevented;
		event.preventDefault();
	};
	window.addEventListener("click", onclick);
	screen
		.getByTestId("download-original")
		.element()
		.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
	window.removeEventListener("click", onclick);
	return { followed, text: await blobs[0]?.text() };
}

it("follows the store's link when this tab has no copy", async () => {
	const screen = await openFile();
	await expect
		.element(screen.getByTestId("download-original"))
		.toHaveAttribute("href", `/conversation/conv123456/code-execution/output/${SHA}`);
	expect(await press(screen)).toEqual({ followed: true, text: undefined });
});

it.each([undefined, false])(
	"saves this tab's own copy while the store may not have it (uploaded: %s)",
	async (uploaded) => {
		cacheFileBytes(SHA, new TextEncoder().encode("own"));
		const screen = await openFile(uploaded);
		await expect.element(screen.getByTestId("download-original")).toBeVisible();
		expect(await press(screen)).toEqual({ followed: false, text: "own" });
	}
);

it("offers no dead link for a file that was never saved", async () => {
	const screen = await openFile(false);
	await expect.element(screen.getByTestId("file-artifact-view")).toBeVisible();
	expect(screen.getByTestId("download-original").query()).toBeNull();
});
