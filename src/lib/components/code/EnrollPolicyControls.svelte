<!--
	The machine-policy controls of the Pair-a-machine dialog: one control for
	every `galopin enroll` flag the dialog offers (machine options, not limits: ADR 0109), so
	nobody has to edit the printed command by hand (`FLAG_CONTROLS` names each
	flag's control; `enrollFlags.spec.ts` keeps the two in step).

	Common options sit on top: trusting repos, and installing opencode. The rest sit under Advanced, which
	is collapsed until opened but never hides a choice: the preview above
	carries every non-default value, and the summary counts them. Each control
	has a default equal to enroll's own and a default emits no flag
	(`codeEnrollPolicy.ts`) — terminals, the command shell and background
	subagents are on by default, so only turning one off prints anything. The
	one exception is Bill to my default group, which the dialog ticks by
	default while `enroll` itself keeps requiring an explicit `--default-group`:
	unticking it is what removes the flag. The
	risky ones (terminal, command shell, trusting repos' own config, dropping
	the secret list, commands that run without a card) read in an amber tone.

	There are no machine limits (ADR 0109): what runs, is reviewed or comes to you is chosen per
	session (Plan, Ask, Auto, Allow) and in Resources, Agents.
-->
<script lang="ts">
	import * as s from "#lib/components/overlay/styles.ts";
	import { m } from "#lib/paraglide/messages.js";
	import Rich from "#lib/i18n/Rich.svelte";
	import LucideTriangleAlert from "~icons/lucide/triangle-alert";
	import { page } from "$app/state";
	import LucideX from "~icons/lucide/x";
	import {
		advancedChangedCount,
		maxTerminalsProblem,
		type EnrollPolicyChoices,
	} from "#lib/codeEnrollPolicy.ts";

	interface Props {
		choices: EnrollPolicyChoices;
		/** Whether the opencode install line is part of the command: the one
		 * common option that is not machine policy. */
		installOpencode: boolean;
		/** The command runs in the Docker image: it carries opencode and not
		 * goose or Vibe, so neither the install checkbox nor those engines are offered. */
		docker?: boolean;
	}

	let { choices = $bindable(), installOpencode = $bindable(), docker = false }: Props = $props();

	type BooleanKey =
		| "allowProjectConfig"
		| "allowCommandShell"
		| "allowBackgroundSubagents"
		| "noAgentTools"
		| "allowFreeModels"
		| "allowOpencodeProvider"
		| "noFiles"
		| "allowFileWrite"
		| "noDefaultFileDeny"
		| "billToDefault";

	let advancedCount = $derived(advancedChangedCount(choices));
	let terminalProblem = $derived(maxTerminalsProblem(choices.maxTerminals));

	const FIELD =
		"rounded-lg border border-line bg-surface px-2 py-1 text-xs text-ink focus:border-accent focus:outline-hidden";
	const SMALL_BTN =
		"rounded-lg border border-line px-2 py-0.5 text-xs font-medium text-ink-muted hover:bg-sunken";
</script>

<!-- A checkbox with its one sentence. `risky` tints the label amber and adds
     the warning mark: the owner should feel what these open. -->
{#snippet plainCode(text: string)}<code>{text}</code>{/snippet}
{#snippet flag(key: BooleanKey, testid: string, label: string, text: string, risky = false)}
	<label class="mb-3 flex items-start gap-2 text-xs text-ink-muted">
		<input
			type="checkbox"
			class="mt-0.5"
			data-testid={testid}
			bind:checked={choices[key]}
			disabled={(key === "allowProjectConfig" && choices.allowOpencodeProvider) ||
				(key === "allowOpencodeProvider" && choices.allowProjectConfig)}
		/>
		<span>
			<span
				class="font-medium {risky ? 'text-warn' : 'text-ink'}"
				data-risky={risky ? "true" : undefined}
			>
				{#if risky}<LucideTriangleAlert
						class="mr-0.5 inline size-3 align-text-top"
					/>{/if}{label}</span
			>
			{text}
		</span>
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

	{@render flag(
		"allowProjectConfig",
		"enroll-allow-project-config",
		m["code.enroll.trust_label"](),
		m["code.enroll.trust_text"](),
		true
	)}

	{#if !docker}
		<label class="mb-3 flex items-start gap-2 text-xs text-ink-muted">
			<input
				type="checkbox"
				class="mt-0.5"
				data-testid="enroll-install-opencode"
				bind:checked={installOpencode}
			/>
			<span>
				<span class="font-medium text-ink">{m["code.enroll.install_opencode_label"]()}</span>
				{m["code.enroll.install_opencode_text"]()}
			</span>
		</label>
	{/if}

	<details class="mb-3 rounded-lg border border-line p-2" data-testid="enroll-advanced">
		<summary class="cursor-pointer text-xs font-medium text-ink">
			{m["code.enroll.advanced"]()}
			{#if advancedCount > 0}
				<span class="ml-1 {s.PILL} {s.PILL_TONES.busy}" data-testid="enroll-advanced-count">
					{m["code.enroll.advanced_changed"]({ count: advancedCount })}
				</span>
			{/if}
		</summary>
		<div class="mt-3">
			<label class="mb-3 flex items-start gap-2 text-xs text-ink-muted">
				<select
					class="{FIELD} mt-0.5"
					data-testid="enroll-engine"
					aria-label={m["code.enroll.engine_label"]()}
					bind:value={choices.engine}
				>
					<option value="opencode">{m["code.enroll.engine_opencode"]()}</option>
					{#if !docker}<option value="goose">{m["code.enroll.engine_goose"]()}</option>
						<option value="vibe">{m["code.enroll.engine_vibe"]()}</option>{/if}
				</select>
				<span>
					<span class="font-medium text-ink">{m["code.enroll.engine_label"]()}</span>
					{docker ? m["code.enroll.engine_docker_text"]() : m["code.enroll.engine_text"]()}
				</span>
			</label>
			{@render flag(
				"billToDefault",
				"enroll-bill-to-default",
				m["code.enroll.bill_label"](),
				m["code.enroll.bill_text"]()
			)}
			<div class="mb-3 text-xs text-ink-muted">
				<label class="flex items-start gap-2">
					<input
						type="checkbox"
						class="mt-0.5"
						data-testid="enroll-allow-terminal"
						bind:checked={choices.allowTerminal}
					/>
					<span>
						<span class="font-medium text-warn" data-risky="true">
							<LucideTriangleAlert class="mr-0.5 inline size-3 align-text-top" />{m[
								"code.enroll.terminals_label"
							]()}</span
						>
						{m["code.enroll.terminals_text"]()}
					</span>
				</label>
				{#if page.data.codeTerminalEnabled !== true}
					<!-- The deployment's half of the double veto: while it is off no
					     terminal is offered at all, whatever this box says. The box
					     stays, so turning the deployment's switch on later needs no
					     re-enroll. -->
					<p class="mt-1 ml-6 text-ink-muted" data-testid="enroll-terminal-deployment-off">
						<Rich parts={m["code.enroll.terminals_off"].parts()} tags={{ code: plainCode }} />
					</p>
				{/if}
				{#if choices.allowTerminal}
					<label class="mt-1.5 ml-6 flex items-center gap-2">
						<span>{m["code.enroll.max_terminals_before"]()}</span>
						<input
							type="number"
							min="1"
							step="1"
							class="{FIELD} w-16"
							data-testid="enroll-max-terminals"
							aria-label={m["code.enroll.max_terminals_label"]()}
							bind:value={choices.maxTerminals}
						/>
						<span>{m["code.enroll.max_terminals_after"]()}</span>
					</label>
					{#if terminalProblem}
						<p class="mt-1 ml-6 text-danger" data-testid="enroll-max-terminals-problem">
							{m["code.enroll.max_terminals_problem"]({ problem: terminalProblem })}
						</p>
					{/if}
				{/if}
			</div>
			{@render flag(
				"allowCommandShell",
				"enroll-allow-command-shell",
				m["code.enroll.shell_label"](),
				m["code.enroll.shell_text"](),
				true
			)}
			{@render flag(
				"allowBackgroundSubagents",
				"enroll-allow-background-subagents",
				m["code.enroll.subagents_label"](),
				m["code.enroll.subagents_text"]()
			)}

			{@render flag(
				"noAgentTools",
				"enroll-no-agent-tools",
				m["code.enroll.no_tools_label"](),
				m["code.enroll.no_tools_text"]()
			)}
			{@render flag(
				"allowFreeModels",
				"enroll-allow-free-models",
				m["code.enroll.free_label"](),
				m["code.enroll.free_text"]()
			)}
			<!-- opencode's own providers, and Vibe's (its built-in Mistral provider, signed in with
			     Vibe itself). goose has none, and shows the opencode wording as before. -->
			{@render flag(
				"allowOpencodeProvider",
				"enroll-allow-opencode-provider",
				choices.engine === "vibe"
					? m["code.enroll.provider_label_vibe"]()
					: m["code.enroll.provider_label"](),
				choices.engine === "vibe"
					? m["code.enroll.provider_text_vibe"]()
					: m["code.enroll.provider_text"]()
			)}
			{@render listField(
				"enroll-workspace-roots",
				m["code.enroll.roots_label"](),
				m["code.enroll.roots_text"](),
				choices.workspaceRoots,
				"/home/me/projects",
				() => choices.workspaceRoots.push(""),
				(index) => choices.workspaceRoots.splice(index, 1)
			)}
			{@render flag(
				"noFiles",
				"enroll-no-files",
				m["code.enroll.no_files_label"](),
				m["code.enroll.no_files_text"]()
			)}
			{@render flag(
				"allowFileWrite",
				"enroll-allow-file-write",
				m["code.enroll.file_write_label"](),
				m["code.enroll.file_write_text"]()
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
			{@render flag(
				"noDefaultFileDeny",
				"enroll-no-default-file-deny",
				m["code.enroll.drop_label"](),
				m["code.enroll.drop_text"](),
				true
			)}
		</div>
	</details>
</div>
