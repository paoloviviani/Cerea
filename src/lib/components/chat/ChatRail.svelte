<!--
	A thin rail at the right edge of the chat, one tick per message the user
	wrote, to jump around a long one (docs/dev/long-chats.md). Placed by
	ChatMessageColumn, beside its scroller.
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import type { Message } from "#lib/types/Message.ts";
	import { untrack } from "svelte";
	import { DESKTOP_MEDIA_QUERY } from "#lib/utils/isDesktop.svelte.ts";
	import {
		RAIL_MIN_TICKS,
		answerText,
		currentTick,
		labelText,
		lastAtOrAbove,
		questionText,
		railTickMessages,
	} from "#lib/utils/scroll/chatRail.ts";

	interface Props {
		/** The whole shown path, drawn or not. */
		messages: Message[];
		/** The column's scroll container. */
		scroller: HTMLElement | undefined;
		/** The composer's measured height: the rail stays above it. */
		composerHeight?: number;
		/** Changes when what is drawn changes: the current tick is looked for again. */
		revision?: unknown;
		/** The tick whose message is still being brought in. */
		busyId?: Message["id"] | null;
		/** A message the reader jumped to: its tick is the current one. */
		currentId?: Message["id"] | null;
		/** The view follows the end: the last tick is the current one. */
		following?: boolean;
		onjump: (id: Message["id"]) => void;
	}

	let {
		messages,
		scroller,
		composerHeight = 0,
		revision,
		busyId = null,
		currentId = null,
		following = false,
		onjump,
	}: Props = $props();

	/** Phones and touch tablets have no rail, and none of its work. */
	let wide = $state(false);
	$effect(() => {
		const query = window.matchMedia(
			`${DESKTOP_MEDIA_QUERY} and (hover: hover) and (pointer: fine)`
		);
		const update = () => (wide = query.matches);
		update();
		query.addEventListener("change", update);
		return () => query.removeEventListener("change", update);
	});

	let ticks = $derived(wide ? railTickMessages(messages) : []);
	let shown = $derived(ticks.length >= RAIL_MIN_TICKS);
	let ids = $derived(ticks.map((message) => message.id));
	/** Compared by value: a new list of the same ticks is no change. */
	let idKey = $derived(ids.join(" "));

	/** The tick of the turn being read, as last looked for. */
	let found = $state(0);
	let current = $derived.by(() => {
		const jumped = currentId === null ? -1 : ids.indexOf(currentId);
		return jumped >= 0 ? jumped : Math.min(found, ticks.length - 1);
	});
	/** Where the arrow keys are; null gives the tab stop back to the current tick. */
	let focusAt = $state<number | null>(null);
	let tabStop = $derived(Math.min(focusAt ?? current, ticks.length - 1));

	let boxEl: HTMLElement | undefined = $state();
	let navEl: HTMLElement | undefined = $state();
	/** The rail's room: under the minimum (a short window, a tall composer) it is not shown. */
	let height = $state(0);
	const MIN_HEIGHT_PX = 100;
	let listEl: HTMLElement | undefined = $state();

	// --- the current tick -------------------------------------------------------

	let frame: number | undefined;
	function schedule() {
		frame ??= requestAnimationFrame(() => {
			frame = undefined;
			findCurrent();
		});
	}

	function findCurrent() {
		const container = scroller;
		if (!container || following) return;
		const drawn = container.querySelectorAll<HTMLElement>('[data-message-type="user"]');
		const top = container.getBoundingClientRect().top;
		const atEnd = container.scrollHeight - container.clientHeight - container.scrollTop < 2;
		// At the end there is nothing left to scroll up to the reading line.
		const line =
			top + (atEnd ? container.clientHeight - composerHeight : container.clientHeight / 3);
		const last = lastAtOrAbove(drawn.length, (i) => drawn[i].getBoundingClientRect().top, line);
		found = currentTick(
			ids,
			Array.from(drawn, (el) => el.dataset.messageId ?? ""),
			last
		);
	}

	$effect(() => {
		const container = scroller;
		if (!shown || !container) return;
		container.addEventListener("scroll", schedule, { passive: true });
		// The scroller's own box only: its content grows with every token.
		const observer = new ResizeObserver(schedule);
		observer.observe(container);
		return () => {
			container.removeEventListener("scroll", schedule);
			observer.disconnect();
			if (frame !== undefined) cancelAnimationFrame(frame);
			frame = undefined;
		};
	});

	$effect(() => {
		void revision;
		void idKey;
		if (!shown) return;
		// At the end it is the last one, with nothing to measure while a reply streams.
		if (following) found = untrack(() => ids.length) - 1;
		else untrack(schedule);
	});

	// A rail of many ticks scrolls in itself: keep the current one in it.
	$effect(() => {
		const tick = listEl?.children[current];
		if (!listEl || !(tick instanceof HTMLElement)) return;
		const list = listEl.getBoundingClientRect();
		const box = tick.getBoundingClientRect();
		if (box.top < list.top) listEl.scrollTop -= list.top - box.top;
		else if (box.bottom > list.bottom) listEl.scrollTop += box.bottom - list.bottom;
	});

	// --- the preview ------------------------------------------------------------

	interface Preview {
		id: Message["id"];
		index: number;
		question: string;
		answer: string;
		/** The tick's middle and the column's edges, from the rail's top. */
		middle: number;
		min: number;
		max: number;
	}
	/** Read when it opens, so that a streaming answer does not redraw the rail. */
	let preview = $state.raw<Preview | null>(null);
	let cardHeight = $state(0);
	let cardTop = $derived(
		preview
			? Math.max(preview.min, Math.min(preview.middle - cardHeight / 2, preview.max - cardHeight))
			: 0
	);

	function openPreview(index: number, button: HTMLElement) {
		const message = ticks[index];
		const column = boxEl?.parentElement?.getBoundingClientRect();
		if (!message || !navEl || !column) return;
		const nav = navEl.getBoundingClientRect();
		const box = button.getBoundingClientRect();
		preview = {
			id: message.id,
			index,
			question: questionText(message),
			answer: answerText(messages, message.id),
			middle: box.top + box.height / 2 - nav.top,
			min: column.top + 8 - nav.top,
			max: column.bottom - 8 - nav.top,
		};
	}

	// A preview of a tick that is gone (another branch or chat) closes.
	$effect(() => {
		const list = ids;
		untrack(() => {
			if (preview && list[preview.index] !== preview.id) preview = null;
		});
	});

	// --- input ------------------------------------------------------------------

	const buttonAt = (index: number) => listEl?.children[index] as HTMLElement | undefined;

	function onKeyDown(event: KeyboardEvent, index: number) {
		if (event.key === "Escape") {
			if (!preview) return;
			event.stopPropagation();
			event.preventDefault();
			preview = null;
			return;
		}
		if (event.ctrlKey || event.metaKey || event.altKey) return;
		const to = {
			ArrowUp: index - 1,
			ArrowDown: index + 1,
			Home: 0,
			End: ticks.length - 1,
		}[event.key];
		if (to === undefined) return;
		event.preventDefault();
		buttonAt(Math.max(0, Math.min(to, ticks.length - 1)))?.focus();
	}

	/** The rail is beside the scroller, not in it: the wheel over it is handed on. */
	function onWheel(event: WheelEvent) {
		preview = null;
		if (!scroller || !listEl || event.ctrlKey) return;
		if (listEl.scrollHeight > listEl.clientHeight) return;
		const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1;
		// The scroll controller has to hear of it, or it takes the move for the browser's.
		scroller.dispatchEvent(new WheelEvent("wheel", event));
		scroller.scrollBy({ top: event.deltaY * unit, behavior: "instant" });
	}

	/** Length of the line: the hovered tick, its neighbours, the one being read. */
	function lineClass(index: number): string {
		const away = preview ? Math.abs(index - preview.index) : Infinity;
		if (away === 0) return "w-5 bg-ink";
		const colour = index === current ? "bg-accent-solid" : "bg-ink-faint/80";
		if (away === 1) return `w-[15px] ${colour}`;
		if (away === 2) return `w-[11px] ${colour}`;
		return `${index === current ? "w-3.5" : "w-2"} ${colour}`;
	}
