<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import {
		DRAW_THICKNESSES,
		HIGHLIGHT_COLORS,
		INK_COLORS,
		TEXT_SIZES,
		type PdfEditState,
		type PdfTool,
		type PdfToolSettings,
	} from "#lib/utils/pdfEditor.ts";
	import LucideMousePointer from "~icons/lucide/mouse-pointer-2";
	import LucideHighlighter from "~icons/lucide/highlighter";
	import LucideType from "~icons/lucide/type";
	import LucidePen from "~icons/lucide/pen-line";
	import LucideImage from "~icons/lucide/image";
	import LucideComment from "~icons/lucide/message-square";
	import LucideSignature from "~icons/lucide/signature";
	import LucideUndo from "~icons/lucide/undo-2";
	import LucideRedo from "~icons/lucide/redo-2";
	import LucideTrash from "~icons/lucide/trash-2";

	interface Props {
		editState: PdfEditState;
		settings: PdfToolSettings;
		saving: boolean;
		ontool: (tool: PdfTool) => void;
		onimage: () => void;
		onsignature: () => void;
		oncomment: () => void;
		onsettings: (settings: PdfToolSettings) => void;
		onundo: () => void;
		onredo: () => void;
		ondelete: () => void;
		onsave: () => void;
		onstop: () => void;
	}

	let {
		editState,
		settings,
		saving,
		ontool,
		onimage,
		onsignature,
		oncomment,
		onsettings,
		onundo,
		onredo,
		ondelete,
		onsave,
		onstop,
	}: Props = $props();

	const button =
		"flex size-9 flex-none items-center justify-center rounded-md hover:bg-hover hover:text-ink disabled:opacity-40 disabled:hover:bg-transparent aria-pressed:bg-hover aria-pressed:text-ink";
	const colorName = (name: string) =>
		({
			yellow: m["chat.pdf.edit.color_yellow"],
			green: m["chat.pdf.edit.color_green"],
			blue: m["chat.pdf.edit.color_blue"],
			pink: m["chat.pdf.edit.color_pink"],
			red: m["chat.pdf.edit.color_red"],
			black: m["chat.pdf.edit.color_black"],
		})[name as "yellow"]();
	const set = (change: Partial<PdfToolSettings>) => onsettings({ ...settings, ...change });

	/** A press keeps the focus and the selected text where they are. */
	const keep = (event: Event) => event.preventDefault();

	const tools = [
		{ id: "select", label: m["chat.pdf.edit.tool_select"], icon: LucideMousePointer },
		{ id: "highlight", label: m["chat.pdf.edit.tool_highlight"], icon: LucideHighlighter },
		{ id: "text", label: m["chat.pdf.edit.tool_text"], icon: LucideType },
		{ id: "draw", label: m["chat.pdf.edit.tool_draw"], icon: LucidePen },
	] as const;
</script>

