/**
 * The pane's document editor: Milkdown's Crepe (MIT) in place, never a source view. Everything here
 * is loaded on the first Edit (one lazy chunk), so a chat that never edits a document never
 * fetches it. Every Crepe feature is on (fixed top bar, selection toolbar, slash menu, lists,
 * tasks, tables, links, images, code blocks, math) except AI, which would call a model from the
 * browser. `preserveSource` keeps every block the user did not touch byte-identical.
 */
import type { Ctx } from "@milkdown/kit/ctx";

/**
 * A document that starts with a front-matter block (`---` ... `---`): the block is set aside before
 * the editor sees the text and put back in front of what the editor writes, so it is never shown
 * as a rule and a heading, never edited and never rewritten.
 */
export function splitFrontMatter(markdown: string): { front: string; body: string } {
	const match = /^---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(markdown);
	if (!match) return { front: "", body: markdown };
	return { front: match[0], body: markdown.slice(match[0].length) };
}

/** What can go wrong adding a picture. */
export type ImageProblem = "too_large" | "unsupported" | "failed";

export interface EditorHooks {
	/**
	 * Stores a picture added by hand (insert, paste, drop) as a file of the chat and answers its
	 * `cerea-file:` reference (`utils/documentFiles.ts`). Absent: pictures cannot be added.
	 */
	uploadImage?: (file: File) => Promise<string>;
	/** Where the page shows the picture a reference names (a `cerea-file:` reference or any address). */
	showImage?: (reference: string) => string;
	/** A picture could not be added. */
	onImageProblem?: (problem: ImageProblem) => void;
}

/** The most one picture may weigh: the same limit as an attachment of the chat. */
export const MAX_IMAGE_BYTES = 30 * 1024 * 1024;
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export interface EditorLabels {
	toolbar: string;
	imageUpload: string;
	imagePlaceholder: string;
	imageCaption: string;
	placeholder: string;
	paragraph: string;
	heading: (level: number) => string;
	text: string;
	quote: string;
	divider: string;
	lists: string;
	bulletList: string;
	orderedList: string;
	taskList: string;
	advanced: string;
	codeBlock: string;
	table: string;
	image: string;
	math: string;
	bold: string;
	italic: string;
	strikethrough: string;
	code: string;
	link: string;
	linkConfirm: string;
	linkPlaceholder: string;
}

export interface MarkdownEditor {
	/** The Markdown as the document stands now (untouched blocks as they were written). */
	getMarkdown(): string;
	setReadonly(value: boolean): void;
	destroy(): Promise<void>;
	/** Called on every change with the new Markdown. */
	onChange(fn: (markdown: string) => void): void;
	/** Focus the document. */
	focus(): void;
}

