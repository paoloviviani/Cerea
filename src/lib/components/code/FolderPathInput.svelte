<!--
	The path of a folder on a paired computer, completed by that computer as it
	is typed. With the field empty it offers where to start. A folder marked
	`leadsToRoot` is one on the way to the folders the computer allows: choosing
	it carries on inside it. Older galopin never marks one.
-->
<script lang="ts">
	import { onDestroy, tick } from "svelte";
	import { m } from "#lib/paraglide/messages.js";
	import LucideFolder from "~icons/lucide/folder";
	import LucideChevronRight from "~icons/lucide/chevron-right";
	import { suggestWorkspaceDirectories } from "#lib/codeApi.ts";
	import { codeDeviceList } from "#lib/stores/codeDeviceList.svelte.ts";
	import type { CodeDirectory } from "#lib/types/CodeAgent.ts";
	import * as s from "#lib/components/overlay/styles.ts";

	interface Props {
		id: string;
		deviceId: string;
		value: string;
		placeholder: string;
		disabled?: boolean;
		/** False when there is no computer to ask. */
		available?: boolean;
		style?: string;
	}

	let {
		id,
		deviceId,
		value = $bindable(),
		placeholder,
		disabled = false,
		available = true,
		style,
	}: Props = $props();

	const listId = $derived(`${id}-listbox`);
	const allowedId = $derived(`${id}-allowed`);
	const allowed = $derived(
		codeDeviceList.devices.find((d) => d.id === deviceId)?.policy?.workspaceRoots ?? []
	);

	let input = $state<HTMLInputElement>();
	let list = $state<HTMLDivElement>();
	let suggestions = $state<CodeDirectory[]>([]);
	let open = $state(false);
	let active = $state(-1);
	let timer: ReturnType<typeof setTimeout> | undefined;
	// What `suggestions` answer, and the one lookup whose answer still counts.
	let listFor: string | null = null;
	let pending: { key: string; arrowed: boolean } | null = null;
	const DEBOUNCE_MS = 250;

	const asPrefix = (text: string) => (text.trim() ? text : "");
	const keyOf = (device: string, prefix: string) => `${device}\n${prefix}`;
	const currentKey = () => keyOf(deviceId, asPrefix(value));

	function close() {
		open = false;
		active = -1;
	}

	function cancel() {
		clearTimeout(timer);
		pending = null;
	}

	// Debounced: only the last keystroke's lookup is still waiting when it fires.
	function schedule() {
		cancel();
		active = -1;
		if (!available) return clear();
		timer = setTimeout(() => void lookUp(asPrefix(value)), DEBOUNCE_MS);
	}

	function clear() {
		suggestions = [];
		listFor = null;
		close();
	}

	async function lookUp(prefix: string) {
		if (!available) return;
		const device = deviceId;
		const mine = { key: keyOf(device, prefix), arrowed: false };
		pending = mine;
		// A later lookup, typing or Escape replaces `pending`; a change of
		// computer only changes the key.
		const stale = () => pending !== mine || currentKey() !== mine.key;
		try {
			const { directories } = await suggestWorkspaceDirectories(device, prefix);
			if (stale()) return;
			pending = null;
			// An older galopin can name one folder twice.
			const found = directories.filter(
				(dir, i) => directories.findIndex((d) => d.path === dir.path) === i
			);
			// The same text answered again keeps the highlight where it was.
			const kept = listFor === mine.key ? suggestions[active]?.path : undefined;
			suggestions = found;
			listFor = mine.key;
			active = found.findIndex((d) => d.path === kept);
			open = found.length > 0 && document.activeElement === input;
		} catch {
			// Completion is a help, not the form's validation: a failed lookup just
			// leaves the list empty.
			if (stale()) return;
			pending = null;
			clear();
		}
	}

	function choose(dir: CodeDirectory) {
		cancel();
		clear();
		if (dir.leadsToRoot) {
			value = `${dir.path}/`;
			input?.focus();
			void lookUp(value);
		} else {
			value = dir.path;
		}
	}

	async function move(step: 1 | -1) {
		// The arrows only act on the list of the text in the field: for any other
		// text they ask for its list first.
		if (listFor !== currentKey() || suggestions.length === 0) {
			if (pending?.key !== currentKey()) {
				clearTimeout(timer);
				void lookUp(asPrefix(value));
			}
			if (pending) pending.arrowed = true;
			return;
		}
		if (!open) open = true;
		const last = suggestions.length - 1;
		active = step === 1 ? (active >= last ? 0 : active + 1) : active <= 0 ? last : active - 1;
		await tick();
		list?.children[active]?.scrollIntoView({ block: "nearest" });
	}

	function onkeydown(event: KeyboardEvent) {
		if (event.isComposing) return;
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			void move(event.key === "ArrowDown" ? 1 : -1);
		} else if (event.key === "Enter") {
			if (pending?.arrowed) {
				// The list they reached for is not there yet: not the form's Enter.
				event.preventDefault();
			} else if (open && suggestions[active]) {
				event.preventDefault();
				choose(suggestions[active]);
			} else {
				close();
			}
		} else if (event.key === "Escape") {
			cancel();
			if (!open) return;
			event.preventDefault();
			event.stopPropagation();
			close();
		}
	}

	onDestroy(() => clearTimeout(timer));
