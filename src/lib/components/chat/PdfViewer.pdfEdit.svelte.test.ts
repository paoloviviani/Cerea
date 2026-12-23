/**
 * What the viewer counts as a change, what a save that is out allows, and what becomes of one that
 * fails or comes back late (ADR 0168).
 */
import PdfViewer from "./PdfViewer.svelte";
import { renderWithApp, unmountRendered } from "../__tests__/renderWithApp";
import { describe, it, expect, afterEach, vi } from "vitest";
import { tick } from "svelte";
import { page as browserPage, userEvent } from "vitest/browser";
import { minimalPdf } from "#lib/utils/minimalPdf.ts";
import { sidePane } from "#lib/stores/sidePane.svelte.ts";
import { runFiles } from "#lib/stores/runFiles.svelte.ts";
import { triggerBrowserDownload } from "#lib/utils/fileBytes.ts";

/** While set, the fifth page of a file opened from then on does not arrive. */
const held = vi.hoisted(() => ({ page: undefined as Promise<void> | undefined }));
vi.mock("#lib/utils/pdfRender.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("#lib/utils/pdfRender.ts")>();
	return {
		...actual,
		openPdf: async (...args: Parameters<typeof actual.openPdf>) => {
			const opened = await actual.openPdf(...args);
			const read = opened.doc.getPage.bind(opened.doc);
			opened.doc.getPage = async (number) => {
				if (number === 5) await held.page;
				return read(number);
			};
			return opened;
		},
	};
});

vi.mock("#lib/utils/fileBytes.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/utils/fileBytes.ts")>()),
	triggerBrowserDownload: vi.fn(),
}));

const q = <T extends Element = HTMLElement>(selector: string) =>
	document.querySelector(selector) as T | null;
const all = (selector: string) => Array.from(document.querySelectorAll<HTMLElement>(selector));
const slow = { timeout: 30_000 };
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const unsaved = () => q('[data-testid="pdf-unsaved"]') !== null;
const notice = () => q('[data-testid="pdf-notice"]')?.textContent?.trim();
/** Long enough for the viewer to have looked at the document again. */
const settled = () => wait(800);

/**
 * Pages with a radio group each on the first and the last, "A" chosen in the file. With
 * `sameExport` the two buttons give the same export value, and the file has the first.
 */