export async function createMarkdownEditor(
	root: HTMLElement,
	markdown: string,
	labels: EditorLabels,
	hooks: EditorHooks = {}
): Promise<MarkdownEditor> {
	const { front, body } = splitFrontMatter(markdown);
	const uploadChecked = async (file: File): Promise<string> => {
		if (!hooks.uploadImage) throw new Error("no upload");
		if (!IMAGE_TYPES.has(file.type)) {
			hooks.onImageProblem?.("unsupported");
			throw new Error("unsupported");
		}
		if (file.size > MAX_IMAGE_BYTES) {
			hooks.onImageProblem?.("too_large");
			throw new Error("too large");
		}
		try {
			return await hooks.uploadImage(file);
		} catch (err) {
			hooks.onImageProblem?.("failed");
			throw err;
		}
	};
	const [{ Crepe }] = await Promise.all([
		import("@milkdown/crepe"),
		import("./markdownEditorTheme.css"),
	]);
	const headingOptions = [
		{ label: labels.paragraph, level: null },
		...[1, 2, 3, 4, 5, 6].map((level) => ({ label: labels.heading(level), level })),
	];
	const builder = new Crepe({
		root,
		defaultValue: body,
		preserveSource: true,
		features: { [Crepe.Feature.TopBar]: true, [Crepe.Feature.AI]: false },
		featureConfigs: {
			[Crepe.Feature.TopBar]: { headingOptions },
			[Crepe.Feature.Toolbar]: {
				boldLabel: labels.bold,
				italicLabel: labels.italic,
				strikethroughLabel: labels.strikethrough,
				codeLabel: labels.code,
				linkLabel: labels.link,
			},
			[Crepe.Feature.Placeholder]: { text: labels.placeholder, mode: "doc" },
			[Crepe.Feature.LinkTooltip]: {
				confirmButton: labels.linkConfirm,
				inputPlaceholder: labels.linkPlaceholder,
			},
			[Crepe.Feature.ImageBlock]: {
				// A picture added by hand is stored as a file of the chat and the document holds its
				// reference (`cerea-file:<hash>`), never the picture's bytes and never an address that
				// stops working when the page closes. The page shows the reference through `showImage`.
				onUpload: uploadChecked,
				inlineOnUpload: uploadChecked,
				blockOnUpload: uploadChecked,
				proxyDomURL: (url: string) => hooks.showImage?.(url) ?? url,
				inlineUploadButton: labels.imageUpload,
				blockUploadButton: labels.imageUpload,
				inlineUploadPlaceholderText: labels.imagePlaceholder,
				blockUploadPlaceholderText: labels.imagePlaceholder,
				blockCaptionPlaceholderText: labels.imageCaption,
			},
			[Crepe.Feature.BlockEdit]: {
				textGroup: {
					label: labels.text,
					text: { label: labels.paragraph },
					h1: { label: labels.heading(1) },
					h2: { label: labels.heading(2) },
					h3: { label: labels.heading(3) },
					h4: { label: labels.heading(4) },
					h5: { label: labels.heading(5) },
					h6: { label: labels.heading(6) },
					quote: { label: labels.quote },
					divider: { label: labels.divider },
				},
				listGroup: {
					label: labels.lists,
					bulletList: { label: labels.bulletList },
					orderedList: { label: labels.orderedList },
					taskList: { label: labels.taskList },
				},
				advancedGroup: {
					label: labels.advanced,
					image: { label: labels.image },
					codeBlock: { label: labels.codeBlock },
					table: { label: labels.table },
					math: { label: labels.math },
				},
			} as never,
		},
	});

	const listeners: Array<(markdown: string) => void> = [];
	builder.on((api) => {
		api.markdownUpdated((_ctx: Ctx, md: string) => {
			for (const fn of listeners) fn(front + md);
		});
	});
	// Crepe's table view answers a click in another cell by selecting the cell's whole content (one
	// animation frame later), so typing right after the click replaces the cell's words, or adds to
	// them when it came within that frame. A click in a cell places the caret, as in any text.
	const [{ $prose }, { Plugin, NodeSelection, TextSelection }] = await Promise.all([
		import("@milkdown/kit/utils"),
		import("@milkdown/kit/prose/state"),
	]);
	builder.editor.use(
		$prose(
			() =>
				new Plugin({
					appendTransaction(_transactions, oldState, newState) {
						const selection = newState.selection;
						if (!(selection instanceof NodeSelection)) return null;
						const cell = selection.$from.parent.type.name;
						if (selection.node.type.name !== "paragraph") return null;
						if (cell !== "table_cell" && cell !== "table_header") return null;
						const placed = oldState.selection;
						const sameCell =
							placed instanceof TextSelection &&
							placed.$from.parent === selection.$from.parent &&
							newState.doc.eq(oldState.doc);
						return newState.tr.setSelection(
							sameCell
								? TextSelection.create(newState.doc, placed.from, placed.to)
								: TextSelection.create(newState.doc, selection.to - 1)
						);
					},
				})
		)
	);
	await builder.create();

	// Pictures pasted or dropped into the text are stored the same way (Crepe handles neither).
	const insertPictures = async (files: File[]) => {
		const [{ editorViewCtx }, { imageBlockSchema }] = await Promise.all([
			import("@milkdown/kit/core"),
			import("@milkdown/kit/component/image-block"),
		]);
		for (const file of files) {
			let src: string;
			try {
				src = await uploadChecked(file);
			} catch {
				continue;
			}
			builder.editor.action((ctx) => {
				const view = ctx.get(editorViewCtx);
				const node = imageBlockSchema.type(ctx).create({
					src,
					alt: file.name.replace(/\.[^.]+$/, ""),
				});
				view.dispatch(view.state.tr.replaceSelectionWith(node).scrollIntoView());
			});
		}
	};
	const pictureFiles = (list: FileList | null | undefined) =>
		[...(list ?? [])].filter((f) => f.type.startsWith("image/"));
	const onPaste = (event: ClipboardEvent) => {
		const files = pictureFiles(event.clipboardData?.files);
		if (!files.length || !hooks.uploadImage) return;
		event.preventDefault();
		event.stopPropagation();
		void insertPictures(files);
	};
	const onDragOver = (event: DragEvent) => {
		if (hooks.uploadImage && event.dataTransfer?.types.includes("Files")) event.preventDefault();
	};
	const onDrop = (event: DragEvent) => {
		const files = pictureFiles(event.dataTransfer?.files);
		if (!files.length || !hooks.uploadImage) return;
		event.preventDefault();
		event.stopPropagation();
		void insertPictures(files);
	};
	const stopToolbar = makeToolbarOperable(root, labels, () =>
		(root.querySelector(".ProseMirror") as HTMLElement | null)?.focus()
	);
	root.addEventListener("paste", onPaste, true);
	root.addEventListener("dragover", onDragOver, true);
	root.addEventListener("drop", onDrop, true);

	return {
		getMarkdown: () => front + builder.getMarkdown(),
		setReadonly: (value) => void builder.setReadonly(value),
		destroy: async () => {
			stopToolbar();
			root.removeEventListener("paste", onPaste, true);
			root.removeEventListener("dragover", onDragOver, true);
			root.removeEventListener("drop", onDrop, true);
			await builder.destroy();
		},
		onChange: (fn) => void listeners.push(fn),
		focus: () => (root.querySelector(".ProseMirror") as HTMLElement | null)?.focus(),
	};
}