{#snippet swatches(
	colors: readonly { name: string; value: string }[],
	current: string,
	pick: (value: string) => void
)}
	<span
		class="flex flex-none items-center gap-1"
		role="group"
		aria-label={m["chat.pdf.edit.color"]()}
	>
		{#each colors as color (color.name)}
			<button
				type="button"
				class="flex size-8 items-center justify-center rounded-full border-2 border-transparent disabled:opacity-40 aria-pressed:border-ink"
				disabled={saving}
				aria-pressed={current === color.value}
				aria-label={colorName(color.name)}
				title={colorName(color.name)}
				onpointerdown={keep}
				onclick={() => pick(color.value)}
			>
				<span class="size-5 rounded-full border border-line-strong" style="background:{color.value}"
				></span>
			</button>
		{/each}
	</span>
{/snippet}

<div class="flex-none border-b border-line text-xs text-ink-faint">
	<div
		class="flex flex-wrap items-center gap-0.5 px-1.5 py-1"
		role="toolbar"
		aria-label={m["chat.pdf.edit.toolbar"]()}
		data-testid="pdf-edit-bar"
	>
		{#each tools as tool (tool.id)}
			<button
				type="button"
				class={button}
				disabled={saving}
				aria-pressed={editState.tool === tool.id}
				aria-label={tool.label()}
				title={tool.label()}
				onpointerdown={keep}
				onclick={() => ontool(tool.id)}
			>
				<tool.icon class="size-4" />
			</button>
		{/each}
		<button
			type="button"
			class={button}
			disabled={saving}
			aria-pressed={editState.tool === "image"}
			aria-label={m["chat.pdf.edit.tool_image"]()}
			title={m["chat.pdf.edit.tool_image"]()}
			onpointerdown={keep}
			onclick={onimage}
		>
			<LucideImage class="size-4" />
		</button>
		<button
			type="button"
			class={button}
			disabled={saving}
			aria-label={m["chat.pdf.edit.tool_comment"]()}
			title={m["chat.pdf.edit.tool_comment"]()}
			onpointerdown={keep}
			onclick={oncomment}
		>
			<LucideComment class="size-4" />
		</button>
		<button
			type="button"
			class={button}
			disabled={saving}
			aria-pressed={editState.tool === "signature"}
			aria-label={m["chat.pdf.edit.tool_signature"]()}
			title={m["chat.pdf.edit.tool_signature"]()}
			onpointerdown={keep}
			onclick={onsignature}
		>
			<LucideSignature class="size-4" />
		</button>
		<!-- One group, so that a narrow pane wraps the three together. -->
		<span class="flex flex-none items-center gap-0.5">
			<span class="mx-1 h-5 w-px flex-none bg-line" aria-hidden="true"></span>
			<button
				type="button"
				class={button}
				disabled={saving || !editState.canUndo}
				aria-label={m["chat.pdf.edit.undo"]()}
				title={m["chat.pdf.edit.undo"]()}
				onpointerdown={keep}
				onclick={onundo}
			>
				<LucideUndo class="size-4" />
			</button>
			<button
				type="button"
				class={button}
				disabled={saving || !editState.canRedo}
				aria-label={m["chat.pdf.edit.redo"]()}
				title={m["chat.pdf.edit.redo"]()}
				onpointerdown={keep}
				onclick={onredo}
			>
				<LucideRedo class="size-4" />
			</button>
			<button
				type="button"
				class={button}
				disabled={saving || !editState.hasSelected}
				aria-label={m["chat.pdf.edit.delete_selected"]()}
				title={m["chat.pdf.edit.delete_selected"]()}
				onpointerdown={keep}
				onclick={ondelete}
			>
				<LucideTrash class="size-4" />
			</button>
		</span>
		<span class="ml-auto flex flex-none items-center gap-1">
			<button
				type="button"
				class="btn rounded-lg border border-line bg-surface px-2.5 py-1.5 font-medium text-ink hover:bg-hover"
				onclick={onstop}
			>
				{m["chat.pdf.edit.stop"]()}
			</button>
			<button
				type="button"
				class="btn rounded-lg bg-accent-solid px-3 py-1.5 font-semibold text-white hover:bg-accent-solid-hover disabled:cursor-not-allowed disabled:opacity-50"
				disabled={!editState.dirty || saving}
				onpointerdown={keep}
				onclick={onsave}
				data-testid="pdf-save"
			>
				<!-- Both labels hold the width: a button that grew could wrap the bar. -->
				<span class="grid justify-items-center">
					<span
						class="col-start-1 row-start-1 {saving ? 'invisible' : ''}"
						aria-hidden={saving ? "true" : undefined}>{m["chat.pdf.edit.save"]()}</span
					>
					<span
						class="col-start-1 row-start-1 {saving ? '' : 'invisible'}"
						aria-hidden={saving ? undefined : "true"}>{m["chat.pdf.edit.saving"]()}</span
					>
				</span>
			</button>
		</span>
	</div>
	<!-- Always here and one line high, whatever the tool: pdf.js changes the tool by itself, and
	     the page must not move. -->
	<div class="flex h-10 flex-nowrap items-center gap-2 overflow-hidden px-2 py-1">
		<div
			class="flex flex-none items-center gap-2"
			role="group"
			aria-label={m["chat.pdf.edit.options"]()}
		>
			{#if editState.tool === "highlight"}
				{@render swatches(HIGHLIGHT_COLORS, settings.highlightColor, (value) =>
					set({ highlightColor: value })
				)}
			{:else if editState.tool === "text"}
				{@render swatches(INK_COLORS, settings.textColor, (value) => set({ textColor: value }))}
				<label class="flex items-center gap-1">
					<span class="@max-md:sr-only">{m["chat.pdf.edit.size"]()}</span>
					<select
						class="h-8 rounded-md border border-line bg-surface px-1 text-ink"
						value={settings.textSize}
						disabled={saving}
						onchange={(event) => set({ textSize: Number(event.currentTarget.value) })}
					>
						{#each TEXT_SIZES as size (size)}<option value={size}>{size}</option>{/each}
					</select>
				</label>
			{:else if editState.tool === "draw"}
				{@render swatches(INK_COLORS, settings.drawColor, (value) => set({ drawColor: value }))}
				<label class="flex items-center gap-1">
					<span class="@max-md:sr-only">{m["chat.pdf.edit.thickness"]()}</span>
					<select
						class="h-8 rounded-md border border-line bg-surface px-1 text-ink"
						value={settings.drawThickness}
						disabled={saving}
						onchange={(event) => set({ drawThickness: Number(event.currentTarget.value) })}
					>
						{#each DRAW_THICKNESSES as size (size)}<option value={size}>{size}</option>{/each}
					</select>
				</label>
			{/if}
		</div>
		{#if editState.dirty}
			<span class="ml-auto min-w-0 truncate text-ink-muted" data-testid="pdf-unsaved">
				{m["chat.pdf.edit.unsaved"]()}
			</span>
		{/if}
	</div>
</div>
