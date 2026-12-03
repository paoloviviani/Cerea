<!--
	The open files of the Files pane (ADR 0135 part 4). Wide: a strip of tabs
	that scrolls sideways, each with its name, a dot while it holds unsaved
	edits, and a close button. Phone: one compact switcher showing the file
	you are in and how many are open, which opens a list of them. Closing is
	the parent's call (it asks first when there are unsaved edits).
-->
<script lang="ts" module>
	export interface TabItem {
		path: string;
		name: string;
		dirty: boolean;
	}
</script>

<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import IconClose from "~icons/carbon/close";
	import IconChevronDown from "~icons/carbon/chevron-down";

	interface Props {
		tabs: TabItem[];
		/** The path of the tab shown; null when the file tree is. */
		active: string | null;
		onselect: (path: string) => void;
		onclose: (path: string) => void;
	}

	let { tabs, active, onselect, onclose }: Props = $props();

	let menuOpen = $state(false);
	let current = $derived(tabs.find((t) => t.path === active));
	let anyDirty = $derived(tabs.some((t) => t.dirty));

	function parentFolder(path: string): string {
		const i = path.lastIndexOf("/");
		return i < 0 ? "" : path.slice(0, i);
	}
</script>

<svelte:window onkeydown={(e) => e.key === "Escape" && (menuOpen = false)} />

<div
	class="relative shrink-0 border-b border-gray-200 dark:border-gray-700"
	data-testid="file-tabs"
>
	<!-- Wide: the strip. -->
	<div
		class="scrollbar-custom hidden overflow-x-auto sm:flex"
		role="tablist"
		aria-label={m["code.tabs.label"]()}
	>
		{#each tabs as tab (tab.path)}
			<div
				class="group flex shrink-0 items-center border-r border-gray-200 text-xs dark:border-gray-700 {tab.path ===
				active
					? 'bg-gray-100 text-gray-900 dark:bg-gray-700 dark:text-white'
					: 'text-gray-600 hover:bg-gray-50 dark:text-gray-300 dark:hover:bg-gray-800'}"
				data-testid="file-tab"
				data-path={tab.path}
				data-dirty={tab.dirty ? "true" : undefined}
			>
				<button
					type="button"
					role="tab"
					aria-selected={tab.path === active}
					class="flex max-w-44 min-w-0 items-center gap-1.5 py-1.5 pr-1 pl-2.5"
					title={tab.path}
					onclick={() => onselect(tab.path)}
				>
					<span class="truncate">{tab.name}</span>
					{#if tab.dirty}
						<span
							class="size-2 shrink-0 rounded-full bg-amber-500"
							role="img"
							aria-label={m["code.tabs.unsaved"]()}
							data-testid="file-tab-dirty"
						></span>
					{/if}
				</button>
				<button
					type="button"
					class="mr-1 flex size-5 shrink-0 items-center justify-center rounded text-gray-500 hover:bg-gray-200 dark:hover:bg-gray-600"
					aria-label={m["code.tabs.close"]({ name: tab.name })}
					data-testid="file-tab-close"
					onclick={() => onclose(tab.path)}
				>
					<IconClose class="size-3" />
				</button>
			</div>
		{/each}
	</div>

	<!-- Phone: one switcher. -->
	<div class="sm:hidden">
		<button
			type="button"
			class="flex min-h-10 w-full items-center gap-2 px-3 text-left text-xs text-gray-700 dark:text-gray-200"
			aria-haspopup="listbox"
			aria-expanded={menuOpen}
			data-testid="file-tabs-switcher"
			onclick={() => (menuOpen = !menuOpen)}
		>
			<span class="min-w-0 flex-1 truncate font-medium"
				>{current ? current.name : m["code.tabs.none_shown"]()}</span
			>
			{#if anyDirty}
				<span
					class="size-2 shrink-0 rounded-full bg-amber-500"
					role="img"
					aria-label={m["code.tabs.unsaved"]()}
				></span>
			{/if}
			<span class="shrink-0 rounded-full bg-gray-200 px-1.5 text-[11px] dark:bg-gray-600"
				>{tabs.length}</span
			>
			<IconChevronDown class="size-3.5 shrink-0" />
		</button>
		{#if menuOpen}
			<button
				type="button"
				class="fixed inset-0 z-10 cursor-default"
				aria-label={m["code.tabs.menu_close"]()}
				tabindex="-1"
				onclick={() => (menuOpen = false)}
			></button>
			<ul
				class="absolute inset-x-0 top-full z-20 max-h-64 overflow-y-auto border-b border-gray-200 bg-white shadow-md dark:border-gray-700 dark:bg-gray-800"
				role="listbox"
				aria-label={m["code.tabs.label"]()}
				data-testid="file-tabs-menu"
			>
				{#each tabs as tab (tab.path)}
					<li
						class="flex items-center border-b border-gray-100 last:border-b-0 dark:border-gray-700 {tab.path ===
						active
							? 'bg-gray-100 dark:bg-gray-700'
							: ''}"
						data-testid="file-tab"
						data-path={tab.path}
						data-dirty={tab.dirty ? "true" : undefined}
					>
						<button
							type="button"
							role="option"
							aria-selected={tab.path === active}
							class="flex min-h-11 min-w-0 flex-1 flex-col justify-center px-3 text-left text-xs"
							onclick={() => {
								menuOpen = false;
								onselect(tab.path);
							}}
						>
							<span class="flex items-center gap-1.5">
								<span class="truncate font-medium">{tab.name}</span>
								{#if tab.dirty}
									<span
										class="size-2 shrink-0 rounded-full bg-amber-500"
										role="img"
										aria-label={m["code.tabs.unsaved"]()}
									></span>
								{/if}
							</span>
							{#if parentFolder(tab.path)}
								<span class="truncate text-[11px] text-gray-500">{parentFolder(tab.path)}</span>
							{/if}
						</button>
						<button
							type="button"
							class="flex size-11 shrink-0 items-center justify-center text-gray-500"
							aria-label={m["code.tabs.close"]({ name: tab.name })}
							data-testid="file-tab-close"
							onclick={() => {
								menuOpen = false;
								onclose(tab.path);
							}}
						>
							<IconClose class="size-4" />
						</button>
					</li>
				{/each}
			</ul>
		{/if}
	</div>
</div>
