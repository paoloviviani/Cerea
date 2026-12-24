<!--
	An agent rename, one field.

	The daemon's `updateAgent` name is the whole operation, so the tree
	redraws from the daemon's next listing — never from the string that was
	typed. An empty field submits nothing. Mirrors WorkspaceRenameDialog's
	shape (same Modal idiom, same busy/failure states) because the two
	dialogs are the same gesture on different rows.
-->
<script lang="ts">
	import { onDestroy } from "svelte";
	import { m } from "#lib/paraglide/messages.js";
	import Modal from "#lib/components/Modal.svelte";
	import LucideCodeXml from "~icons/lucide/code-xml";
	import LucideTriangleAlert from "~icons/lucide/triangle-alert";
	import { renameAgent } from "#lib/codeApi.ts";
	import type { CodeAgentSession } from "#lib/types/CodeAgent.ts";
	import * as s from "#lib/components/overlay/styles.ts";

	interface Props {
		deviceId: string;
		agent: CodeAgentSession;
		onclose: () => void;
		/** Fired only after the daemon answered; the caller redraws from it.
		 * Names the computer: the dialog may have been dismissed meanwhile. */
		onrenamed: (deviceId: string) => void;
	}

	let { deviceId, agent, onclose, onrenamed }: Props = $props();

	// The prefill is the name at open time, on purpose: the dialog mounts
	// fresh per open ({#if} above), so the initial value is the right one —
	// a rename that races a tree reload should not rewrite the field under
	// the person typing.
	// svelte-ignore state_referenced_locally
	let name = $state(agent.title);
	let busy = $state(false);
	let failure = $state<string | null>(null);

	// Dismissed while the answer was on its way: the caller may show another
	// dialog by then, and closing would take that one down.
	let gone = false;
	onDestroy(() => (gone = true));

	async function handleRename() {
		const next = name.trim();
		if (!next || busy) return;
		busy = true;
		failure = null;
		try {
			const renamedOn = deviceId;
			await renameAgent(renamedOn, agent.id, next);
			onrenamed(renamedOn);
			if (!gone) onclose();
		} catch (err) {
			failure = err instanceof Error ? err.message : m["code.agent_rename.could_not"]();
		} finally {
			busy = false;
		}
	}
</script>

<Modal width="max-w-md" closeButton labelledBy="agent-rename-title" {onclose}>
	<div class="p-6">
		<div class="mb-6 flex items-center gap-3">
			<div class={s.STRIP_TILE}>
				<LucideCodeXml class="size-5 text-accent" />
			</div>
			<div>
				<h2 id="agent-rename-title" class={s.TITLE}>{m["code.agent_rename.title"]()}</h2>
				<p class={s.SUBTITLE}>{agent.title}</p>
			</div>
		</div>

		{#if failure}
			<div class="{s.ERROR} mb-4">
				<p class="flex items-center gap-1.5 font-medium">
					<LucideTriangleAlert class="size-4" />
					{m["code.agent_rename.failed"]()}
				</p>
				<p class="mt-1">{failure}</p>
			</div>
		{/if}

		<form
			onsubmit={(e) => {
				e.preventDefault();
				void handleRename();
			}}
		>
			<label class={s.LABEL} for="agent-rename-name">{m["code.agent_rename.name"]()}</label>
			<input
				id="agent-rename-name"
				class={s.INPUT}
				placeholder={m["code.agent_rename.placeholder"]()}
				maxlength={120}
				bind:value={name}
				disabled={busy}
			/>
			<p class={s.HINT}>{m["code.agent_rename.hint"]()}</p>
			<div class="mt-4 flex justify-end gap-2">
				<button type="button" onclick={onclose} class={s.SECONDARY} disabled={busy}>
					{m["code.common.cancel"]()}
				</button>
				<button type="submit" class={s.PRIMARY} disabled={busy || !name.trim()}>
					{busy ? m["code.agent_rename.renaming"]() : m["code.agent_rename.rename"]()}
				</button>
			</div>
		</form>
	</div>
</Modal>
