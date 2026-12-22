<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import type { SignatureInput } from "#lib/utils/pdfEditor.ts";
	import Modal from "../../Modal.svelte";

	/** A signature as a picture: typed, drawn or from an image. It is held in this dialog only. */
	interface Props {
		onclose: (value: SignatureInput | null) => void;
	}

	let { onclose }: Props = $props();

	const tabs = ["type", "draw", "image"] as const;
	const tabLabel = {
		type: m["chat.pdf.edit.signature_type"],
		draw: m["chat.pdf.edit.signature_draw"],
		image: m["chat.pdf.edit.signature_image"],
	};
	let tab = $state<(typeof tabs)[number]>("type");
	let text = $state("");
	let strokes = $state.raw<number[][]>([]);
	let drawing = false;
	let canvas: HTMLCanvasElement | undefined = $state();
	let bitmap = $state.raw<ImageBitmap | undefined>(undefined);
	let badImage = $state(false);

	const ready = $derived(
		tab === "type" ? !!text.trim() : tab === "draw" ? strokes.length > 0 : !!bitmap
	);

	function point(event: PointerEvent): [number, number] {
		const box = (canvas as HTMLCanvasElement).getBoundingClientRect();
		return [event.clientX - box.left, event.clientY - box.top];
	}

	function paint(): void {
		const context = canvas?.getContext("2d");
		if (!context || !canvas) return;
		context.clearRect(0, 0, canvas.width, canvas.height);
		const scale = canvas.width / canvas.getBoundingClientRect().width;
		context.save();
		context.scale(scale, scale);
		context.lineWidth = 2;
		context.lineCap = context.lineJoin = "round";
		context.strokeStyle = "#000";
		for (const stroke of strokes) {
			context.beginPath();
			context.moveTo(stroke[0], stroke[1]);
			for (let i = 0; i < stroke.length; i += 2) context.lineTo(stroke[i], stroke[i + 1]);
			context.stroke();
		}
		context.restore();
	}

	function start(event: PointerEvent): void {
		if (!canvas || event.button !== 0) return;
		const box = canvas.getBoundingClientRect();
		const ratio = window.devicePixelRatio || 1;
		if (canvas.width !== Math.round(box.width * ratio)) {
			canvas.width = Math.round(box.width * ratio);
			canvas.height = Math.round(box.height * ratio);
		}
		canvas.setPointerCapture(event.pointerId);
		drawing = true;
		const [x, y] = point(event);
		strokes = [...strokes, [x, y, x, y]];
		paint();
	}

	function move(event: PointerEvent): void {
		if (!drawing) return;
		const last = strokes[strokes.length - 1];
		strokes = [...strokes.slice(0, -1), [...last, ...point(event)]];
		paint();
	}

	function clear(): void {
		strokes = [];
		paint();
	}

	async function pick(event: Event): Promise<void> {
		const file = (event.currentTarget as HTMLInputElement).files?.[0];
		badImage = false;
		bitmap = undefined;
		if (!file) return;
		try {
			bitmap = await createImageBitmap(file);
		} catch {
			badImage = true;
		}
	}

	function add(event: SubmitEvent): void {
		event.preventDefault();
		if (!ready) return;
		if (tab === "type") onclose({ kind: "text", text: text.trim() });
		else if (tab === "draw" && canvas) {
			const box = canvas.getBoundingClientRect();
			onclose({ kind: "draw", strokes, width: box.width, height: box.height, thickness: 2 });
		} else if (bitmap) onclose({ kind: "image", bitmap });
	}
</script>

<Modal
	width="max-w-md"
	labelledBy="pdf-signature-heading"
	closeOnBackdrop={false}
	onclose={() => onclose(null)}
>
	<form
		class="flex w-[90dvw] max-w-md flex-col gap-3 p-5 text-sm"
		data-testid="pdf-signature-dialog"
		onsubmit={add}
	>
		<h2 id="pdf-signature-heading" class="font-semibold text-ink">
			{m["chat.pdf.edit.signature_title"]()}
		</h2>
		<p class="text-xs text-ink-muted">{m["chat.pdf.edit.signature_note"]()}</p>
		<div class="flex gap-1" role="group" aria-label={m["chat.pdf.edit.signature_title"]()}>
			{#each tabs as option (option)}
				<button
					type="button"
					class="btn rounded-lg border border-line px-3 py-1.5 aria-pressed:bg-hover aria-pressed:font-semibold"
					aria-pressed={tab === option}
					onclick={() => (tab = option)}
				>
					{tabLabel[option]()}
				</button>
			{/each}
		</div>
		{#if tab === "type"}
			<input
				type="text"
				maxlength="60"
				bind:value={text}
				autocomplete="off"
				class="h-12 rounded-lg border border-line bg-surface px-3 [font-family:cursive] text-xl text-ink italic focus:ring-2 focus:ring-line-strong focus:outline-hidden"
				aria-label={m["chat.pdf.edit.signature_name"]()}
				placeholder={m["chat.pdf.edit.signature_name"]()}
			/>
		{:else if tab === "draw"}
			<canvas
				bind:this={canvas}
				class="h-36 w-full touch-none rounded-lg border border-line bg-white"
				aria-label={m["chat.pdf.edit.signature_pad"]()}
				data-testid="pdf-signature-pad"
				onpointerdown={start}
				onpointermove={move}
				onpointerup={() => (drawing = false)}
				onpointercancel={() => (drawing = false)}
			></canvas>
			<button
				type="button"
				class="btn self-start rounded-lg border border-line px-3 py-1"
				onclick={clear}
			>
				{m["chat.pdf.edit.signature_clear"]()}
			</button>
		{:else}
			<input
				type="file"
				accept="image/png,image/jpeg,image/webp,image/gif"
				class="text-ink"
				aria-label={m["chat.pdf.edit.signature_file"]()}
				onchange={pick}
			/>
			{#if badImage}
				<p class="text-warn" role="alert">{m["chat.pdf.edit.signature_bad_image"]()}</p>
			{/if}
		{/if}
		<div class="flex justify-end gap-2">
			<button
				type="button"
				class="btn rounded-lg border border-line px-3 py-1.5"
				onclick={() => onclose(null)}
			>
				{m["chat.pdf.edit.cancel"]()}
			</button>
			<button
				type="submit"
				class="btn rounded-lg bg-accent-solid px-3 py-1.5 font-medium text-white hover:bg-accent-solid-hover disabled:opacity-40"
				disabled={!ready}
			>
				{m["chat.pdf.edit.signature_add"]()}
			</button>
		</div>
	</form>
</Modal>