</script>

{#if shown}
	<!-- As wide as the column's content, so that the rail knows the room beside it: in a
	     narrow column the buttons stay within the 20px side padding (their hit area ends
	     where the messages start), with room to spare they are 24px wide. -->
	<div
		bind:this={boxEl}
		class="@container pointer-events-none absolute top-16 z-[5]"
		style:left="var(--scrollbar-gutter, 0px)"
		style:right="var(--scrollbar-gutter, 0px)"
		style:bottom="max(15.25rem, {composerHeight + 8}px)"
	>
		<nav
			bind:this={navEl}
			bind:clientHeight={height}
			aria-label={m["chat.rail.label"]()}
			class={[
				"relative ml-auto flex h-full w-[30px] flex-col items-end justify-center",
				height < MIN_HEIGHT_PX && "invisible",
			]}
			data-testid="chat-rail"
		>
			<!-- The left padding leaves room for the hovered line, which the overflow would cut. -->
			<div
				bind:this={listEl}
				class="flex max-h-full min-h-0 [scrollbar-width:none] flex-col items-end overflow-y-auto py-px pr-[2px] pl-2 @min-[49.5rem]:pr-[3px] @min-[49.5rem]:pl-[3px] [&::-webkit-scrollbar]:hidden"
				onwheel={onWheel}
				onfocusout={(event) => {
					if (!listEl?.contains(event.relatedTarget as Node | null)) {
						focusAt = null;
						preview = null;
					}
				}}
			>
				{#each ticks as message, index (message.id)}
					<button
						type="button"
						class="pointer-events-auto flex h-3 min-h-[3px] w-[18px] shrink cursor-pointer items-center justify-end rounded-xs focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-solid @min-[49.5rem]:w-6"
						tabindex={index === tabStop ? 0 : -1}
						aria-label={m["chat.rail.go_to"]({ question: labelText(questionText(message)) })}
						aria-current={index === current ? "true" : undefined}
						aria-busy={message.id === busyId ? "true" : undefined}
						onclick={() => onjump(message.id)}
						onpointerenter={(event) => openPreview(index, event.currentTarget)}
						onpointerleave={() => (preview = null)}
						onfocus={(event) => {
							focusAt = index;
							if (event.currentTarget.matches(":focus-visible")) {
								openPreview(index, event.currentTarget);
							}
						}}
						onkeydown={(event) => onKeyDown(event, index)}
					>
						<span
							class={[
								"pointer-events-none block h-0.5 shrink-0 rounded-full transition-[width,background-color] duration-150 motion-reduce:transition-none",
								lineClass(index),
								message.id === busyId && "motion-safe:animate-pulse",
							]}
						></span>
					</button>
				{/each}
			</div>
			{#if preview}
				<!-- The button's label already says what a screen reader needs. -->
				<div
					aria-hidden="true"
					class="absolute right-8 w-[300px] rounded-md border border-line bg-raised p-3 text-left text-xs shadow-md"
					style:top="{cardTop}px"
					bind:offsetHeight={cardHeight}
					data-testid="chat-rail-preview"
				>
					<p class="line-clamp-3 font-semibold break-words text-ink">{preview.question}</p>
					{#if preview.answer}
						<p class="mt-1.5 line-clamp-3 break-words text-ink-muted">{preview.answer}</p>
					{/if}
				</div>
			{/if}
		</nav>
	</div>
{/if}
