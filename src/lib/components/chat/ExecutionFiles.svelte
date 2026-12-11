<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import LucidePaperclip from "~icons/lucide/paperclip";
	import LucideX from "~icons/lucide/x";
	import LucideLoaderCircle from "~icons/lucide/loader-circle";
	import LucideTriangleAlert from "~icons/lucide/triangle-alert";
	import { getMountsStore } from "$lib/utils/execution/mounts.svelte";
	import { listKnowledgeFiles, type KnowledgeFileRef } from "$lib/utils/execution/files";

	/**
	 * Mount knowledge documents into the execution runtime at /mnt/data, so
	 * model-written code can analyze what the person already has. The list is
	 * the knowledge bases this user can read, fetched through the app's own
	 * auth-scoped endpoints at open time; the 50 MB cap is enforced on the
	 * fetch itself (see files.ts).
	 */
	const mounts = getMountsStore();

	let open = $state(false);
	let loading = $state(false);
	let error = $state("");
	let files = $state<KnowledgeFileRef[]>([]);
	let loadedOnce = $state(false);
	let busyName = $state<string | null>(null);

	async function toggle() {
		open = !open;
		if (open && !loadedOnce) {
			loadedOnce = true;
			loading = true;
			error = "";
			try {
				files = await listKnowledgeFiles();
			} catch (err) {
				error = err instanceof Error ? err.message : m["chat.exec_files.list_failed"]();
			} finally {
				loading = false;
			}
		}
	}

	async function mount(ref: KnowledgeFileRef) {
		if (!mounts || busyName) return;
		busyName = ref.title;
		error = "";
		try {
			await mounts.addKnowledge(ref);
			open = false;
		} catch (err) {
			error = err instanceof Error ? err.message : m["chat.exec_files.load_failed"]();
		} finally {
			busyName = null;
		}
	}

	function grouped(files: KnowledgeFileRef[]): Array<[string, KnowledgeFileRef[]]> {
		const groups = new Map<string, KnowledgeFileRef[]>();
		for (const file of files) {
			const list = groups.get(file.storeName) ?? [];
			list.push(file);
			groups.set(file.storeName, list);
		}
		return [...groups.entries()];
	}
</script>

<div class="relative">
	<button
		type="button"
		class="btn rounded-md border border-line bg-raised p-1.5 text-xs text-ink-faint backdrop-blur-xs hover:bg-hover hover:text-ink"
		title={m["chat.exec_files.button_title"]()}
		aria-expanded={open}
		onclick={toggle}
	>
		{#if mounts?.busy}
			<LucideLoaderCircle class="animate-spin" />
		{:else}
			<LucidePaperclip />
		{/if}
	</button>

	{#if open}
		<div
			class="absolute top-full right-0 z-20 mt-1 w-72 rounded-lg border border-line bg-surface shadow-lg"
		>
			<div
				class="flex items-center justify-between border-b border-line px-3 py-2 text-xs font-medium text-ink-muted"
			>
				<span>{m["chat.exec_files.heading"]()}</span>
				<button
					type="button"
					class="btn rounded p-0.5 text-ink-faint hover:text-ink"
					title={m["app.close"]()}
					onclick={() => (open = false)}
				>
					<LucideX class="text-xs" />
				</button>
			</div>
			<div class="scrollbar-custom max-h-72 overflow-y-auto p-1.5">
				{#if loading}
					<div class="flex items-center justify-center gap-2 p-4 text-xs text-ink-faint">
						<LucideLoaderCircle class="animate-spin" />
						{m["chat.exec_files.loading"]()}
					</div>
				{:else if error}
					<div class="flex items-start gap-1.5 p-2 text-xs text-warn">
						<LucideTriangleAlert class="mt-0.5 shrink-0" />
						<span>{error}</span>
					</div>
				{:else if grouped(files).length === 0}
					<div class="p-3 text-xs text-ink-faint">{m["chat.exec_files.none"]()}</div>
				{:else}
					{#each grouped(files) as [storeName, group] (storeName)}
						<div class="px-2 pt-1.5 pb-0.5 text-xxs font-semibold text-ink-faint uppercase">
							{storeName}
						</div>
						{#each group as file (file.documentId)}
							<button
								type="button"
								class="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-ink-muted hover:bg-hover disabled:opacity-50"
								disabled={busyName !== null}
								onclick={() => mount(file)}
							>
								<LucidePaperclip class="shrink-0 text-ink-faint" />
								<span class="min-w-0 flex-1 truncate">{file.title}</span>
								{#if busyName === file.title}
									<LucideLoaderCircle class="shrink-0 animate-spin text-ink-faint" />
								{/if}
							</button>
						{/each}
					{/each}
				{/if}
			</div>
		</div>
	{/if}
</div>
