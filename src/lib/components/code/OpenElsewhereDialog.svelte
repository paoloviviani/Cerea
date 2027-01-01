<!--
	"This session may be open in a terminal" (ADR 0180 item 18). Where the engine locks a session
	there is nothing to choose: it has to be closed there.
-->
<script lang="ts">
	import { onDestroy } from "svelte";
	import { m } from "#lib/paraglide/messages.js";
	import Modal from "#lib/components/Modal.svelte";
	import * as s from "#lib/components/overlay/styles.ts";
	import { openElsewhere } from "#lib/stores/openElsewhere.svelte.ts";
	import { engineKey, engineLabel } from "#lib/utils/engineLabel.ts";

	const question = $derived(openElsewhere.question);
	// Left with the question open: nothing is sent.
	onDestroy(() => openElsewhere.question?.answer(false));

	function reason(agent: string): string {
		if (agent === "opencode") return m["code.elsewhere.opencode"]();
		if (agent === "goose") return m["code.elsewhere.goose"]();
		if (engineKey(agent) === "claude") return m["code.elsewhere.claude"]();
		return m["code.elsewhere.other"]({ agent: engineLabel(agent) ?? agent });
	}
</script>

{#if question}
	<Modal width="max-w-md" labelledBy="open-elsewhere-title" onclose={() => question.answer(false)}>
		<div class="p-6" data-testid="open-elsewhere">
			<h2 id="open-elsewhere-title" class={s.TITLE}>
				{question.force ? m["code.elsewhere.title"]() : m["code.elsewhere.closed"]()}
			</h2>
			{#if question.force}
				<p class="mt-2 text-sm text-ink-muted">{reason(question.agent)}</p>
			{/if}
			<div class="mt-4 flex justify-end gap-2">
				<button type="button" class={s.SECONDARY} onclick={() => question.answer(false)}>
					{question.force ? m["code.common.cancel"]() : m["code.elsewhere.ok"]()}
				</button>
				{#if question.force}
					<button type="button" class={s.PRIMARY} onclick={() => question.answer(true)}>
						{m["code.elsewhere.continue"]()}
					</button>
				{/if}
			</div>
		</div>
	</Modal>
{/if}
