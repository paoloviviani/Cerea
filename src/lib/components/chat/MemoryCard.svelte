<!--
	A memory write, shown where it happened.

	This card is the reason `remember` and `forget` are not behind the
	approval gate (ADR 0075). Asking permission before each write would be the
	most frequent interruption in the product and would teach people to
	dismiss approval cards unread; showing the write afterwards, undoably,
	costs nothing when the model gets it right and is one click when it does
	not.

	So the undo is the load-bearing part, and it deliberately calls the same
	two routes the Memory screen uses rather than a special reversal endpoint:
	undoing a `remembered` deletes that row, undoing a `forgot` re-creates the
	fact from the text the update carried. That is also why the text is
	carried in full — after a `forgot` there is no row left to read it from.

	Drawn in the transcript's own idiom (the muted inline row `PlanCard`
	uses), not the workspace card language: this is a line in a conversation,
	not a panel.
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import { base } from "#lib/utils/base.ts";
	import { apiV3, ApiV3Error } from "#lib/utils/apiV3.ts";
	import { errorSentence } from "#lib/utils/apiV3Sentence.ts";
	import type { MessageMemoryUpdate } from "#lib/types/MessageUpdate.ts";
	import LucideBrain from "~icons/lucide/brain";
	import LucideFileText from "~icons/lucide/file-text";
	import LucideUndo2 from "~icons/lucide/undo-2";

	interface Props {
		update: MessageMemoryUpdate;
	}

	let { update }: Props = $props();

	// `undone` is intentionally local and not persisted. The update is the
	// historical record of what the model did on that turn, and rewriting it
	// would make the transcript disagree with itself; what the undo changes
	// is the store, which the Memory screen is the view of.
	let undone = $state(false);
	let working = $state(false);
	let failure = $state<string | null>(null);

	// A project file the assistant added or replaced: the same row of the transcript, with a link to
	// the project's files instead of a note's undo. A replaced file has no undo: the old text is gone.
	const isFile = $derived(update.action === "file_added" || update.action === "file_replaced");
	const inBase = $derived(update.scope === "knowledge_base" && Boolean(update.knowledgeBaseId));
	const filesLink = $derived(
		inBase
			? `${base}/knowledge/${update.knowledgeBaseId}`
			: update.projectId
				? `${base}/projects/${update.projectId}?tab=settings#project-level-2`
				: null
	);
	const label = $derived(
		update.action === "file_added"
			? inBase
				? m["chat.memory.file_added_to"]({ target: update.knowledgeBaseName ?? "" })
				: m["chat.memory.file_added"]()
			: update.action === "file_replaced"
				? inBase
					? m["chat.memory.file_replaced_in"]({ target: update.knowledgeBaseName ?? "" })
					: m["chat.memory.file_replaced"]()
				: update.action === "remembered"
					? m["chat.memory.remembered"]()
					: m["chat.memory.forgot"]()
	);

	async function undo() {
		working = true;
		failure = null;
		try {
			// A project note undoes through the project's own routes; the rest of
			// this is identical, which is why the card does not fork.
			// A file in a knowledge base is removed through the base's own route (its owner's).
			const project =
				update.scope === "project" && update.projectId
					? `/projects/${encodeURIComponent(update.projectId)}`
					: null;
			const root = inBase
				? `/knowledge-bases/${encodeURIComponent(update.knowledgeBaseId ?? "")}/documents`
				: project
					? `${project}/${isFile ? "files" : "memory"}`
					: "/memories";
			if (isFile || update.action === "remembered") {
				const id = (isFile ? update.documentId : update.memoryId) ?? "";
				await apiV3(`${root}/${encodeURIComponent(id)}`, { method: "DELETE" });
			} else {
				await apiV3(root, { method: "POST", body: { text: update.text } });
			}
			undone = true;
		} catch (err) {
			failure =
				err instanceof ApiV3Error
					? errorSentence(err, m["chat.memory.failed"](), (status) =>
							m["chat.memory.failed_status"]({ status })
						)
					: err instanceof Error
						? err.message
						: m["chat.memory.failed"]();
		} finally {
			working = false;
		}
	}

	// A `remembered` with no id cannot be deleted, so it offers no undo it
	// could not honour. Nothing emits one today; the guard is here because a
	// button that fails is worse than a button that is absent.
	const canUndo = $derived(
		update.action === "file_added"
			? Boolean(update.documentId && (update.projectId || update.knowledgeBaseId))
			: update.action === "forgot" || Boolean(update.memoryId)
	);
</script>

<div class="flex max-w-full min-w-0 flex-col items-start gap-0.5">
	<div class="flex max-w-full min-w-0 items-center gap-1.5 text-sm">
		{#if isFile}
			<LucideFileText class="size-3.5 shrink-0 text-ink-faint" />
		{:else}
			<LucideBrain class="size-3.5 shrink-0 text-ink-faint" />
		{/if}
		<span class="shrink-0 font-medium text-ink-muted">{label}</span>
		<span
			class="min-w-0 truncate text-ink-faint {undone ? 'line-through opacity-60' : ''}"
			title={update.text}
		>
			{update.text}
		</span>
		{#if isFile && update.source}
			<span class="min-w-0 shrink truncate text-xs text-ink-faint" title={update.source}
				>{m["chat.memory.from_source"]({ source: update.source })}</span
			>
		{/if}
		{#if isFile && filesLink && !undone}
			<a href={filesLink} class="shrink-0 text-xs text-ink-faint underline hover:text-ink"
				>{m["chat.memory.open_files"]()}</a
			>
		{/if}
		{#if undone}
			<span class="shrink-0 text-xs text-ink-faint"
				>{isFile ? m["chat.memory.removed"]() : m["chat.memory.undone"]()}</span
			>
		{:else if canUndo}
			<button
				type="button"
				class="flex shrink-0 cursor-pointer items-center gap-1 rounded-sm px-1 py-px text-xs text-ink-faint hover:text-ink disabled:opacity-50"
				onclick={undo}
				disabled={working}
			>
				<LucideUndo2 class="size-3" />
				{isFile ? m["chat.memory.remove_file"]() : m["chat.memory.undo"]()}
			</button>
		{/if}
	</div>
	{#if failure}
		<p class="text-xs text-danger">{failure}</p>
	{/if}
</div>
