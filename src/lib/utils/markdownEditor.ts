/**
 * The pane's document editor: Milkdown's Crepe (MIT) in place, never a source view. Everything here
 * is loaded on the first Edit (one lazy chunk), so a chat that never edits a document never
 * fetches it. Every Crepe feature is on (fixed top bar, selection toolbar, slash menu, lists,
 * tasks, tables, links, images, code blocks, math) except AI, which would call a model from the
 * browser. `preserveSource` keeps every block the user did not touch byte-identical.
 */
import type { Ctx } from "@milkdown/kit/ctx";

export interface EditorLabels {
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
	labels: EditorLabels
): Promise<MarkdownEditor> {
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
		defaultValue: markdown,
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
				// A picture added by hand lives in the document itself (a data: URL), never a temporary
				// address that stops working when the page closes, and nothing is sent anywhere.
				onUpload: (file: File) => readAsDataUrl(file),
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
			for (const fn of listeners) fn(md);
		});
	});
	await builder.create();
	return {
		getMarkdown: () => builder.getMarkdown(),
		setReadonly: (value) => void builder.setReadonly(value),
		destroy: async () => void (await builder.destroy()),
		onChange: (fn) => void listeners.push(fn),
		focus: () => (root.querySelector(".ProseMirror") as HTMLElement | null)?.focus(),
	};
}

const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

function readAsDataUrl(file: File): Promise<string> {
	return new Promise((resolve, reject) => {
		if (file.size > MAX_IMAGE_BYTES) {
			reject(new Error("image too large"));
			return;
		}
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result));
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(file);
	});
}
