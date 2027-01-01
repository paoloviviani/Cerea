<!--
	The machine-policy controls of the Pair-a-machine dialog (ADR 0180): what to install and
	configure, and under Advanced the billing group, "Force Pystino models", workspace folders and
	hidden files. `FLAG_CONTROLS` names each exposed enroll flag's control; `enrollFlags.spec.ts`
	keeps the two in step. Everything else (terminals, the command shell, agent tools, background
	subagents, a project's own setup) is turned on by pairing and has no choice here.

	A default emits no flag (`codeEnrollPolicy.ts`), except the engine and billing. Advanced is
	collapsed until opened but never hides a choice: the printed command carries every
	non-default value, and the summary counts them.
-->
<script lang="ts">
	import * as s from "#lib/components/overlay/styles.ts";
	import { m } from "#lib/paraglide/messages.js";
	import Rich from "#lib/i18n/Rich.svelte";
	import LucideX from "~icons/lucide/x";
	import {
		advancedChangedCount,
		type BillingGroup,
		type EnrollPolicyChoices,
	} from "#lib/codeEnrollPolicy.ts";

	interface Props {
		choices: EnrollPolicyChoices;
		/** Whether the opencode install line is part of the command. */
		installOpencode: boolean;
		/** The command runs in the Docker image: it carries opencode only, so there is nothing
		 * to choose to install. */
		docker?: boolean;
		/** Empty while loading, when there is nothing to choose and when they could not be read. */
		groups?: BillingGroup[];
		/** The administrator allows models outside Pystino: "Force Pystino models" can be
		 * unticked. */
		ownModels?: boolean;
	}

	let {
		choices = $bindable(),
		installOpencode = $bindable(),
		docker = false,
		groups = [],
		ownModels = true,
	}: Props = $props();

	/** The "Install and configure" entry: the engine, or "opencode is already here". */
	const install = $derived(
		choices.engine !== "opencode" ? choices.engine : installOpencode ? "opencode" : "none"
	);
	function chooseInstall(value: string) {
		choices.engine = value === "auto" || value === "goose" || value === "vibe" ? value : "opencode";
		installOpencode = value === "opencode";
	}

	// The default first; `""` is it, printed as --default-group.
	const defaultGroup = $derived(groups.find((group) => group.isDefault));
	const otherGroups = $derived(groups.filter((group) => !group.isDefault));

	// A group chosen outside Advanced, because it had to be, is not an Advanced change.
	let advancedCount = $derived(
		advancedChangedCount(choices) - (groups.length > 1 && !defaultGroup && choices.group ? 1 : 0)
	);

	const FIELD =
		"rounded-lg border border-line bg-surface px-2 py-1 text-xs text-ink focus:border-accent focus:outline-hidden";
	const SMALL_BTN =
		"rounded-lg border border-line px-2 py-0.5 text-xs font-medium text-ink-muted hover:bg-sunken";
</script>

{#snippet plainCode(text: string)}<code class="font-mono">{text}</code>{/snippet}

<!-- Outside Advanced when there is no default group: a choice is then required. -->
{#snippet groupSelector()}
	<label class="mb-3 flex flex-col gap-1 text-xs text-ink-muted">
		<span class="font-medium text-ink">{m["code.enroll.group_label"]()}</span>
		<select class="{FIELD} w-full sm:w-72" data-testid="enroll-group" bind:value={choices.group}>
			{#if defaultGroup}
				<option value="">{m["code.enroll.group_default_named"]({ name: defaultGroup.id })}</option>
			{:else}
				<option value="" disabled>{m["code.enroll.group_choose"]()}</option>
			{/if}
			{#each otherGroups as group (group.id)}
				<option value={group.id}>{group.id}</option>
			{/each}
		</select>
		<span><Rich parts={m["code.enroll.group_text"].parts()} tags={{ code: plainCode }} /></span>
	</label>
{/snippet}

<!-- A repeatable list: one text field per entry, Add and Remove. -->
{#snippet listField(
	testid: string,
	label: string,
	text: string,
	values: string[],
	placeholder: string,
	add: () => void,
	remove: (index: number) => void
)}
	<div class="mb-3 text-xs text-ink-muted" data-testid={testid}>
		<p><span class="font-medium text-ink">{label}</span> {text}</p>
		{#each values as _, index (index)}
			<div class="mt-1 flex items-center gap-1.5">
				<input
					class="{FIELD} min-w-0 flex-1 font-mono"
					{placeholder}
					aria-label={m["code.enroll.list_item"]({ label, index: index + 1 })}
					bind:value={values[index]}
				/>
				<button
					type="button"
					class="flex size-6 items-center justify-center rounded-lg text-ink-muted hover:bg-sunken"
					aria-label={m["code.enroll.list_remove"]({
						label: label.toLowerCase(),
						index: index + 1,
					})}
					onclick={() => remove(index)}><LucideX class="size-3.5" /></button
				>
			</div>
		{/each}
		<button type="button" class="{SMALL_BTN} mt-1.5" onclick={add}>{m["code.enroll.add"]()}</button>
	</div>
{/snippet}

<div data-testid="enroll-policy">
	<p class="mb-2 text-xs font-medium text-ink">{m["code.enroll.title"]()}</p>

	{#if !docker}
		<label class="mb-3 flex flex-col gap-1 text-xs text-ink-muted">
			<span class="font-medium text-ink">{m["code.enroll.install_label"]()}</span>
			<select
				class="{FIELD} w-full sm:w-72"
				data-testid="enroll-install"
				value={install}
				onchange={(event) => chooseInstall(event.currentTarget.value)}
			>
				<option value="auto">{m["code.enroll.engine_auto"]()}</option>
				<option value="opencode">{m["code.enroll.engine_opencode"]()}</option>
				<option value="vibe">{m["code.enroll.engine_vibe"]()}</option>
				<option value="goose">{m["code.enroll.engine_goose"]()}</option>
				<option value="none">{m["code.enroll.install_none"]()}</option>
			</select>
			<span>
				{install === "auto"
					? m["code.enroll.install_auto_text"]()
					: m["code.enroll.install_text"]()}
			</span>
		</label>
	{/if}

	{#if groups.length > 1 && !defaultGroup}
		{@render groupSelector()}
	{/if}

	<details class="mb-3 rounded-lg border border-line p-3" data-testid="enroll-advanced">
		<summary class="cursor-pointer text-xs font-medium text-ink">
			{m["code.enroll.advanced"]()}
			{#if advancedCount > 0}
				<span class="ml-1 {s.PILL} {s.PILL_TONES.busy}" data-testid="enroll-advanced-count">
					{m["code.enroll.advanced_changed"]({ count: advancedCount })}
				</span>
			{/if}
		</summary>
		<div class="mt-3">
			{#if groups.length > 1 && defaultGroup}
				{@render groupSelector()}
			{/if}
			<!-- goose has no providers of its own to keep. -->
			{#if choices.engine !== "goose"}
				<label class="mb-3 flex items-start gap-2 text-xs text-ink-muted">
					<input
						type="checkbox"
						class="mt-0.5"
						data-testid="enroll-force-pystino"
						checked={!ownModels || !choices.allowOpencodeProvider}
						disabled={!ownModels}
						onchange={(event) => (choices.allowOpencodeProvider = !event.currentTarget.checked)}
					/>
					<span>
						<span class="font-medium text-ink">{m["code.enroll.force_label"]()}</span>
						{#if choices.engine === "vibe"}
							<Rich parts={m["code.enroll.force_text_vibe"].parts()} tags={{ code: plainCode }} />
						{:else}
							{m["code.enroll.force_text"]()}
						{/if}
						{#if !ownModels}
							<span class="mt-0.5 block" data-testid="enroll-force-locked">
								{m["code.enroll.force_locked"]()}
							</span>
						{/if}
					</span>
				</label>
			{/if}
			{@render listField(
				"enroll-workspace-roots",
				m["code.enroll.roots_label"](),
				m["code.enroll.roots_text"](),
				choices.workspaceRoots,
				"/home/me/projects",
				() => choices.workspaceRoots.push(""),
				(index) => choices.workspaceRoots.splice(index, 1)
			)}
			{@render listField(
				"enroll-file-deny",
				m["code.enroll.deny_label"](),
				m["code.enroll.deny_text"](),
				choices.fileDeny,
				"*.secret",
				() => choices.fileDeny.push(""),
				(index) => choices.fileDeny.splice(index, 1)
			)}
		</div>
	</details>
</div>
