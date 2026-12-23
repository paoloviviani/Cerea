<!--
	A workspace backed by a directory the person can see on their machine.

	One step, not two: the daemon serves whatever directory it is given, so
	the person types the absolute path (a checkout, e.g. ~/Pystino) and an
	optional title. The server refuses relative paths — they would resolve
	against whatever cwd the daemon process was born with, unguessable from
	here — and the daemon refuses paths it cannot serve. Either refusal
	arrives as the failure below, never as a row that pretends.
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import Modal from "#lib/components/Modal.svelte";
	import LucideFolder from "~icons/lucide/folder";
	import LucideTriangleAlert from "~icons/lucide/triangle-alert";
	import { createWorkspace } from "#lib/codeApi.ts";
	import FolderPathInput from "./FolderPathInput.svelte";
	import type { CodeWorkspace } from "#lib/types/CodeAgent.ts";
	import * as s from "#lib/components/overlay/styles.ts";

	interface Props {
		deviceId: string;
		onclose: () => void;
		oncreated: (workspace: CodeWorkspace) => void;
	}

	let { deviceId, onclose, oncreated }: Props = $props();

	let path = $state("");
	let title = $state("");
	let busy = $state(false);
	let failure = $state<string | null>(null);

	async function handleCreate() {
		if (!path.trim() || busy) return;
		busy = true;
		failure = null;
		try {
			const created = await createWorkspace(deviceId, {
				path: path.trim(),
				...(title.trim() ? { title: title.trim() } : {}),
			});
			oncreated(created.workspace);
			onclose();
		} catch (err) {
			failure = err instanceof Error ? err.message : m["code.workspace_dialog.could_not"]();
		} finally {
			busy = false;
		}
	}
</script>

<Modal width="max-w-md" closeButton labelledBy="workspace-title" {onclose}>
	<div class="p-6">
		<div class="mb-6 flex items-center gap-3">
			<div class={s.STRIP_TILE}>
				<LucideFolder class="size-5 text-accent" />
			</div>
			<div>
				<h2 id="workspace-title" class={s.TITLE}>{m["code.workspace_dialog.title"]()}</h2>
				<p class={s.SUBTITLE}>{m["code.workspace_dialog.subtitle"]()}</p>
			</div>
		</div>

		{#if failure}
			<div class="{s.ERROR} mb-4">
				<p class="flex items-center gap-1.5 font-medium">
					<LucideTriangleAlert class="size-4" />
					{m["code.workspace_dialog.failed"]()}
				</p>
				<p class="mt-1">{failure}</p>
			</div>
		{/if}

		<form
			onsubmit={(e) => {
				e.preventDefault();
				void handleCreate();
			}}
		>
			<label class={s.LABEL} for="workspace-path">{m["code.workspace_dialog.directory"]()}</label>
			<FolderPathInput
				id="workspace-path"
				{deviceId}
				bind:value={path}
				placeholder={m["code.workspace_dialog.directory_placeholder"]()}
				disabled={busy}
			/>
			<p class={s.HINT}>{m["code.workspace_dialog.hint"]()}</p>
			<label class="{s.LABEL} mt-4" for="workspace-name"
				>{m["code.workspace_dialog.title_label"]()}</label
			>
			<input
				id="workspace-name"
				class={s.INPUT}
				placeholder={m["code.workspace_dialog.title_placeholder"]()}
				maxlength={120}
				bind:value={title}
				disabled={busy}
			/>
			<div class="mt-4 flex justify-end gap-2">
				<button type="button" onclick={onclose} class={s.SECONDARY} disabled={busy}>
					{m["code.common.cancel"]()}
				</button>
				<button type="submit" class={s.PRIMARY} disabled={busy || !path.trim()}>
					{busy ? m["code.workspace_dialog.adding"]() : m["code.workspace_dialog.add"]()}
				</button>
			</div>
		</form>
	</div>
</Modal>
