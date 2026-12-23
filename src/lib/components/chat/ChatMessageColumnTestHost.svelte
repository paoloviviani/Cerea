<!--
	Test-only host for ChatMessageColumn's history-paging and drawn-window
	surfaces: a fixed height the column can scroll in, with the required
	composer snippet, the page-prepend path the agent view drives, and a way
	to change the conversation as the chat page does. Not imported anywhere
	but its spec.
-->
<script lang="ts">
	import ChatMessageColumn from "./ChatMessageColumn.svelte";
	import type { Message } from "#lib/types/Message.ts";

	interface Props {
		initial: Message[];
		page: Message[];
		onNearTop?: () => void;
		drawNewestOnly?: boolean;
		height?: number;
	}

	let { initial, page, onNearTop, drawNewestOnly = false, height = 320 }: Props = $props();

	// Seeded in an effect, not at declaration (reading the prop into
	// `$state` there trips `state_referenced_locally`): the host owns its
	// lifetime (one mount per test), and a live array is what the column
	// reads and the test prepends into.
	let messages = $state<Message[]>([]);
	$effect.pre(() => {
		messages = [...initial];
	});
	let column: ChatMessageColumn | undefined = $state();
	let conversationKey = $state("test-paging");

	export function messageCount(): number {
		return messages.length;
	}

	export function setConversationKey(key: string): void {
		conversationKey = key;
	}

	export function setMessages(next: Message[]): void {
		messages = next;
	}

	export function append(...more: Message[]): void {
		messages.push(...more);
	}

	export function send(...more: Message[]): void {
		column?.notifySend();
		messages.push(...more);
	}

	/** The chat page on a branch switch: it says so, then shows the other path. */
	export function switchBranch(next: Message[]): void {
		column?.notifyBranchSwitch();
		messages = next;
	}

	export function prependPage(): void {
		column?.prependWithAnchor(() => messages.unshift(...page));
	}
</script>

<div style="display: flex; flex-direction: column; height: {height}px;">
	<ChatMessageColumn
		{messages}
		onretry={() => {}}
		onScrollNearTop={onNearTop}
		{conversationKey}
		{drawNewestOnly}
		bind:this={column}
	>
		{#snippet composer()}
			<!-- i18n: literal (test fixture) -->
			<div>composer</div>
		{/snippet}
	</ChatMessageColumn>
</div>
