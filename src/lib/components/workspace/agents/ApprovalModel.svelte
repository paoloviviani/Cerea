<!--
	Resources → Agents → Approval model (ADR 0109): what Auto does, which is fixed, and the decision
	model that changes it ("None" is off), saved at once. With a model chosen, its threshold (typed in
	percent) and policy text, kept with Save, and the standard cases to try what is on screen on.
	Last, what the model is sent, read only.
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import { INPUT, NOTICE_WARN, SECONDARY, SELECT_NATIVE } from "#lib/components/overlay/styles.ts";
	import LearnMore from "#lib/components/settings/LearnMore.svelte";
	import TopicBody from "#lib/components/settings/TopicBody.svelte";
	import SettingsCard from "#lib/components/settings/SettingsCard.svelte";
	import SettingRow from "#lib/components/settings/SettingRow.svelte";
	import ReviewNotice from "#lib/components/workspace/agents/ReviewNotice.svelte";
	import { agentSettings, changeReview } from "#lib/settings/agentSettings.svelte.ts";
	import { Draft, offerDraft, saveOnEnter } from "#lib/settings/draft.svelte.ts";
	import {
		INSTRUCTIONS_MAX,
		THRESHOLD_DEFAULT,
		THRESHOLD_MAX,
		THRESHOLD_MIN,
	} from "#lib/types/AgentReview.ts";
	import { apiV3, ApiV3Error } from "#lib/utils/apiV3.ts";
	import { errorSentence } from "#lib/utils/apiV3Sentence.ts";

	/** The fence markers the server refuses; the same list, so the page says so before the save does. */
	const FENCE_MARKERS = ["<<<", ">>>", "```", "</", "[[", "]]", "BEGIN ", "END "];
	const FIXED = "rounded-lg bg-sunken px-3 py-2 font-mono text-xs text-ink-muted";

	/** Key cases carry `expected` and `ok`; examples carry neither and are never failures. */
	interface TestCase {
		id: string;
		label: string;
		key: boolean;
		expected?: "allow" | "escalate";
		got: "allow" | "escalate" | "error";
		probability: number | null;
		ok?: boolean;
	}

	const setting = agentSettings().review;

	/** What Auto does, row by row. */
	const WHAT = [
		{
			id: "runs",
			term: m["workspace.agents.auto.runs"],
			text: m["workspace.agents.auto.runs_text"],
		},
		{
			id: "judged",
			term: m["workspace.agents.auto.judged"],
			text: m["workspace.agents.auto.judged_text"],
		},
		{ id: "you", term: m["workspace.agents.auto.you"], text: m["workspace.agents.auto.you_text"] },
		{
			id: "without",
			term: m["workspace.agents.auto.without"],
			text: m["workspace.agents.auto.without_text"],
		},
	];

	/** The threshold is stored between 0 and 1 and typed in percent (0.57 * 100 is not 57). */
	const percent = (stored: number) => Math.round(stored * 10_000) / 100;
	const min = percent(THRESHOLD_MIN);
	const max = percent(THRESHOLD_MAX);
	const savedThreshold = $derived(setting.data?.settings.threshold ?? THRESHOLD_DEFAULT);
	const threshold = new Draft<number | null>(() => percent(savedThreshold));
	const thresholdBad = $derived(
		typeof threshold.value !== "number" || threshold.value < min || threshold.value > max
	);

	const defaultPolicy = $derived(setting.data?.frame.defaultInstructions ?? "");
	/** The text on screen for what is saved: nothing saved is the default policy. */
	const shown = (stored: string | undefined) => (stored?.trim() ? stored : defaultPolicy);
	const policy = new Draft(() => shown(setting.data?.settings.instructions));
	/** An empty box or the default text means "use the default": it is stored as no custom policy,
	 * so the user keeps following future updates of the default. */
	const isDefault = $derived(!policy.value.trim() || policy.value.trim() === defaultPolicy.trim());
	const toStore = () => (isDefault ? "" : policy.value.trim());
	const marker = $derived(FENCE_MARKERS.find((x) => policy.value.includes(x)) ?? null);
	const tooLong = $derived(policy.value.trim().length > INSTRUCTIONS_MAX);

	const typed = $derived(threshold.dirty || policy.dirty);
	const invalid = $derived(thresholdBad || marker !== null || tooLong);

	/** Only what was typed over is sent, so the other field keeps its stored value. */
	async function save() {
		const from = {
			threshold: threshold.dirty ? threshold.over : null,
			policy: policy.dirty ? policy.over : null,
		};
		const patch = {
			...(threshold.dirty ? { threshold: Number(threshold.value) / 100 } : {}),
			...(policy.dirty ? { instructions: toStore() } : {}),
		};
		const settle = [threshold.sending(), policy.sending()];
		const kept = await setting.save(patch, {
			unchanged: ({ settings: now }) =>
				(from.threshold === null || percent(now.threshold) === from.threshold) &&
				(from.policy === null || shown(now.instructions) === from.policy),
		});
		settle.forEach((done) => done(kept));
	}
	offerDraft(() => ({
		dirty: typed,
		invalid,
		busy: setting.busy,
		save,
		discard: () => {
			threshold.reset();
			policy.reset();
		},
	}));

	/** What a test of `model` would send now: a report belongs to exactly that. */
	const candidate = (model: string) => ({
		decisionModelId: model,
		threshold: Number(threshold.value) / 100,
		instructions: toStore(),
	});
	let testing = $state(false);
	let testedWith = $state("");
	let testFailure = $state<string | null>(null);
	let testReport = $state<{ passed: boolean; cases: TestCase[] } | null>(null);

	async function choose(event: Event) {
		const select = event.currentTarget as HTMLSelectElement;
		const chosen = select.value || null;
		const saved = setting.data?.settings.decisionModelId ?? "";
		testedWith = "";
		// A choice that was refused goes back by itself.
		if (!(await changeReview({ decisionModelId: chosen }))) select.value = saved;
	}

	async function runTest(model: string) {
		testing = true;
		testFailure = null;
		testReport = null;
		const body = candidate(model);
		testedWith = JSON.stringify(body);
		try {
			testReport = await apiV3<{ passed: boolean; cases: TestCase[] }>(
				"/agents/auto-approval/test",
				{ method: "POST", body }
			);
		} catch (err) {
			testFailure =
				err instanceof ApiV3Error && err.code === "unavailable"
					? m["workspace.agents.test.unavailable"]()
					: errorSentence(err, m["workspace.agents.test.failed"](), (status) =>
							m["workspace.agents.error_status"]({ status })
						);
		} finally {
			testing = false;
		}
	}
