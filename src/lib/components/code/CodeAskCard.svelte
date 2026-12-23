<!--
	One waiting approval or question of a session, answerable where it is shown: the
	transcript's own card (`ToolApprovalCard` / `AskQuestion`) with the computer's ceiling and
	the first-turn note, answered through `codeAsks`. The inbox and a chat's session card
	both draw this, so there is one rendering and one answer path.
-->
<script lang="ts">
	import ToolApprovalCard from "#lib/components/chat/ToolApprovalCard.svelte";
	import AskQuestion from "#lib/components/chat/AskQuestion.svelte";
	import AlwaysCappedScope from "./AlwaysCappedScope.svelte";
	import FirstTurnScope from "./FirstTurnScope.svelte";
	import { ceilingOfPolicy, isCapped } from "#lib/utils/permissionRules.ts";
	import { codeDeviceList } from "#lib/stores/codeDeviceList.svelte.ts";
	import {
		answerCodePermission,
		answerCodeQuestion,
		codeAsks,
		type CodeAsk,
	} from "#lib/stores/codeAsks.svelte.ts";
	import { permissionToElicitation, questionToElicitation } from "#lib/utils/codeInboxCards.ts";

	interface Props {
		item: CodeAsk;
		/** Drawn inside another card: no box of its own. */
		flat?: boolean;
	}

	let { item, flat = false }: Props = $props();
</script>

{#if item.kind === "permission"}
	<!-- The computer's own ceiling, from its hello: no per-session read, the ceiling is per
	     computer. -->
	<AlwaysCappedScope
		capped={(tool) =>
			isCapped(
				ceilingOfPolicy(codeDeviceList.devices.find((d) => d.id === item.deviceId)?.policy),
				tool
			)}
	>
		<!-- An ask from a subagent (its session is not the root's) says its first turn asks
		     whatever the setting is. -->
		<FirstTurnScope
			deviceId={item.deviceId}
			rootId={item.rootId}
			childId={item.sessionId}
			rootMode={item.rootId
				? (codeAsks.rootModes[`${item.deviceId}:${item.rootId}`] ?? null)
				: null}
		>
			<ToolApprovalCard
				{flat}
				conversationId={item.sessionId}
				request={permissionToElicitation(item.request)}
				onanswer={(action, scope) => answerCodePermission(item, action, scope)}
			/>
		</FirstTurnScope>
	</AlwaysCappedScope>
{:else}
	<AskQuestion
		{flat}
		conversationId={item.sessionId}
		request={questionToElicitation(item.request.id, item.request.questions)}
		onanswer={(action, content) => answerCodeQuestion(item, action, content)}
	/>
{/if}
