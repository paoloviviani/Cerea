<script module lang="ts">
	import { markdownPoolReady } from "#lib/utils/markdownWorkerPool.ts";
	// Boot the worker as soon as the chat UI loads, in parallel with fetching the
	// conversation, so the first message is not rendered by a cold worker.
	void markdownPoolReady();
</script>

<script lang="ts">
	import {
		fallbackBlocks,
		findClosedFences,
		type BlockToken,
		type LinkMarks,
	} from "#lib/utils/markedLight.ts";
	import {
		acquireMarkdownClientId,
		cancelMarkdownClient,
		renderMarkdownBlocks,
	} from "#lib/utils/markdownWorkerPool.ts";
	import {
		cachedMarkdownBlocks,
		rememberMarkdownBlocks,
	} from "#lib/utils/renderedMarkdownCache.ts";
	import MarkdownBlock from "./MarkdownBlock.svelte";
	import { browser } from "$app/env";
	import { getRunsStore } from "#lib/utils/execution/runs.svelte.ts";
	import {
		areCodeFencesInertByTool,
		isCodeExecutionDisabled,
	} from "#lib/utils/execution/codeExecutionDisabled.ts";
	import { getChatToolsOn } from "#lib/utils/execution/modelTools.ts";
	import { chatRunKey } from "#lib/utils/execution/keys.ts";
	import { getMessageRunContext } from "#lib/utils/execution/messageContext.ts";

	import { onDestroy } from "svelte";
	import { updateDebouncer } from "#lib/utils/updates.ts";

	interface Props {
		content: string;
		sources?: { title?: string; link: string }[];
		loading?: boolean;
		/** Assistant-written blocks may auto-run in the execution sandbox. */
		autorun?: boolean;
		/** A document's read view: mermaid fences are drawn as diagrams. */
		diagrams?: boolean;
		/** Links to mark as not found or opened in the chat. */
		marks?: LinkMarks;
	}

	let {
		content,
		sources = [],
		loading = false,
		autorun = false,
		diagrams = false,
		marks,
	}: Props = $props();

	// Lightweight blocks used for SSR and the initial client render. Full markdown
	// rendering is deferred to the shared worker pool (or async processBlocks fallback)
	// on the client, so the heavy synchronous pipeline never runs on the server event
	// loop. See fallbackBlocks.
	let fallback = $derived(fallbackBlocks(content));
	let workerBlocks: BlockToken[] | null = $state(null);
	// A recreated instance with the same settled input starts from its earlier
	// render, not from the shorter fallback (see renderedMarkdownCache).
	let blocks = $derived(
		workerBlocks ?? (loading ? null : cachedMarkdownBlocks(content, sources, marks)) ?? fallback
	);
	// What the pending worker result was rendered for.
	let requested: {
		content: string;
		sources: typeof sources;
		loading: boolean;
		marks?: LinkMarks;
	} | null = null;

	// Stable id so the pool can coalesce this instance's successive (streaming) renders.
	const clientId = acquireMarkdownClientId();
	let latestRequestId = 0;

	function handleBlocks(result: BlockToken[], requestId: number) {
		if (requestId !== latestRequestId) return;
		workerBlocks = result;
		if (requested && !requested.loading) {
			rememberMarkdownBlocks(requested.content, requested.sources, result, requested.marks);
		}
		updateDebouncer.endRender();
	}

	const runsStore = getRunsStore();
	const messageRun = getMessageRunContext();
	// The agent transcript never executes: leave no seen-streaming marks for
	// a block that must stay inert; likewise where the tool is offered.
	const codeExecutionDisabled = isCodeExecutionDisabled();
	const toolsOn = getChatToolsOn();

	// Mark every closed fence in `content` as "seen live" right here, in the
	// same effect (so the same reactive tick) that captures `loading` for
	// this content — not in `handleBlocks`, which only fires once the async
	// pipeline above has actually tokenized it. See `findClosedFences` for
	// why that gap matters.
	function markLiveFences(): void {
		if (!loading || !runsStore || codeExecutionDisabled || areCodeFencesInertByTool(toolsOn()))
			return;
		const conversationId = messageRun?.conversationId ?? "";
		for (const fence of findClosedFences(content)) {
			runsStore.markSeenStreaming(`${conversationId}|${chatRunKey(fence.rawCode)}`);
		}
	}

	$effect(() => {
		if (!browser) return;
		updateDebouncer.startRender();
		markLiveFences();
		// A plain copy: what is passed to the worker must be cloneable.
		const plain = marks && { keys: [...marks.keys], label: marks.label };
		requested = { content, sources, loading, marks: plain };
		latestRequestId = renderMarkdownBlocks(
			clientId,
			content,
			sources,
			loading,
			handleBlocks,
			plain
		);
	});

	onDestroy(() => {
		cancelMarkdownClient(clientId);
	});
</script>

{#each blocks as block, index (loading && index === blocks.length - 1 ? `stream-${index}` : block.id)}
	<MarkdownBlock tokens={block.tokens} {loading} {autorun} {diagrams} />
{/each}
