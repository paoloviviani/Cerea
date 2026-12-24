<!--
	The state of a project's past-chats index, in the settings "Past chats"
	section: indexed, indexing, failed (with the friendly reason) or not
	indexed, and, for the owner, Reindex and (after a failure) Retry. Both act
	on the same knowledge base the Knowledge screen's Reindex does.

	The embedding model picker is here, on the "Search this project's past
	chats" card, whenever that box is ticked: before the first turn there is no
	index yet, and choosing a model makes it (empty) with that model; after, it
	moves the index (confirmed inline, then reindexed). Past chats are text and
	are never extracted, so there is no document reader choice here.

	Loads in `onMount`, like the other project sections, for the SSR reason.
-->
<script lang="ts">
	import { visibleInterval } from "#lib/utils/visibleInterval.ts";
	import { onMount } from "svelte";
	import { m } from "#lib/paraglide/messages.js";
	import * as s from "#lib/components/overlay/styles.ts";
	import EmbeddingModelPicker from "#lib/components/knowledge/EmbeddingModelPicker.svelte";
	import type { z } from "zod";
	import type { getPastChatsEndpoint } from "#lib/api/v3/projectContent.ts";
	import { apiV3 } from "#lib/utils/apiV3.ts";
	import { errorSentence } from "#lib/utils/apiV3Sentence.ts";
	import { projectPath } from "#lib/utils/projectsApi.ts";

	type PastChats = z.output<typeof getPastChatsEndpoint.response>;

	interface Props {
		projectId: string;
		/** The project has been shared: members may lack the index's model. */
		shared?: boolean;
		/** The "Search this project's past chats" box is ticked: the embedding model shows. */
		enabled?: boolean;
	}

	let { projectId, shared = false, enabled = true }: Props = $props();

	let index = $state<PastChats | null>(null);
	let working = $state(false);
	let failure = $state<string | null>(null);

	const root = $derived(`${projectPath(projectId)}/past-chats`);

	async function call(path: string, method: "GET" | "POST", body?: unknown) {
		failure = null;
		index = await apiV3<PastChats>(`${root}${path}`, { method, body });
	}

	/** The server's sentence; a lost sign-in says so. */
	const sentence = (err: unknown, fallback: string) =>
		errorSentence(err, fallback, () => m["projects.past_index.failed_status"]());

	onMount(async () => {
		try {
			await call("", "GET");
		} catch (err) {
			failure = sentence(err, m["projects.past_index.load_failed"]());
		}
	});

	async function run(path: string, body?: unknown) {
		if (working) return;
		working = true;
		try {
			await call(path, "POST", body);
		} catch (err) {
			failure = sentence(err, m["projects.past_index.failed_status"]());
		} finally {
			working = false;
		}
	}

	// A reindex runs behind the request: follow it until nothing is indexing.
	$effect(() => {
		if (index?.state !== "indexing" || working) return;
		return visibleInterval(() => {
			void call("", "GET").catch(() => undefined);
		}, 3000);
	});

	const label = $derived.by(() => {
		if (working) return m["projects.past_index.indexing"]();
		switch (index?.state) {
			case "indexed":
				return m["projects.past_index.indexed"]({ count: index.indexed });
			case "indexing":
				return m["projects.past_index.indexing"]();
			case "failed":
				return m["projects.past_index.failed"]({ count: index.failed });
			default:
				return m["projects.past_index.none"]();
		}
	});
</script>

{#if index || failure}
	<div class="space-y-2" data-testid="past-chats-index">
		{#if index}
			<div class="flex flex-wrap items-center gap-2 text-sm">
				<span class="font-medium text-ink">{m["projects.past_index.title"]()}</span>
				<span
					data-testid="past-chats-state"
					class="{s.PILL} {index.state === 'failed'
						? s.PILL_TONES.bad
						: index.state === 'indexed'
							? s.PILL_TONES.neutral
							: s.PILL_TONES.busy}">{label}</span
				>
				{#if index.canManage}
					{#if index.state === "failed"}
						<button
							type="button"
							class={s.SECONDARY}
							disabled={working}
							onclick={() => run("/retry")}
						>
							{m["projects.past_index.retry"]()}
						</button>
					{/if}
					<button
						type="button"
						class={s.SECONDARY}
						disabled={working || index.state === "none"}
						onclick={() => run("", {})}
					>
						{m["projects.past_index.reindex"]()}
					</button>
				{/if}
			</div>
			{#if enabled && (index.embeddingModelId || index.embeddingModelIds.length > 0 || index.defaultEmbeddingModelId)}
				<EmbeddingModelPicker
					id="past-chats-embedder"
					models={index.embeddingModelIds}
					defaultModel={index.defaultEmbeddingModelId}
					value={index.embeddingModelChosen ? (index.embeddingModelId ?? "") : ""}
					current={index.embeddingModelId}
					readonly={!index.canManage}
					disabled={working}
					confirmCount={index.indexed + index.indexing + index.failed}
					onconfirm={(choice) => run("", { embeddingModelId: choice })}
				/>
			{/if}
			{#if shared && index.embeddingModelChosen}
				<p class={s.HINT}>{m["projects.past_index.shared_model_note"]()}</p>
			{/if}
			{#if index.state === "failed" && index.error}
				<p class={s.HINT}>{index.error}</p>
			{/if}
		{/if}
		{#if failure}
			<p class={s.ERROR} role="alert">{failure}</p>
		{/if}
	</div>
{/if}