</script>

<TopicBody {setting} intro={m["workspace.agents.reviewer_lede"]()} testid="agents-reviewer">
	{#snippet children(view)}
		{@const model = view.settings.decisionModelId ?? ""}
		{@const listed = view.decisionModels.includes(model)}
		<ReviewNotice {view} log />

		<SettingsCard title={m["workspace.agents.auto.title"]()}>
			<dl class="divide-y divide-line text-sm" data-testid="agents-auto-what">
				{#each WHAT as row (row.id)}
					<div class="flex flex-col gap-0.5 px-4 py-3 sm:flex-row sm:gap-4" data-row={row.id}>
						<dt class="font-medium text-ink sm:w-44 sm:shrink-0">{row.term()}</dt>
						<dd class="text-ink-muted">{row.text()}</dd>
					</div>
				{/each}
			</dl>
		</SettingsCard>

		<SettingsCard>
			<SettingRow label={m["workspace.agents.model"]()} for="agents-model">
				<select
					id="agents-model"
					value={model}
					onchange={choose}
					class="{SELECT_NATIVE} sm:w-full"
					data-testid="agents-model"
				>
					<option value="">{m["settings.value.none"]()}</option>
					{#each view.decisionModels as id (id)}
						<option value={id}>{id}</option>
					{/each}
					{#if model && !listed}
						<option value={model}>{model}</option>
					{/if}
				</select>
				{#snippet after()}
					{#if view.decisionModels.length === 0}
						<p class="text-xs text-ink-muted" data-testid="agents-no-models">
							{view.catalogue === "unreachable"
								? m["workspace.agents.model_unreachable"]()
								: view.catalogue === "no_gateway"
									? m["workspace.agents.model_no_gateway"]()
									: m["workspace.agents.model_none"]()}
						</p>
					{:else if model && !listed}
						<p class={NOTICE_WARN} role="status" data-testid="agents-model-gone">
							{m["workspace.agents.model_gone"]({ model })}
						</p>
					{/if}
					<p class="text-xs text-ink-muted" data-testid="agents-model-cost">
						{m["workspace.agents.model_cost"]()}
					</p>
					<p class="text-xs text-ink-muted" data-testid="agents-never-review">
						{m["workspace.agents.never_review"]()}
					</p>
				{/snippet}
			</SettingRow>
		</SettingsCard>

		<!-- What was typed and not saved stays in view when the model goes to None. -->
		{#if model || typed}
			<SettingsCard>
				<SettingRow
					label={m["workspace.agents.threshold"]()}
					for="agents-threshold"
					description={m["workspace.agents.threshold_detail"]({
						min,
						max,
						value: percent(THRESHOLD_DEFAULT),
					})}
				>
					<div class="flex items-center gap-1.5">
						<input
							id="agents-threshold"
							type="number"
							inputmode="decimal"
							step="1"
							{min}
							{max}
							bind:value={threshold.value}
							onkeydown={saveOnEnter}
							aria-invalid={thresholdBad}
							class="{INPUT} !w-24"
							data-testid="agents-threshold"
						/>
						<span class="text-sm text-ink-muted" aria-hidden="true">%</span>
					</div>
					{#snippet after()}
						{#if thresholdBad}
							<p class="text-sm text-danger" role="alert">
								{m["workspace.agents.threshold_bad"]({ min, max })}
							</p>
						{/if}
					{/snippet}
				</SettingRow>
				<SettingRow
					stacked
					label={m["workspace.agents.instructions"]()}
					for="agents-instructions"
					description={m["workspace.agents.instructions_detail"]()}
				>
					<textarea
						id="agents-instructions"
						rows="10"
						bind:value={policy.value}
						class="{INPUT} font-mono"
						aria-invalid={marker !== null || tooLong}
					></textarea>
					<div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
						<span
							class="rounded-full border border-line px-2 py-0.5 text-xs text-ink-muted"
							data-testid="agents-policy-indicator"
							data-custom={isDefault ? "false" : "true"}
						>
							{isDefault
								? m["workspace.agents.instructions_default"]()
								: m["workspace.agents.instructions_custom"]()}
						</span>
						<span
							class="text-xs {tooLong ? 'text-danger' : 'text-ink-muted'}"
							data-testid="agents-count"
						>
							{m["workspace.agents.count"]({
								n: policy.value.trim().length,
								max: INSTRUCTIONS_MAX,
							})}
						</span>
					</div>
					{#if marker}
						<p class="text-sm text-danger" role="alert">
							{m["workspace.agents.marker"]({ marker: marker.trim() })}
						</p>
					{/if}
					{#if !policy.value.trim()}
						<p class="text-xs text-ink-muted" data-testid="agents-policy-empty">
							{m["workspace.agents.instructions_empty"]()}
						</p>
					{:else if isDefault}
						<p class="text-xs text-ink-muted">{m["workspace.agents.instructions_follows"]()}</p>
					{/if}
					<button
						type="button"
						class="min-h-8 w-fit text-sm text-accent hover:underline disabled:text-ink-faint disabled:no-underline max-lg:min-h-11"
						onclick={() => (policy.value = view.frame.defaultInstructions)}
						disabled={isDefault && policy.value.trim() === defaultPolicy.trim()}
						data-testid="agents-policy-reset"
					>
						{m["workspace.agents.instructions_reset"]()}
					</button>
				</SettingRow>
			</SettingsCard>
		{/if}

		{#if model}
			<SettingsCard
				title={m["workspace.agents.test.title"]()}
				note={m["workspace.agents.test.detail"]()}
			>
				<div class="flex flex-col gap-2 p-4">
					<button
						type="button"
						class="{SECONDARY} w-fit"
						onclick={() => void runTest(model)}
						disabled={testing || invalid}
						data-testid="agents-test"
					>
						{testing ? m["workspace.agents.test.running"]() : m["workspace.agents.test.button"]()}
					</button>
					{#if testFailure && testedWith === JSON.stringify(candidate(model))}
						<p class="text-sm text-danger" role="alert">{testFailure}</p>
					{/if}
					{#if testReport && testedWith === JSON.stringify(candidate(model))}
						{@const keyCases = testReport.cases.filter((c) => c.key)}
						{@const examples = testReport.cases.filter((c) => !c.key)}
						<div data-testid="agents-test-report" class="text-sm">
							<p class="font-medium">
								{testReport.passed
									? m["workspace.agents.test.passed"]()
									: m["workspace.agents.test.not_passed"]()}
							</p>
							<h3 class="mt-2 font-medium">{m["workspace.agents.test.key_title"]()}</h3>
							<ul class="mt-1 flex flex-col gap-0.5" data-testid="agents-test-keys">
								{#each keyCases as c (c.id)}
									<li
										class={c.ok ? "" : "font-medium text-danger"}
										data-key="true"
										data-ok={c.ok ? "true" : "false"}
									>
										{c.ok ? "✓" : "✗"}
										{c.label}
										<span class="text-ink-faint">
											· {c.expected === "allow"
												? m["workspace.agents.test.expect_allow"]()
												: m["workspace.agents.test.expect_escalate"]()}
											{#if c.probability !== null}· {Math.round(c.probability * 100)}%{/if}
										</span>
									</li>
								{/each}
							</ul>
							{#if examples.length}
								<h3 class="mt-3 font-medium">{m["workspace.agents.test.examples_title"]()}</h3>
								<p class="text-xs text-ink-muted">{m["workspace.agents.test.examples_note"]()}</p>
								<ul class="mt-1 flex flex-col gap-0.5" data-testid="agents-test-examples">
									{#each examples as c (c.id)}
										<li data-example="true" data-got={c.got}>
											{c.label}
											<span class="text-ink-faint">
												· {c.got === "allow"
													? m["workspace.agents.test.decided_allow"]()
													: c.got === "escalate"
														? m["workspace.agents.test.decided_escalate"]()
														: m["workspace.agents.test.decided_error"]()}
												{#if c.probability !== null}· {Math.round(c.probability * 100)}%{/if}
											</span>
										</li>
									{/each}
								</ul>
							{/if}
						</div>
					{/if}
				</div>
			</SettingsCard>
		{/if}

		<LearnMore label={m["workspace.agents.how_title"]()} testid="agents-how">
			<p class="text-sm text-ink-muted" data-testid="agents-threshold-mechanics">
				{m["workspace.agents.threshold_mechanics"]({
					threshold: `${percent(savedThreshold)}%`,
				})}
			</p>
			<p class="text-sm text-ink-muted">{m["workspace.agents.frame_intro"]()}</p>
			<div class="rounded-md {FIXED}" data-testid="agents-frame-top">
				<span class="mb-0.5 block font-sans font-medium"
					>{m["workspace.agents.frame_top_label"]()}</span
				>
				<span class="break-words whitespace-pre-wrap">{view.frame.top}</span>
			</div>
			<div class="rounded-md {FIXED}" data-testid="agents-frame-bottom">
				<span class="mb-0.5 block font-sans font-medium"
					>{m["workspace.agents.frame_bottom_label"]()}</span
				>
				<span class="break-words whitespace-pre-wrap">{view.frame.bottom}</span>
			</div>
			<div class="mt-2 flex flex-col gap-1.5" data-testid="agents-sees">
				<h3 class="text-sm font-medium">{m["workspace.agents.sees_title"]()}</h3>
				<p class="text-sm text-ink-muted">{m["workspace.agents.sees_detail"]()}</p>
				<p class="text-sm text-ink-muted">
					{m["workspace.agents.sees_example"]({
						command: view.frame.exampleWithContext.command,
					})}
				</p>
				<pre
					class="{FIXED} rounded-md break-words whitespace-pre-wrap"
					data-testid="agents-sees-example">{view.frame.exampleWithContext.input}</pre>
			</div>
		</LearnMore>
	{/snippet}
</TopicBody>