</script>

<!-- Above the field, so that the open list does not cover it. -->
{#if allowed.length > 0}
	<p id={allowedId} class="{s.HINT} mb-1.5 break-words" data-testid="allowed-folders">
		{m["code.workspace_dialog.allowed_folders"]({ folders: allowed.join(", ") })}
	</p>
{/if}
<div class="relative">
	<!-- data-owns-escape: a dialog around this leaves Escape to the open list. -->
	<input
		{id}
		class={s.INPUT}
		{style}
		{placeholder}
		maxlength={1024}
		autocomplete="off"
		role="combobox"
		aria-autocomplete="list"
		aria-expanded={open}
		aria-controls={listId}
		aria-activedescendant={open && active >= 0 ? `${listId}-${active}` : undefined}
		data-owns-escape={open ? "" : undefined}
		aria-describedby={allowed.length > 0 ? allowedId : undefined}
		bind:this={input}
		bind:value
		oninput={schedule}
		onfocus={() => {
			if (suggestions.length > 0) open = true;
			else if (!value.trim()) void lookUp("");
		}}
		onblur={close}
		{onkeydown}
		{disabled}
	/>
	{#if open}
		<div
			id={listId}
			bind:this={list}
			role="listbox"
			aria-label={m["code.workspace_dialog.matching"]()}
			tabindex="-1"
			onmousedown={(e) => e.preventDefault()}
			class="absolute z-20 mt-1 scrollbar-custom max-h-48 w-full overflow-y-auto rounded-lg border border-line bg-surface py-1 text-sm shadow-lg"
		>
			{#each suggestions as dir, index (dir.path)}
				<button
					type="button"
					id="{listId}-{index}"
					role="option"
					tabindex="-1"
					aria-selected={index === active}
					class="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-ink hover:bg-hover focus:outline-hidden {index ===
					active
						? 'bg-hover'
						: ''}"
					onclick={() => choose(dir)}
				>
					<LucideFolder class="size-3.5 shrink-0 text-ink-faint" />
					<!-- Wrapped, not cut: the end of a path is the part that tells folders apart. -->
					<span class="min-w-0 flex-1 [overflow-wrap:anywhere]">{dir.path}</span>
					{#if dir.isGitRepo}
						<!-- i18n: literal (the git command) -->
						<span class="shrink-0 text-xs text-ink-faint">git</span>
					{/if}
					{#if dir.leadsToRoot}
						<LucideChevronRight class="size-3.5 shrink-0 text-ink-faint" />
						<span class="sr-only">{m["code.workspace_dialog.leads_to_allowed"]()}</span>
					{/if}
				</button>
			{/each}
		</div>
	{/if}
</div>