/**
 * Crepe's fixed top bar is made of real buttons, but they act on `pointerdown` only and have no
 * names: a keyboard (Enter, Space) or a screen reader does nothing. This names every button (the
 * order is Crepe's own), tells the toolbar and its toggles apart (`aria-pressed`, `aria-expanded`),
 * and turns a keyboard activation (a `click` with no pointer, `detail` 0) into the pointerdown the
 * button listens to. Escape closes the heading list. Returns the function that undoes it.
 */
function makeToolbarOperable(
	root: HTMLElement,
	labels: EditorLabels,
	focusEditor: () => void
): () => void {
	const names = [
		labels.bold,
		labels.italic,
		labels.strikethrough,
		labels.code,
		labels.bulletList,
		labels.orderedList,
		labels.taskList,
		labels.link,
		labels.image,
		labels.table,
		labels.codeBlock,
		labels.math,
		labels.quote,
		labels.divider,
	];
	const annotate = () => {
		const bar = root.querySelector<HTMLElement>(".milkdown-top-bar");
		if (!bar) return;
		const set = (el: Element, name: string, value: string) => {
			if (el.getAttribute(name) !== value) el.setAttribute(name, value);
		};
		set(bar, "role", "toolbar");
		set(bar, "aria-label", labels.toolbar);
		bar.querySelectorAll<HTMLElement>(".top-bar-item").forEach((button, i) => {
			const name = names[i];
			if (name) {
				set(button, "aria-label", name);
				set(button, "title", name);
			}
			set(button, "aria-pressed", String(button.classList.contains("active")));
		});
		const heading = bar.querySelector<HTMLElement>(".top-bar-heading-button");
		if (heading) {
			set(heading, "aria-haspopup", "true");
			set(heading, "aria-expanded", String(!!bar.querySelector(".top-bar-heading-dropdown")));
			set(heading, "title", labels.text);
		}
	};
	annotate();
	const observer = new MutationObserver(annotate);
	observer.observe(root, {
		subtree: true,
		childList: true,
		attributes: true,
		attributeFilter: ["class"],
	});
	const press = (event: MouseEvent) => {
		if (event.detail !== 0) return;
		const button = (event.target as Element | null)?.closest<HTMLElement>(
			".milkdown-top-bar .top-bar-item, .milkdown-top-bar .top-bar-heading-button, .milkdown-top-bar .top-bar-heading-option"
		);
		if (!button) return;
		event.preventDefault();
		button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
		if (!button.classList.contains("top-bar-heading-button")) focusEditor();
	};
	const escape = (event: KeyboardEvent) => {
		if (event.key !== "Escape") return;
		const bar = root.querySelector(".milkdown-top-bar");
		if (!bar?.contains(event.target as Node) || !bar.querySelector(".top-bar-heading-dropdown")) {
			return;
		}
		event.preventDefault();
		event.stopPropagation();
		root.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
		bar.querySelector<HTMLElement>(".top-bar-heading-button")?.focus();
	};
	root.addEventListener("click", press, true);
	root.addEventListener("keydown", escape, true);
	return () => {
		observer.disconnect();
		root.removeEventListener("click", press, true);
		root.removeEventListener("keydown", escape, true);
	};
}
