<script lang="ts">
	import * as s from "#lib/components/overlay/styles.ts";
	import type { PageData } from "./$types";

	import { base } from "#lib/utils/base.ts";
	import { goto } from "$app/navigation";
	import { m } from "#lib/paraglide/messages.js";

	import LucideHammer from "~icons/lucide/hammer";
	import LucideImage from "~icons/lucide/image";
	import LucideSettings from "~icons/lucide/settings";
	import { useSettingsStore } from "#lib/stores/settings.ts";
	import { modelLabel, settingsModelId } from "#lib/utils/customModelEntries.ts";
	interface Props {
		data: PageData;
	}

	let { data }: Props = $props();

	const settings = useSettingsStore();

	// Local filter state for model search (hyphen/space insensitive)
	let modelFilter = $state("");
	const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ");
	let queryTokens = $derived(normalize(modelFilter).trim().split(/\s+/).filter(Boolean));

	// Filtered models list
	let filteredModels = $derived(
		data.models
			.filter((el) => !el.unlisted)
			.filter((el) => {
				const haystack = normalize(`${el.id} ${el.name ?? ""} ${el.displayName ?? ""}`);
				return queryTokens.every((q) => haystack.includes(q));
			})
	);
</script>

<div class="scrollbar-custom h-full overflow-y-auto py-12 max-sm:pt-8 md:py-24">
	<div class="mx-auto flex flex-col px-5 xl:w-240 2xl:w-5xl">
		<div class="flex items-center">
			<h1 class="text-lg font-semibold">{m["models.list.title"]()}</h1>
		</div>
		<h2 class="text-ink-faint">{m["models.list.subtitle"]()}</h2>

		<!-- Filter input -->
		<input
			type="search"
			bind:value={modelFilter}
			placeholder={m["models.list.search_placeholder"]()}
			aria-label={m["models.list.search_label"]()}
			class="mt-4 w-full rounded-3xl border border-line bg-surface px-5 py-2 text-sm
				placeholder:text-ink-faint focus:border-accent focus:outline-hidden
"
		/>

		<div class="mt-6 min-h-[50vh]">
			<div>
				{#each filteredModels as model (model.id)}
					{@const isActive = model.id === $settings.activeModel}
					<a
						href="{base}/models/{model.id}"
						aria-label={m["models.list.card_label"]({ name: model.displayName })}
						class="group flex cursor-pointer items-center gap-2 rounded-lg p-3 sm:gap-4 sm:p-4
							{isActive ? 'bg-sunken' : 'hover:bg-hover'}"
					>
						<!-- Avatar -->
						<div class="flex-shrink-0">
							{#if model.logoUrl}
								<img
									alt={model.displayName}
									class="size-8 rounded-lg border border-line-quiet bg-sunken object-cover sm:size-9"
									src={model.logoUrl}
								/>
							{:else}
								<div
									class="h-10 w-10 rounded-lg border border-line-quiet bg-hover"
									aria-hidden="true"
								></div>
							{/if}
						</div>

						<!-- Content -->
						<div class="min-w-0 flex-1">
							<div class="flex items-center gap-2">
								<h3
									class="truncate font-medium text-ink max-sm:text-xs"
									class:font-bold={isActive}
									class:dark:text-white={isActive}
								>
									{modelLabel(model)}
								</h3>
								{#if model.customBase}
									<span class="{s.PILL} {s.PILL_TONES.busy}">
										{m["models.list.custom"]()}
									</span>
								{/if}
							</div>
							<p class="truncate pr-4 text-xs text-ink-faint sm:text-sm">
								{model.description || "-"}
							</p>
						</div>

						<!-- Icons and badges -->
						<div class="flex flex-shrink-0 items-center gap-1.5">
							{#if $settings.toolsOverrides?.[settingsModelId(model)] ?? (model as { supportsTools?: boolean }).supportsTools}
								<div
									title={m["models.list.can_use_tools"]()}
									class="rounded-md bg-sunken p-1.5 text-ink-faint"
								>
									<LucideHammer class="size-3 sm:size-3.5" />
								</div>
							{/if}
							{#if $settings.multimodalOverrides?.[settingsModelId(model)] ?? model.multimodal}
								<div
									title={m["models.list.can_see_images"]()}
									class="rounded-md bg-sunken p-1.5 text-ink-faint"
								>
									<LucideImage class="size-3 sm:size-3.5" />
								</div>
							{/if}
							<button
								type="button"
								title={m["models.list.settings"]()}
								aria-label={m["models.list.settings_label"]({ name: model.displayName })}
								class="rounded-md border border-line p-1.5 text-ink-faint hover:bg-hover"
								onclick={(e) => {
									e.preventDefault();
									e.stopPropagation();
									// The card is itself a link (to the chat-with-model
									// route), so the gear stops it and navigates to the
									// model's own settings in the workspace instead.
									// A custom model is edited on its own tab.
									void goto(
										`${base}/resources?${new URLSearchParams({
											tab: model.customBase ? "custom" : "models",
											id: model.id,
										})}`
									);
								}}
							>
								<LucideSettings class="size-3 sm:size-3.5" />
							</button>
							{#if isActive}
								<span
									class="rounded-full bg-black px-2.5 py-1 text-xs font-bold text-white shadow-md dark:bg-white dark:text-black"
								>
									{m["models.list.active"]()}
								</span>
							{/if}
						</div>
					</a>
				{/each}
			</div>
		</div>
	</div>
</div>