function radioPdf(pages: number, sameExport = false): Uint8Array {
	const states = sameExport ? ["0", "1"] : ["A", "B"];
	const objects: string[] = [
		"",
		"",
		"<< /Type /XObject /Subtype /Form /BBox [0 0 20 20] /Length 0 >>\nstream\n\nendstream",
	];
	const add = (body: string) => objects.push(body);
	const kids: number[] = [];
	const fields: number[] = [];
	for (let n = 1; n <= pages; n += 1) {
		const annots: number[] = [];
		if (n === 1 || n === pages) {
			const field = add("");
			fields.push(field);
			const widgets = states.map((name, i) =>
				add(
					`<< /Type /Annot /Subtype /Widget /Parent ${field} 0 R /Rect [${50 + i * 50} 100 ${70 + i * 50} 120] /AS /${i === 0 ? name : "Off"} /AP << /N << /${name} 3 0 R /Off 3 0 R >> >> >>`
				)
			);
			const opt = sameExport ? " /Opt [(x) (x)]" : "";
			objects[field - 1] =
				`<< /FT /Btn /Ff 49152 /T (choice${n}) /V /${states[0]}${opt} /Kids [${widgets.map((w) => `${w} 0 R`).join(" ")}] >>`;
			annots.push(...widgets);
		}
		kids.push(
			add(
				`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Annots [${annots.map((a) => `${a} 0 R`).join(" ")}] >>`
			)
		);
	}
	objects[0] = `<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [${fields.map((f) => `${f} 0 R`).join(" ")}] >> >>`;
	objects[1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${pages} >>`;
	let out = "%PDF-1.7\n";
	const offsets: number[] = [];
	objects.forEach((body, i) => {
		offsets.push(out.length);
		out += `${i + 1} 0 obj\n${body}\nendobj\n`;
	});
	const xref = out.length;
	out +=
		`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
		offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("") +
		`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return new TextEncoder().encode(out);
}

async function edit(
	bytes: Uint8Array,
	name = "r.pdf",
	more: { newer?: string } = {},
	/** Run while the file is open for reading, before Edit is pressed. */
	beforeEdit?: () => Promise<void>
) {
	await browserPage.viewport(1280, 800);
	const screen = await renderWithApp(
		PdfViewer,
		{
			title: "r.pdf",
			bytes,
			...more,
			edit: {
				conversationId: "c1",
				version: { name, size: 1, sha256: "1".repeat(64), version: 1, messageId: "m1" },
			},
		},
		{ page: { route: { id: "/conversation/[id]" }, params: { id: "c1" }, data: {} } } as never
	);
	screen.container.style.height = "600px";
	screen.container.style.width = "800px";
	screen.container.style.position = "relative";
	await expect.poll(() => q('[data-testid="pdf-edit"]'), slow).not.toBeNull();
	await beforeEdit?.();
	await userEvent.click(q('[data-testid="pdf-edit"]') as Element);
	await expect.poll(() => q('[data-testid="pdf-edit-bar"]'), slow).not.toBeNull();
	return screen;
}

const radios = (page: number) =>
	all(`.page[data-page-number="${page}"] .annotationLayer input[type=radio]`) as HTMLInputElement[];
const textField = () => q<HTMLInputElement>(".annotationLayer input[type=text]");
const button = (label: string) => q(`button[aria-label="${label}"]`) as HTMLButtonElement;
const save = () => q('[data-testid="pdf-save"]') as HTMLButtonElement;

async function draw(from = 100) {
	await userEvent.click(button("Draw"));
	await expect.poll(() => q(".annotationEditorLayer.inkEditing"), slow).not.toBeNull();
	const layer = q(".annotationEditorLayer") as HTMLElement;
	const box = layer.getBoundingClientRect();
	const at = (type: string, x: number, y: number) =>
		layer.dispatchEvent(
			new PointerEvent(type, {
				bubbles: true,
				cancelable: true,
				clientX: box.x + x,
				clientY: box.y + y,
				pointerId: 1,
				pointerType: "mouse",
				button: type === "pointermove" ? -1 : 0,
				buttons: 1,
				isPrimary: true,
			})
		);
	at("pointerdown", from, 60);
	for (let i = 0; i < 10; i += 1) at("pointermove", from + i * 8, 60 + i * 5);
	at("pointerup", from + 80, 110);
	await wait(300);
}

/** Answer saves one by one: each request waits until the test says what the server said. */
function server() {
	const posts: { form: FormData; reply: (r: Response | Error) => void }[] = [];
	vi.spyOn(window, "fetch").mockImplementation((url, init) => {
		if (!String(url).includes("pdf-edit")) {
			return Promise.resolve(new Response("{}", { status: 404 }));
		}
		return new Promise((resolve, reject) =>
			posts.push({
				form: init?.body as FormData,
				reply: (r) => (r instanceof Error ? reject(r) : resolve(r)),
			})
		);
	});
	return posts;
}

const stored = (name = "r.pdf") =>
	new Response(
		JSON.stringify({
			name,
			version: 2,
			sha256: "2".repeat(64),
			update: {
				messageId: "m1",
				runKey: "pdf_editor:k",
				files: [{ name, size: 1, sha256: "2".repeat(64) }],
			},
		}),
		{ headers: { "content-type": "application/json" } }
	);

const bytesOf = async (form: FormData) =>
	new Uint8Array(await (form.get("file") as Blob).arrayBuffer());

async function fillAndSave(posts: unknown[], value = "Grace") {
	await expect.poll(textField, slow).not.toBeNull();
	await userEvent.fill(textField() as Element, value);
	await expect.poll(() => save().disabled, slow).toBe(false);
	await userEvent.click(save());
	await expect.poll(() => posts.length, slow).toBe(1);
}

afterEach(async () => {
	held.page = undefined;
	vi.restoreAllMocks();
	vi.mocked(triggerBrowserDownload).mockClear();
	await unmountRendered();
	sidePane.reset();
});

describe("what counts as an unsaved change", { timeout: 90_000 }, () => {
	it("is not a preselected radio button, also on a page drawn later", async () => {
		await edit(radioPdf(12));
		await expect.poll(() => radios(1).length, slow).toBe(2);
		await settled();
		expect(unsaved()).toBe(false);
		expect(save().disabled).toBe(true);

		const scroll = q('[data-testid="pdf-scroll"]') as HTMLElement;
		scroll.scrollTop = scroll.scrollHeight;
		await expect.poll(() => radios(12).length, slow).toBe(2);
		await settled();
		expect(unsaved()).toBe(false);

		// A choice is a change, and choosing what the file had is not.
		await userEvent.click(radios(12)[1]);
		await expect.poll(unsaved, slow).toBe(true);
		await userEvent.click(radios(12)[0]);
		await expect.poll(unsaved, slow).toBe(false);
	});

	it("is not a radio group whose export values repeat", async () => {
		await edit(radioPdf(3, true));
		await expect.poll(() => radios(1).length, slow).toBe(2);
		await settled();
		expect(unsaved()).toBe(false);
		expect(save().disabled).toBe(true);

		await userEvent.click(radios(1)[1]);
		await expect.poll(unsaved, slow).toBe(true);
		await userEvent.click(radios(1)[0]);
		await expect.poll(unsaved, slow).toBe(false);

		const scroll = q('[data-testid="pdf-scroll"]') as HTMLElement;
		scroll.scrollTop = scroll.scrollHeight;
		await expect.poll(() => radios(3).length, slow).toBe(2);
		await settled();
		expect(unsaved()).toBe(false);
	});

	it("is not a field typed back to what it was", async () => {
		await edit(minimalPdf(1, { field: "Ada" }));
		await expect.poll(textField, slow).not.toBeNull();
		await userEvent.fill(textField() as Element, "Grace");
		await expect.poll(unsaved, slow).toBe(true);
		await userEvent.fill(textField() as Element, "Ada");
		await expect.poll(unsaved, slow).toBe(false);
	});

	it("is not a drawing that was undone", async () => {
		await edit(minimalPdf(1));
		await draw();
		await expect.poll(unsaved, slow).toBe(true);
		await expect.poll(() => button("Undo").disabled, slow).toBe(false);
		await userEvent.click(button("Undo"));
		await expect.poll(unsaved, slow).toBe(false);
		// Redone, still on the pen: the stroke is back on the page.
		await expect.poll(() => button("Redo").disabled, slow).toBe(false);
		await userEvent.click(button("Redo"));
		await settled();
		expect(unsaved()).toBe(true);
		expect(save().disabled).toBe(false);
	});

	it("frees the copies of an added picture it takes to look", async () => {
		const clones: ImageBitmap[] = [];
		const clone = window.structuredClone;
		vi.spyOn(window, "structuredClone").mockImplementation((value, options) => {
			const made = clone(value, options);
			if (made instanceof ImageBitmap) clones.push(made);
			return made;
		});
		await edit(minimalPdf(1));
		// pdf.js listens for a paste while one of its tools is on.
		await userEvent.click(button("Text"));
		await expect.poll(() => q(".annotationEditorLayer.freetextEditing"), slow).not.toBeNull();
		const canvas = new OffscreenCanvas(20, 20);
		canvas.getContext("2d")?.fillRect(0, 0, 20, 20);
		const data = new DataTransfer();
		data.items.add(
			new File([await canvas.convertToBlob({ type: "image/png" })], "a.png", { type: "image/png" })
		);
		const scroll = q('[data-testid="pdf-scroll"]') as HTMLElement;
		scroll.focus();
		scroll.dispatchEvent(
			new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data })
		);
		await expect.poll(() => clones.length, slow).toBeGreaterThan(0);
		await expect.poll(unsaved, slow).toBe(true);
		await settled();
		// A closed bitmap has no size.
		expect(clones.filter((bitmap) => bitmap.width > 0)).toHaveLength(0);
	});
});

describe("the stylesheet", { timeout: 90_000 }, () => {
	it("declares what pdf.js reads from the document element there too", async () => {
		await edit(minimalPdf(1));
		const root = getComputedStyle(document.documentElement);
		expect(root.getPropertyValue("--freetext-padding")).toBe("2px");
		expect(root.getPropertyValue("--outline-width")).toBe("2px");
	});
});

describe("while a save is out", { timeout: 90_000 }, () => {
	it("nothing changes the document", async () => {
		const posts = server();
		await edit(minimalPdf(1, { field: "Ada" }));
		await draw();
		await expect.poll(() => save().disabled, slow).toBe(false);
		await userEvent.click(save());
		await expect.poll(() => posts.length, slow).toBe(1);

		for (const label of ["Undo", "Redo", "Delete selected", "Draw", "Signature", "Comment"]) {
			expect(button(label).disabled, label).toBe(true);
		}
		const scroll = q('[data-testid="pdf-scroll"]') as HTMLElement;
		scroll.focus();
		for (const init of [
			{ key: "z", ctrlKey: true },
			{ key: "a", ctrlKey: true },
			{ key: "Delete" },
		]) {
			scroll.dispatchEvent(
				new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })
			);
		}
		await settled();
		expect(all(".inkEditor").length).toBe(1);
		const add = vi.spyOn(runFiles, "add");
		posts[0].reply(stored());
		await expect.poll(notice, slow).toBe("Saved as a new version.");
		// The stored version is the one the server answered with.
		expect(add.mock.calls[0]?.[1]).toMatchObject({ files: [{ sha256: "2".repeat(64) }] });
	});

	it("says that the newer version it was saved over is kept", async () => {
		const posts = server();
		await edit(minimalPdf(1, { field: "Ada" }));
		await fillAndSave(posts);
		const body = await stored().json();
		posts[0].reply(Response.json({ ...body, version: 3, supersededVersion: 2 }));
		await expect.poll(notice, slow).toBe("Saved as a new version. The newer version is also kept.");
	});

	it("what still gets into the document is not called saved", async () => {
		const posts = server();
		await edit(minimalPdf(1, { field: "Ada" }));
		await fillAndSave(posts);
		// Past the inert pages: only a script gets here.
		const field = textField() as HTMLInputElement;
		field.value = "Hopper";
		field.dispatchEvent(new Event("input", { bubbles: true }));
		posts[0].reply(stored());
		await expect.poll(() => save().innerText.trim(), slow).toBe("Save");
		await expect.poll(unsaved, slow).toBe(true);
	});

	it.each([
		[
			"editing stops",
			async () => {
				vi.spyOn(window, "confirm").mockReturnValue(true);
				await userEvent.click(
					all("button").find((b) => b.textContent?.trim() === "Stop editing") as Element
				);
			},
		],
		["the viewer is closed", () => unmountRendered()],
	])("the version is listed although %s", async (_label, leave) => {
		const posts = server();
		const add = vi.spyOn(runFiles, "add");
		await edit(minimalPdf(1, { field: "Ada" }));
		await fillAndSave(posts);
		await leave();
		posts[0].reply(stored());
		await expect.poll(() => add.mock.calls.length, slow).toBe(1);
		expect(add.mock.calls[0][0]).toBe("m1");
	});

	it("a file of a folder opens under the name the server stored", async () => {
		const posts = server();
		const open = vi.spyOn(sidePane, "openArtifact");
		await edit(minimalPdf(1, { field: "Ada" }), "out/r.pdf");
		await fillAndSave(posts);
		expect(posts[0].form.get("name")).toBe("r.pdf");
		posts[0].reply(stored("r.pdf"));
		await expect.poll(() => open.mock.calls, slow).toEqual([["r.pdf"]]);
	});
});

describe("a save that fails", { timeout: 90_000 }, () => {
	it("offers the file with the changes, and sends the same save again", async () => {
		const posts = server();
		await edit(minimalPdf(1, { field: "Ada" }), "out/r.pdf");
		await fillAndSave(posts);
		posts[0].reply(new TypeError("offline"));
		await expect.poll(() => q('[data-testid="pdf-download-mine"]'), slow).not.toBeNull();

		await userEvent.click(q('[data-testid="pdf-download-mine"]') as Element);
		await expect.poll(() => vi.mocked(triggerBrowserDownload).mock.calls.length, slow).toBe(1);
		const [name, data] = vi.mocked(triggerBrowserDownload).mock.calls[0];
		expect(name).toBe("r.pdf");
		expect(data).toEqual(await bytesOf(posts[0].form));

		await userEvent.click(save());
		await expect.poll(() => posts.length, slow).toBe(2);
		expect(posts[1].form.get("saveKey")).toBe(posts[0].form.get("saveKey"));
		expect(await bytesOf(posts[1].form)).toEqual(await bytesOf(posts[0].form));
		posts[1].reply(new TypeError("offline"));

		// Changed since: another save, with a name of its own.
		await userEvent.fill(textField() as Element, "Hopper");
		await userEvent.click(save());
		await expect.poll(() => posts.length, slow).toBe(3);
		expect(posts[2].form.get("saveKey")).not.toBe(posts[0].form.get("saveKey"));
		posts[2].reply(stored());
		await expect.poll(() => q('[data-testid="pdf-download-mine"]'), slow).toBeNull();
	});

	it("is called saved after the same save succeeds, whatever was downloaded between", async () => {
		const posts = server();
		await edit(minimalPdf(1, { field: "Ada" }));
		await fillAndSave(posts);
		posts[0].reply(new TypeError("offline"));
		await expect.poll(() => q('[data-testid="pdf-download-mine"]'), slow).not.toBeNull();

		await userEvent.fill(textField() as Element, "Eve");
		await settled();
		await userEvent.click(q('[data-testid="pdf-download-mine"]') as Element);
		await expect.poll(() => vi.mocked(triggerBrowserDownload).mock.calls.length, slow).toBe(1);
		await userEvent.fill(textField() as Element, "Grace");
		await settled();

		await userEvent.click(save());
		await expect.poll(() => posts.length, slow).toBe(2);
		expect(posts[1].form.get("saveKey")).toBe(posts[0].form.get("saveKey"));
		posts[1].reply(stored());
		await expect.poll(() => q('[data-testid="pdf-download-mine"]'), slow).toBeNull();
		await expect.poll(() => save().innerText.trim(), slow).toBe("Save");
		await settled();
		expect(unsaved()).toBe(false);
	});
});

describe("a new picture or signature", { timeout: 90_000 }, () => {
	const signature = () => browserPage.getByTestId("pdf-signature-dialog");

	async function sign(count: number) {
		await userEvent.click(button("Signature"));
		await expect.element(signature()).toBeVisible();
		await userEvent.fill(signature().getByRole("textbox").element(), "Ada");
		await userEvent.click(signature().getByRole("button", { name: "Add signature" }).element());
		await expect.poll(() => placed(".signatureEditor").length, slow).toBe(count);
		await wait(300);
	}

	/** Pasting an image while a tool is on adds it, as the Image button does with a chosen file. */
	async function addImage(count: number) {
		const canvas = new OffscreenCanvas(60, 30);
		canvas.getContext("2d")?.fillRect(0, 0, 60, 30);
		const data = new DataTransfer();
		data.items.add(
			new File([await canvas.convertToBlob({ type: "image/png" })], "a.png", { type: "image/png" })
		);
		const scroll = q('[data-testid="pdf-scroll"]') as HTMLElement;
		scroll.focus();
		scroll.dispatchEvent(
			new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data })
		);
		await expect.poll(() => placed(".stampEditor").length, slow).toBe(count);
		await wait(300);
	}

	/** The items drawn on the page: their boxes on screen. */
	const placed = (selector: string) =>
		all(`.annotationEditorLayer ${selector}`)
			.map((item) => item.getBoundingClientRect())
			.filter((box) => box.width > 0);

	/** Every two centres apart, every item inside the page. */
	function expectApart(count: number) {
		const page = (q(".page .canvasWrapper") as HTMLElement).getBoundingClientRect();
		const items = [...placed(".signatureEditor"), ...placed(".stampEditor")];
		expect(items).toHaveLength(count);
		const centres = items.map((b) => [b.x + b.width / 2, b.y + b.height / 2]);
		for (const [i, a] of centres.entries()) {
			for (const b of centres.slice(i + 1)) {
				expect(Math.hypot(a[0] - b[0], a[1] - b[1])).toBeGreaterThan(20);
			}
		}
		for (const box of items) {
			expect(box.left).toBeGreaterThanOrEqual(page.left - 2);
			expect(box.right).toBeLessThanOrEqual(page.right + 2);
			expect(box.top).toBeGreaterThanOrEqual(page.top - 2);
			expect(box.bottom).toBeLessThanOrEqual(page.bottom + 2);
		}
	}

	/** A one-page file whose page is turned, with the offsets of its table kept right. */
	function turned(rotate: number): Uint8Array {
		const text = new TextDecoder("latin1").decode(minimalPdf(1));
		const changed = text.replace("/Type /Page ", `/Type /Page /Rotate ${rotate} `);
		return new TextEncoder().encode(changed);
	}

	for (const rotate of [0, 90, 180, 270]) {
		it(`does not cover one already there, on a page turned ${rotate} degrees`, async () => {
			await edit(turned(rotate));
			await sign(1);
			await addImage(1);
			await sign(2);
			expectApart(3);
			// One Undo takes the whole of the last one.
			await userEvent.click(button("Undo"));
			await expect.poll(() => placed(".signatureEditor").length, slow).toBe(1);
			expect(placed(".stampEditor")).toHaveLength(1);
		});
	}
});

/** The page area, which nothing may move or resize while the user edits. */
const area = () => {
	const box = (q('[data-testid="pdf-scroll"]') as HTMLElement).getBoundingClientRect();
	return [box.x, box.y, box.width, box.height].map(Math.round);
};
const closeButtons = (testid: string) =>
	all(`[data-testid="${testid}"] button[aria-label="Close"]`);

describe("messages while editing", { timeout: 90_000 }, () => {
	it("says there are unsaved changes in the options row, without moving the page", async () => {
		await edit(minimalPdf(1, { field: "Ada" }));
		await expect.poll(textField, slow).not.toBeNull();
		const before = area();
		expect(q('[data-testid="pdf-unsaved"]')).toBeNull();
		await userEvent.fill(textField() as Element, "Grace");
		await expect.poll(unsaved, slow).toBe(true);
		expect(q('[data-testid="pdf-unsaved"]')?.textContent?.trim()).toBe("Unsaved changes");
		expect(q('[data-testid="pdf-edit-bar"]')?.parentElement?.textContent).toContain(
			"Unsaved changes"
		);
		expect(area()).toEqual(before);
		// A phone shows no titles: the two buttons say which file they give in their names.
		expect(q('[data-testid="pdf-download"]')?.getAttribute("aria-label")).toContain(
			"without your unsaved changes"
		);
		expect(all("button[aria-label*='in a new tab, without your unsaved']")).toHaveLength(1);
	});

	it("shows a notice over the page, and takes it away after a while", async () => {
		await edit(minimalPdf(1));
		const before = area();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			button("Comment").click();
			await tick();
			expect(notice()).toContain("Select");
			const pill = q('[data-testid="pdf-notice"]') as HTMLElement;
			expect(getComputedStyle(pill).pointerEvents).toBe("none");
			expect(area()).toEqual(before);
			await vi.advanceTimersByTimeAsync(7900);
			await tick();
			expect(notice()).toBeDefined();
			await vi.advanceTimersByTimeAsync(200);
			await tick();
			expect(notice()).toBeUndefined();
			expect(area()).toEqual(before);
		} finally {
			vi.useRealTimers();
		}
	});

	it("closes the card of a failed save, and shows the next failure again", async () => {
		const posts = server();
		await edit(minimalPdf(1, { field: "Ada" }));
		const before = area();
		await fillAndSave(posts);
		posts[0].reply(new TypeError("offline"));
		await expect.poll(() => q('[data-testid="pdf-save-error"]'), slow).not.toBeNull();
		expect(area()).toEqual(before);
		await userEvent.click(closeButtons("pdf-save-error")[0]);
		await expect.poll(() => q('[data-testid="pdf-save-error"]')).toBeNull();
		await userEvent.click(save());
		await expect.poll(() => posts.length, slow).toBe(2);
		posts[1].reply(new TypeError("offline"));
		await expect.poll(() => q('[data-testid="pdf-save-error"]'), slow).not.toBeNull();
		expect(area()).toEqual(before);
	});

	it("says that a newer version arrived, changed or not, until closed", async () => {
		await edit(minimalPdf(1, { field: "Ada" }), "r.pdf", { newer: "2" });
		await expect.poll(textField, slow).not.toBeNull();
		const before = area();
		const newer = () => q('[data-testid="pdf-newer"]');
		await expect.poll(() => newer()?.textContent ?? "").toContain("Stop editing to see it");
		await userEvent.fill(textField() as Element, "Grace");
		await expect.poll(() => newer()?.textContent ?? "").toContain("Save to keep your changes");
		expect(area()).toEqual(before);
		await userEvent.click(closeButtons("pdf-newer")[0]);
		await expect.poll(newer).toBeNull();
		expect(area()).toEqual(before);
		// The reason goes and comes back (editing stops and starts): so does the message.
		vi.spyOn(window, "confirm").mockReturnValue(true);
		await userEvent.click(
			all("button").find((b) => b.textContent?.trim() === "Stop editing") as Element
		);
		await expect.poll(() => q('[data-testid="pdf-edit"]'), slow).not.toBeNull();
		await userEvent.click(q('[data-testid="pdf-edit"]') as Element);
		await expect.poll(newer, slow).not.toBeNull();
	});

	it("takes no presses with a card while a pointer is down on the page", async () => {
		await edit(minimalPdf(1), "r.pdf", { newer: "2" });
		const card = () => q('[data-testid="pdf-newer"]') as HTMLElement;
		await expect.poll(card, slow).not.toBeNull();
		const scroll = q('[data-testid="pdf-scroll"]') as HTMLElement;
		const fire = (type: string, buttons: number) =>
			scroll.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 7, buttons }));
		for (const end of ["pointerup", "pointercancel", "pointermove"]) {
			fire("pointerdown", 1);
			await tick();
			expect(getComputedStyle(card()).pointerEvents).toBe("none");
			// The last: a release that never reached the page, seen by the next move.
			fire(end, 0);
			await tick();
			expect(getComputedStyle(card()).pointerEvents).toBe("auto");
		}
	});

	it("keeps the Save button as wide while it saves", async () => {
		const posts = server();
		await edit(minimalPdf(1, { field: "Ada" }));
		const width = () => save().getBoundingClientRect().width;
		const before = width();
		await fillAndSave(posts);
		expect(save().innerText.trim()).toBe("Saving…");
		expect(width()).toBe(before);
	});
});

describe("a signature that is cancelled", { timeout: 90_000 }, () => {
	it("leaves nothing to undo, so an undone stroke is no change", async () => {
		await edit(minimalPdf(1));
		await userEvent.click(button("Signature"));
		const dialog = browserPage.getByTestId("pdf-signature-dialog");
		await expect.element(dialog).toBeVisible();
		await userEvent.click(dialog.getByRole("button", { name: "Cancel" }).element());
		await settled();
		expect(button("Undo").disabled).toBe(true);
		await draw();
		await expect.poll(unsaved, slow).toBe(true);
		await userEvent.click(button("Undo"));
		await expect.poll(unsaved, slow).toBe(false);
		expect(save().disabled).toBe(true);
		expect(button("Undo").disabled).toBe(true);
	});

	it("leaves one that is added to undo and redo", async () => {
		await edit(minimalPdf(1));
		await userEvent.click(button("Signature"));
		const dialog = browserPage.getByTestId("pdf-signature-dialog");
		await expect.element(dialog).toBeVisible();
		await userEvent.fill(dialog.getByRole("textbox").element(), "Ada");
		await userEvent.click(dialog.getByRole("button", { name: "Add signature" }).element());
		await expect.poll(() => all(".signatureEditor").length, slow).toBe(1);
		await expect.poll(() => button("Undo").disabled, slow).toBe(false);
		await userEvent.click(button("Undo"));
		await expect.poll(() => all(".signatureEditor").length, slow).toBe(0);
		await expect.poll(unsaved, slow).toBe(false);
		await userEvent.click(button("Redo"));
		await expect.poll(() => all(".signatureEditor").length, slow).toBe(1);
		await expect.poll(unsaved, slow).toBe(true);
	});
});

describe("right after a save", { timeout: 90_000 }, () => {
	for (const label of ["Signature", "Image"]) {
		it(`${label} is honoured as soon as it can be pressed`, async () => {
			const posts = server();
			const screen = await edit(minimalPdf(1, { field: "Ada" }));
			await fillAndSave(posts);
			posts[0].reply(stored());
			await expect.poll(notice, slow).toBe("Saved as a new version.");
			let pickers = 0;
			vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function () {
				pickers += 1;
			});
			// The pane hands over the saved version, whose editor takes a moment.
			await screen.rerender({
				bytes: minimalPdf(1, { field: "Grace" }),
				edit: {
					conversationId: "c1",
					version: {
						name: "r.pdf",
						size: 1,
						sha256: "2".repeat(64),
						version: 2,
						messageId: "m1",
					},
				},
			} as never);
			// Pressed the moment the button takes a press.
			await new Promise<void>((resolve) => {
				const press = () => {
					const found = button(label);
					if (!found || found.disabled) return void setTimeout(press);
					found.click();
					resolve();
				};
				press();
			});
			if (label === "Image") await expect.poll(() => pickers, slow).toBe(1);
			else await expect.element(browserPage.getByTestId("pdf-signature-dialog")).toBeVisible();
		});
	}
});

/** Presses made in one go land while pdf.js is still switching tools. */
describe("a Signature or Image press overtaken by another", { timeout: 90_000 }, () => {
	const dialog = () => q('[data-testid="pdf-signature-dialog"]');
	const press = (label: string) => button(label).click();

	it("never fires, and leaves Signature usable", async () => {
		await edit(minimalPdf(1));
		press("Signature");
		press("Draw");
		await expect.poll(() => q(".annotationEditorLayer.inkEditing"), slow).not.toBeNull();
		await settled();
		expect(dialog()).toBeNull();
		press("Signature");
		await expect.poll(dialog, slow).not.toBeNull();
	});

	it("gives way to Image pressed while it waits", async () => {
		await edit(minimalPdf(1));
		let pickers = 0;
		vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function () {
			pickers += 1;
		});
		press("Signature");
		press("Image");
		await expect.poll(() => pickers, slow).toBe(1);
		await settled();
		expect(pickers).toBe(1);
		expect(dialog()).toBeNull();
	});

	it("is dropped when the user turns the page", async () => {
		await edit(minimalPdf(12));
		press("Signature");
		const number = q<HTMLInputElement>('input[inputmode="numeric"]') as HTMLInputElement;
		number.value = "12";
		number.dispatchEvent(new Event("input", { bubbles: true }));
		number.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		await expect
			.poll(() => q('.page[data-page-number="12"] .annotationEditorLayer'), slow)
			.not.toBeNull();
		await settled();
		expect(dialog()).toBeNull();
		press("Signature");
		await expect.poll(dialog, slow).not.toBeNull();
	});
});

/** Edit rebuilds the viewer, and the place the user was at waits for the last page of the file. */
describe("the place in the file across Edit", { timeout: 90_000 }, () => {
	const scroll = () => q('[data-testid="pdf-scroll"]') as HTMLElement;
	const numberInput = () => q('input[inputmode="numeric"]') as HTMLInputElement;
	const drawn = (page: number) => q(`.page[data-page-number="${page}"] .annotationEditorLayer`);

	function turnTo(page: number) {
		numberInput().value = String(page);
		numberInput().dispatchEvent(new Event("input", { bubbles: true }));
		numberInput().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
	}

	const stopEditing = () =>
		userEvent.click(all("button").find((b) => b.textContent?.trim() === "Stop editing") as Element);
	const pageWidth = () =>
		Math.round((q('.page[data-page-number="1"]') as HTMLElement).getBoundingClientRect().width);

	/** Edit pressed on page 3, with a page of the editor's file still on its way. */
	async function editFromPageThree() {
		let arrive = () => {};
		let left = 0;
		await edit(minimalPdf(12), "r.pdf", {}, async () => {
			await expect.poll(() => q('.page[data-page-number="12"]'), slow).not.toBeNull();
			turnTo(3);
			await settled();
			left = scroll().scrollTop;
			held.page = new Promise<void>((resolve) => (arrive = resolve));
		});
		await expect.poll(() => drawn(1), slow).not.toBeNull();
		return { arrive, left };
	}

	it("is gone back to once every page is there", async () => {
		const { arrive, left } = await editFromPageThree();
		expect(left).toBeGreaterThan(500);
		expect(scroll().scrollTop).toBeLessThan(500);
		arrive();
		await expect.poll(() => scroll().scrollTop, slow).toBe(left);
	});

	it("is gone back to after editing is stopped before every page is there", async () => {
		const { arrive, left } = await editFromPageThree();
		await stopEditing();
		await expect.poll(() => q('[data-testid="pdf-edit"]'), slow).not.toBeNull();
		await expect.poll(() => q('.page[data-page-number="1"] .textLayer'), slow).not.toBeNull();
		expect(scroll().scrollTop).toBeLessThan(500);
		arrive();
		await expect.poll(() => scroll().scrollTop, slow).toBe(left);
	});

	it.each(["Shift", "Control", "Escape"])("is gone back to although %s is pressed", async (key) => {
		const { arrive, left } = await editFromPageThree();
		scroll().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
		arrive();
		await expect.poll(() => scroll().scrollTop, slow).toBe(left);
	});

	it("is left alone when the user presses on the page first", async () => {
		const { arrive } = await editFromPageThree();
		const there = scroll().scrollTop;
		scroll().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }));
		arrive();
		await settled();
		expect(scroll().scrollTop).toBe(there);
	});

	it("is left alone when a key scrolls first", async () => {
		const { arrive } = await editFromPageThree();
		const before = scroll().scrollTop;
		scroll().focus();
		await userEvent.keyboard("{PageDown}");
		await expect.poll(() => scroll().scrollTop, slow).toBeGreaterThan(before);
		// The browser scrolls smoothly: let it end.
		await settled();
		const there = scroll().scrollTop;
		arrive();
		await settled();
		expect(scroll().scrollTop).toBe(there);
	});

	// Assistive technology and the browser's own search scroll with no event to tell them by.
	it("is left alone when a script scrolls first", async () => {
		const { arrive } = await editFromPageThree();
		scroll().scrollTop = 900;
		arrive();
		await settled();
		expect(scroll().scrollTop).toBe(900);
	});

	it("keeps a custom zoom", async () => {
		let zoomed = 0;
		await edit(minimalPdf(12), "r.pdf", {}, async () => {
			await expect.poll(() => q('.page[data-page-number="12"]'), slow).not.toBeNull();
			const fitted = pageWidth();
			await userEvent.click(button("Zoom out"));
			await expect.poll(pageWidth).toBeLessThan(fitted);
			zoomed = pageWidth();
		});
		await expect.poll(() => drawn(1), slow).not.toBeNull();
		await settled();
		expect(pageWidth()).toBe(zoomed);
	});

	it.each([
		["turns the page", () => turnTo(12)],
		[
			"scrolls",
			() => {
				scroll().dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
				scroll().scrollTop = scroll().scrollHeight;
			},
		],
	])("is left alone when the user %s first", async (_label, move) => {
		const { arrive } = await editFromPageThree();
		move();
		await expect.poll(() => numberInput().value, slow).toBe("12");
		const there = scroll().scrollTop;
		arrive();
		await settled();
		expect(scroll().scrollTop).toBe(there);
	});

	it("is left alone when the page is turned in the frame before it would be gone back to", async () => {
		const { arrive } = await editFromPageThree();
		// A busy machine draws its next frame late: every frame is held until after the turn.
		const frames: FrameRequestCallback[] = [];
		const frameSpy = vi
			.spyOn(window, "requestAnimationFrame")
			.mockImplementation((frame) => frames.push(frame));
		arrive();
		await wait(500);
		turnTo(12);
		const there = scroll().scrollTop;
		frameSpy.mockRestore();
		for (const frame of frames) frame(performance.now());
		await settled();
		expect(scroll().scrollTop).toBe(there);
	});
});
