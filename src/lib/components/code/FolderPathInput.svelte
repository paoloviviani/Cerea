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
	const allowed = $derived(
		codeDeviceList.devices.find((d) => d.id === deviceId)?.policy?.workspaceRoots ?? []
	);

	let input = $state<HTMLInputElement>();
	let list = $state<HTMLDivElement>();
	let suggestions = $state<CodeDirectory[]>([]);
	let open = $state(false);
	let active = $state(-1);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const DEBOUNCE_MS = 250;

	const asPrefix = (text: string) => (text.trim() ? text : "");

	function close() {
		open = false;
		active = -1;
	}

	// Debounced: only the last keystroke's lookup is still pending when it fires.
	function schedule() {
		clearTimeout(timer);
		active = -1;
		if (!available) return clear();
		timer = setTimeout(() => void lookUp(asPrefix(value)), DEBOUNCE_MS);
	}

	function clear() {
		suggestions = [];
		close();
	}

	async function lookUp(prefix: string) {
		if (!available) return;
		const device = deviceId;
		// The field may have moved on while this was in flight.
		const stale = () => asPrefix(value) !== prefix || deviceId !== device;
		try {
			const { directories } = await suggestWorkspaceDirectories(device, prefix);
			if (stale()) return;
			suggestions = directories;
			active = -1;
			open = directories.length > 0 && document.activeElement === input;
		} catch {
			// Completion is a help, not the form's validation: a failed lookup just
			// leaves the list empty.
			if (!stale()) clear();
		}
	}

	function choose(dir: CodeDirectory) {
		clearTimeout(timer);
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
		if (!open) {
			if (suggestions.length === 0) return void lookUp(asPrefix(value));
			open = true;
		}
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
			if (open && suggestions[active]) {
				event.preventDefault();
				choose(suggestions[active]);
			} else {
				close();
			}
		} else if (event.key === "Escape" && open) {
			event.preventDefault();
			event.stopPropagation();
			close();
		}
	}

	onDestroy(() => clearTimeout(timer));
</script>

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
					onpointerdown={(e) => e.preventDefault()}
					onclick={() => choose(dir)}
				>
					<LucideFolder class="size-3.5 shrink-0 text-ink-faint" />
					<span class="min-w-0 flex-1 truncate">{dir.path}</span>
					{#if dir.isGitRepo}
						<!-- i18n: literal (the git command) -->
						<span class="shrink-0 text-xs text-ink-faint">git</span>
					{/if}
					{#if dir.leadsToRoot}
						<LucideChevronRight class="size-3.5 shrink-0 text-ink-faint" />
					{/if}
				</button>
			{/each}
		</div>
	{/if}
</div>
{#if allowed.length > 0}
	<p class="{s.HINT} break-words" data-testid="allowed-folders">
		{m["code.workspace_dialog.allowed_folders"]({ folders: allowed.join(", ") })}
	</p>
{/if}
