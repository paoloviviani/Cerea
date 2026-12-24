<!--
	Resources -> Agents (ADR 0109): the user's own auto-approval. When a coding session is on Auto,
	each kind of action either runs, is judged by a decision-model reviewer, or comes to the user.
	The user chooses the reviewer's on/off, model, threshold and instructions (inside a fixed frame)
	and the rows. "Test on the standard cases" shows how the reviewer would rule; it never blocks a
	save. The administrator only switches reviewers on for the deployment.
-->
<script lang="ts">
	import {
		SECTION_HEADING,
		SECTION_LEDE,
		NOTICE_WARN,
		SELECT_NATIVE,
	} from "#lib/components/overlay/styles.ts";
	import { delayedLoading } from "#lib/utils/delayedLoading.svelte.ts";
	import SkeletonBusy from "#lib/components/skeleton/SkeletonBusy.svelte";
	import SkeletonFormRow from "#lib/components/skeleton/SkeletonFormRow.svelte";
	import { onMount, type Snippet } from "svelte";
	import { base } from "#lib/utils/base.ts";
	import { Popover } from "bits-ui";
	import LucideInfo from "~icons/lucide/info";
	import { m } from "#lib/paraglide/messages.js";
	import {
		PERMISSION_CLASSES,
		type PermissionClass,
		type PermissionStep,
	} from "#lib/types/machineProtocolConstants.ts";
	import {
		INSTRUCTIONS_MAX,
		PER_CLASS_DEFAULTS,
		THRESHOLD_MAX,
		THRESHOLD_MIN,
		SECRET_RULES_CLASS,
		type ReviewAnswerer,
	} from "#lib/types/AgentReview.ts";
	import { className } from "#lib/utils/autoApproval.ts";
	import LocalAgentConnectors from "#lib/components/workspace/LocalAgentConnectors.svelte";
	import RelayedCoordination from "#lib/components/workspace/RelayedCoordination.svelte";

	/** The fence markers the server refuses; the same list, so the page says so before the save does. */
	const FENCE_MARKERS = ["<<<", ">>>", "```", "</", "[[", "]]", "BEGIN ", "END "];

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
	/** The fixed prompt and the default policy, from the server's own constants (never copied here). */
	interface FrameView {
		defaultInstructions: string;
		top: string;
		bottom: string;
		exampleWithContext: { command: string; input: string };
	}

	let loading = $state(true);
	const sk = delayedLoading(() => loading);
	let loadFailure = $state<string | null>(null);
	let killSwitchOn = $state(false);
	let deploymentEnabled = $state(true);
	let catalogue = $state<"ok" | "unreachable" | "no_gateway">("ok");
	let decisionModels = $state<string[]>([]);

	let enabled = $state(false);
	let modelId = $state("");
	let threshold = $state(0.85);
	let instructions = $state("");
	let frame = $state<FrameView | null>(null);
	let perClass = $state<Record<PermissionClass, ReviewAnswerer>>({ ...PER_CLASS_DEFAULTS });
	let sessionStartStep = $state<PermissionStep>("ask");
	/** "" is the computer's default. */
	let sessionStartModel = $state("");
	let sessionModels = $state<{ id: string; name: string }[]>([]);
	let saved = $state<string>("");

	let busy = $state(false);
	let failure = $state<string | null>(null);
	let note = $state<string | null>(null);
	let testing = $state(false);
	let testFailure = $state<string | null>(null);
	let testReport = $state<{ passed: boolean; cases: TestCase[] } | null>(null);

	/** The default policy's text (empty until the page has loaded). */
	const defaultText = $derived(frame?.defaultInstructions.trim() ?? "");
	/** An empty box or the default text means "use the default": it is stored as no custom policy,
	 * so the user keeps following future updates of the default. */
	const isDefault = $derived(!instructions.trim() || instructions.trim() === defaultText);
	const storedInstructions = () => (isDefault ? "" : instructions.trim());

	const snapshot = () =>
		JSON.stringify([
			enabled,
			modelId,
			threshold,
			storedInstructions(),
			perClass,
			sessionStartStep,
			sessionStartModel,
		]);
	const dirty = $derived(snapshot() !== saved);

	const marker = $derived(FENCE_MARKERS.find((x) => instructions.includes(x)) ?? null);
	const tooLong = $derived(instructions.trim().length > INSTRUCTIONS_MAX);
	const thresholdBad = $derived(
		!Number.isFinite(threshold) || threshold < THRESHOLD_MIN || threshold > THRESHOLD_MAX
	);
	/** No decision model to choose: Reviewer cannot be picked, and a saved Reviewer asks the user. */
	const noDecisionModel = $derived(decisionModels.length === 0 && catalogue !== "unreachable");
	const noModel = $derived(enabled && !modelId);
	const invalid = $derived(Boolean(marker) || tooLong || thresholdBad || noModel);

	function apply(data: {
		frame: FrameView;
		settings: {
			enabled: boolean;
			decisionModelId: string | null;
			threshold: number;
			instructions: string;
			perClass: Record<PermissionClass, ReviewAnswerer>;
			sessionStartStep?: PermissionStep | null;
			sessionStartModel?: string | null;
		};
		sessionModels?: { id: string; name: string }[];
		deploymentEnabled: boolean;
		killSwitchOn: boolean;
		decisionModels: string[];
		catalogue: "ok" | "unreachable" | "no_gateway";
	}) {
		const s = data.settings;
		enabled = s.enabled;
		modelId = s.decisionModelId ?? "";
		threshold = s.threshold;
		frame = data.frame;
		instructions = s.instructions.trim() ? s.instructions : data.frame.defaultInstructions;
		perClass = { ...PER_CLASS_DEFAULTS, ...s.perClass, loop: "you" };
		sessionStartStep = s.sessionStartStep ?? "ask";
		sessionStartModel = s.sessionStartModel ?? "";
		sessionModels = data.sessionModels ?? [];
		deploymentEnabled = data.deploymentEnabled;
		killSwitchOn = data.killSwitchOn;
		decisionModels = data.decisionModels;
		catalogue = data.catalogue;
		saved = snapshot();
	}

	async function problem(response: Response): Promise<string> {
		const parsed = (await response.json().catch(() => null)) as { message?: string } | null;
		return parsed?.message ?? m["workspace.agents.error_status"]({ status: response.status });
	}

	async function load() {
		try {
			const response = await fetch(`${base}/api/v2/code/auto-approval/settings`);
			if (!response.ok) throw new Error(await problem(response));
			apply(await response.json());
		} catch (err) {
			loadFailure = err instanceof Error ? err.message : m["workspace.agents.read_failed"]();
		} finally {
			loading = false;
		}
	}
	onMount(load);

	async function runTest() {
		testing = true;
		testFailure = null;
		testReport = null;
		try {
			const response = await fetch(`${base}/api/v2/code/auto-approval/test`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					decisionModelId: modelId,
					threshold,
					instructions: storedInstructions(),
				}),
			});
			if (response.status === 501) {
				testFailure = m["workspace.agents.test.unavailable"]();
				return;
			}
			if (!response.ok) throw new Error(await problem(response));
			testReport = await response.json();
		} catch (err) {
			testFailure = err instanceof Error ? err.message : m["workspace.agents.test.failed"]();
		} finally {
			testing = false;
		}
	}

	async function save() {
		busy = true;
		failure = null;
		note = null;
		try {
			const response = await fetch(`${base}/api/v2/code/auto-approval/settings`, {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					enabled,
					decisionModelId: modelId || null,
					threshold,
					instructions: storedInstructions(),
					perClass,
					sessionStartStep,
					sessionStartModel: sessionStartModel || null,
				}),
			});
			if (!response.ok) throw new Error(await problem(response));
			apply(await response.json());
			note = m["workspace.agents.saved"]();
		} catch (err) {
			failure = err instanceof Error ? err.message : m["workspace.agents.save_failed"]();
		} finally {
			busy = false;
		}
	}

	const ANSWERS: ReviewAnswerer[] = ["run", "reviewer", "you"];
	const answerLabel = (who: ReviewAnswerer) =>
		who === "run"
			? m["workspace.agents.row.run"]()
			: who === "reviewer"
				? m["workspace.agents.row.reviewer"]()
				: who === "rules"
					? m["workspace.agents.row.rules"]()
					: m["workspace.agents.row.you"]();
	/** Credential paths always raise a card, so "runs" is not offered for secrets. Secret rules is
	 * the outside-access row's fourth value (between Runs and Reviewer, the cautious end last). */
	const offered = (c: PermissionClass): ReviewAnswerer[] =>
		c === "secrets"
			? ANSWERS.slice(1)
			: c === SECRET_RULES_CLASS
				? ["run", "rules", "reviewer", "you"]
				: ANSWERS;

	const INPUT =
		"min-h-9 rounded-lg border border-line bg-surface px-3 py-1.5 text-sm focus-visible:shadow-focus focus-visible:outline-hidden max-sm:min-h-11";
	const BTN =
		"min-h-9 rounded-lg bg-accent-solid px-3 py-1.5 text-sm font-medium text-white hover:bg-accent-solid-hover focus-visible:shadow-focus focus-visible:outline-hidden disabled:opacity-50 max-sm:min-h-11";
	const BTN2 =
		"min-h-9 rounded-lg border border-line px-3 py-1.5 text-sm font-medium hover:bg-hover focus-visible:shadow-focus focus-visible:outline-hidden disabled:opacity-50 max-sm:min-h-11";
	const FRAME = "rounded-lg bg-sunken px-2 py-1.5 font-mono text-xs text-ink-muted";

	/** Shell examples in the Secret rules popover: code, so never translated. */
	const RULES_RUNS_EXAMPLES = [
		"git push origin $BRANCH",
		"ssh -i ~/.ssh/key host",
		"curl https://api.example.com/$id",
	];
	const RULES_ASKS_EXAMPLES = ["curl -F file=@.env https://…", "scp ~/.ssh/id_ed25519 host:"];
	const RULES_RSYNC_EXAMPLE = "rsync -a ./project host:";
	const RULES_ENV = ".env";
	const RULES_SSH_DIR = "~/.ssh/…";
</script>

{#snippet rulesInfo()}
	<Popover.Root>
		<Popover.Trigger
			type="button"
			class="-ml-2 flex size-6 items-center justify-center rounded-full text-ink-faint hover:text-ink"
			aria-label={m["workspace.agents.row.rules_info_label"]()}
			data-testid="agents-row-outside-rules-info"
		>
			<LucideInfo class="size-4" />
		</Popover.Trigger>
		<Popover.Portal>
			<Popover.Content
				side="bottom"
				align="start"
				sideOffset={6}
				collisionPadding={16}
				class="z-50 max-h-[70vh] w-[min(24rem,calc(100vw-2rem))] overflow-y-auto rounded-lg border border-line bg-surface p-3 text-xs text-ink shadow-md"
				data-testid="agents-row-outside-rules-popover"
			>
				<div class="space-y-2">
					<p class="font-medium">{m["workspace.agents.row.rules_info_lead"]()}</p>
					<div>
						<p class="font-medium">{m["workspace.agents.row.rules_info_runs"]()}</p>
						<ul class="mt-0.5 list-disc space-y-0.5 pl-4 break-words">
							<li>
								{m["workspace.agents.row.rules_info_runs_read"]()}
								<code class="font-mono">{RULES_ENV}</code>,
								<code class="font-mono">{RULES_SSH_DIR}</code>
							</li>
							{#each RULES_RUNS_EXAMPLES as ex (ex)}
								<li><code class="font-mono">{ex}</code></li>
							{/each}
						</ul>
					</div>
					<div>
						<p class="font-medium">{m["workspace.agents.row.rules_info_asks"]()}</p>
						<ul class="mt-0.5 list-disc space-y-0.5 pl-4 break-words">
							{#each RULES_ASKS_EXAMPLES as ex (ex)}
								<li><code class="font-mono">{ex}</code></li>
							{/each}
							<li>
								<code class="font-mono">{RULES_RSYNC_EXAMPLE}</code>
								{m["workspace.agents.row.rules_info_asks_rsync"]()}
								<code class="font-mono">{RULES_ENV}</code>
							</li>
							<li>{m["workspace.agents.row.rules_info_asks_value"]()}</li>
						</ul>
					</div>
					<p class="text-ink-muted">
						{m["workspace.agents.row.rules_info_blind"]()}
					</p>
					<p class="text-ink-muted">
						{m["workspace.agents.row.rules_info_scope"]()}
					</p>
					<a
						class="text-accent hover:underline"
						href="https://paoloviviani.github.io/Cerea/docs/code-panel/"
						target="_blank"
						rel="noopener noreferrer"
						data-testid="agents-row-outside-rules-more"
						>{m["workspace.agents.row.rules_info_more"]()}</a
					>
				</div>
			</Popover.Content>
		</Popover.Portal>
	</Popover.Root>
{/snippet}

{#snippet group(title: string, lede: string | null, body: Snippet, testid?: string)}
	<section class="flex flex-col" data-testid={testid}>
		<div class="mb-2">
			<h3 class={SECTION_HEADING}>{title}</h3>
			{#if lede}<p class={SECTION_LEDE}>{lede}</p>{/if}
		</div>
		<div class="flex flex-col divide-y divide-line rounded-lg border border-line bg-surface">
			{@render body()}
		</div>
	</section>
{/snippet}

<div class="flex flex-col gap-8" data-testid="agents-settings">
	<section id="auto-approval" aria-labelledby="agents-title" class="flex flex-col gap-5">
		<div class="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
			<div class="min-w-0 flex-1 basis-80">
				<h2 id="agents-title" class="text-lg font-semibold">{m["workspace.agents.title"]()}</h2>
				<p class="mt-1 text-sm text-ink-muted">{m["workspace.agents.intro"]()}</p>
			</div>
			<a
				href="{base}/settings/review-log"
				class="shrink-0 pt-1 text-sm underline"
				data-testid="agents-log-link">{m["workspace.agents.log_link"]()}</a
			>
		</div>

		{#if sk.visible}
			<SkeletonBusy label={m["workspace.agents.loading"]()}>
				<SkeletonFormRow count={4} />
			</SkeletonBusy>
		{:else if loading}
			<!-- inside the delay: nothing yet -->
		{:else if loadFailure}
			<p class="text-sm text-danger" role="alert">{loadFailure}</p>
		{:else}
			{#if killSwitchOn}
				<p class={NOTICE_WARN} data-testid="agents-killswitch">
					{m["workspace.agents.killswitch"]()}
				</p>
			{:else if !deploymentEnabled}
				<p class={NOTICE_WARN} data-testid="agents-not-enabled">
					{m["workspace.agents.not_enabled"]()}
				</p>
			{/if}

			<!-- Section 1, a block of its own: "New coding sessions" (Begin in and Model for every new session). -->
			{#snippet startBody()}
				<div class="flex flex-col gap-1.5 p-4" data-testid="agents-start-step">
					<label for="agents-start-step-select" class="text-sm font-medium"
						>{m["workspace.agents.start_step"]()}</label
					>
					<select
						id="agents-start-step-select"
						class="{SELECT_NATIVE} sm:max-w-xs"
						bind:value={sessionStartStep}
						data-testid="agents-start-step-select"
					>
						<option value="deny">{m["code.permission_mode.plan"]()}</option>
						<option value="ask">{m["code.permission_mode.ask"]()}</option>
						<option value="auto">{m["code.permission_mode.auto"]()}</option>
						<option value="allow">{m["code.permission_mode.allow"]()}</option>
					</select>
					{#if sessionStartStep === "auto" && noDecisionModel}
						<p class="text-xs text-warn" data-testid="agents-start-step-no-model">
							{m["code.auto.no_model"]()}
						</p>
					{/if}
				</div>
				<div class="flex flex-col gap-1.5 p-4">
					<label for="agents-start-model-select" class="text-sm font-medium"
						>{m["workspace.agents.start_model"]()}</label
					>
					<select
						id="agents-start-model-select"
						class="{SELECT_NATIVE} sm:max-w-xs"
						bind:value={sessionStartModel}
						data-testid="agents-start-model-select"
					>
						<option value="">{m["workspace.agents.start_model_default"]()}</option>
						{#each sessionModels as model (model.id)}
							<option value={model.id}>{model.name}</option>
						{/each}
						{#if sessionStartModel && !sessionModels.some((x) => x.id === sessionStartModel)}
							<option value={sessionStartModel}>{sessionStartModel}</option>
						{/if}
					</select>
				</div>
			{/snippet}
			{@render group(
				m["workspace.agents.start_title"](),
				m["workspace.agents.start_lede"](),
				startBody
			)}

			{#snippet rowsBody()}
				<fieldset class="flex flex-col divide-y divide-line">
					<legend class="sr-only">{m["workspace.agents.rows"]()}</legend>
					{#if noDecisionModel}
						<p class="{NOTICE_WARN} m-4 mb-3" data-testid="agents-reviewer-disabled">
							{m["code.auto.no_model"]()}
						</p>
					{/if}
					{#each PERMISSION_CLASSES as c (c)}
						<div class="grid gap-x-4 gap-y-1 px-4 py-2.5 sm:grid-cols-[10rem_1fr] sm:items-start">
							<span class="text-sm"
								>{c === "agents" ? m["workspace.agents.row_agents"]() : className(c)}</span
							>
							<div>
								{#if c === "loop"}
									<span class="text-sm text-ink-muted" data-testid="agents-row-loop"
										>{m["workspace.agents.row.you"]()} · {m[
											"workspace.agents.row.loop_fixed"
										]()}</span
									>
								{:else}
									<div
										role="radiogroup"
										aria-label={className(c)}
										class="flex flex-wrap gap-x-4 gap-y-1 text-sm max-sm:gap-y-2"
									>
										{#each offered(c) as who (who)}
											<label
												class="flex items-center gap-1.5 max-sm:min-h-8"
												title={who === "reviewer" && noDecisionModel
													? m["code.auto.no_model"]()
													: undefined}
											>
												<input
													type="radio"
													name="row-{c}"
													value={who}
													disabled={who === "reviewer" && noDecisionModel}
													checked={perClass[c] === who}
													onchange={() => (perClass[c] = who)}
													data-testid="agents-row-{c}-{who}"
												/>
												{answerLabel(who)}
											</label>
											{#if c === SECRET_RULES_CLASS && who === "rules"}
												{@render rulesInfo()}
											{/if}
										{/each}
									</div>
									{#if c === SECRET_RULES_CLASS && perClass[c] === "rules"}
										<p
											class="mt-1 text-xs text-ink-muted"
											data-testid="agents-row-outside-rules-help"
										>
											{m["workspace.agents.row.rules_help"]()}
										</p>
									{/if}
									{#if c === "secrets"}
										<p class="mt-1 text-xs text-ink-muted" data-testid="agents-row-secrets-help">
											{m["workspace.agents.row.secrets_help"]()}
										</p>
									{/if}
									{#if noDecisionModel && perClass[c] === "reviewer"}
										<p class="mt-1 text-xs text-warn" data-testid="agents-row-{c}-asks">
											{m["workspace.agents.row.reviewer_asks"]()}
										</p>
									{/if}
								{/if}
							</div>
						</div>
					{/each}
				</fieldset>
				<div class="p-4">
					<p class="text-xs text-ink-muted">{m["workspace.agents.rows_detail"]()}</p>
					<details class="mt-2" data-testid="agents-always">
						<summary class="cursor-pointer text-sm underline"
							>{m["workspace.agents.rows_always"]()}</summary
						>
						<p class="mt-1.5 text-xs text-ink-muted">{m["workspace.agents.escalate_list"]()}</p>
						<p class="mt-1.5 text-xs text-ink-muted" data-testid="agents-never-review">
							{m["workspace.agents.never_review"]()}
						</p>
					</details>
				</div>
			{/snippet}
			{@render group(m["workspace.agents.rows"](), m["workspace.agents.rows_lede"](), rowsBody)}

			{#snippet reviewerBody()}
				<label class="flex items-start gap-2 p-4 text-sm">
					<input
						type="checkbox"
						bind:checked={enabled}
						class="mt-0.5"
						data-testid="agents-enabled"
					/>
					<span>
						<span class="font-medium">{m["workspace.agents.enabled"]()}</span>
						<span class="block text-xs text-ink-muted"
							>{m["workspace.agents.enabled_detail"]()}</span
						>
					</span>
				</label>

				<div class="flex flex-col gap-1.5 p-4">
					<label for="agents-model" class="text-sm font-medium"
						>{m["workspace.agents.model"]()}</label
					>
					{#if decisionModels.length === 0}
						<p class="text-xs text-ink-muted" data-testid="agents-no-models">
							{catalogue === "unreachable"
								? m["workspace.agents.model_unreachable"]()
								: catalogue === "no_gateway"
									? m["workspace.agents.model_no_gateway"]()
									: m["workspace.agents.model_none"]()}
						</p>
						{#if modelId}<p class="text-sm">
								{m["workspace.agents.model_current"]({ model: modelId })}
							</p>{/if}
					{:else}
						<select id="agents-model" bind:value={modelId} class="{SELECT_NATIVE} sm:max-w-xs">
							<option value="">{m["workspace.agents.model_choose"]()}</option>
							{#each decisionModels as id (id)}
								<option value={id}>{id}</option>
							{/each}
						</select>
					{/if}
				</div>

				<div class="flex flex-col gap-1.5 p-4">
					<label for="agents-threshold" class="text-sm font-medium"
						>{m["workspace.agents.threshold"]()}</label
					>
					<input
						id="agents-threshold"
						type="number"
						min={THRESHOLD_MIN}
						max={THRESHOLD_MAX}
						step="0.01"
						bind:value={threshold}
						class="{INPUT} w-28"
						aria-invalid={thresholdBad}
					/>
					<p class="text-xs text-ink-muted">
						{m["workspace.agents.threshold_detail"]({ min: THRESHOLD_MIN, max: THRESHOLD_MAX })}
					</p>
					{#if thresholdBad}
						<p class="text-sm text-danger" role="alert">
							{m["workspace.agents.threshold_bad"]({ min: THRESHOLD_MIN, max: THRESHOLD_MAX })}
						</p>
					{/if}
				</div>
			{/snippet}
			{@render group(
				m["workspace.agents.reviewer_title"](),
				m["workspace.agents.reviewer_lede"](),
				reviewerBody
			)}

			{#snippet policyBody()}
				<div class="flex flex-col gap-1.5 p-4">
					<div class="flex flex-wrap items-center gap-x-2 gap-y-1">
						<label for="agents-instructions" class="text-sm font-medium"
							>{m["workspace.agents.instructions"]()}</label
						>
						<span
							class="rounded-full border border-line px-2 py-0.5 text-xs text-ink-muted"
							data-testid="agents-policy-indicator"
							data-custom={isDefault ? "false" : "true"}
						>
							{isDefault
								? m["workspace.agents.instructions_default"]()
								: m["workspace.agents.instructions_custom"]()}
						</span>
						<button
							type="button"
							class="ml-auto text-sm underline disabled:no-underline disabled:opacity-50"
							onclick={() => (instructions = frame?.defaultInstructions ?? "")}
							disabled={isDefault && instructions.trim() === defaultText}
							data-testid="agents-policy-reset"
						>
							{m["workspace.agents.instructions_reset"]()}
						</button>
					</div>
					<p class="text-xs text-ink-muted">{m["workspace.agents.instructions_detail"]()}</p>
					<textarea
						id="agents-instructions"
						rows="10"
						bind:value={instructions}
						class="{INPUT} font-mono"
						aria-invalid={Boolean(marker) || tooLong}
					></textarea>
					<p
						class="text-xs {tooLong ? 'text-danger' : 'text-ink-faint'}"
						data-testid="agents-count"
					>
						{m["workspace.agents.count"]({ n: instructions.trim().length, max: INSTRUCTIONS_MAX })}
					</p>
					{#if !instructions.trim()}
						<p class="text-xs text-ink-muted" data-testid="agents-policy-empty">
							{m["workspace.agents.instructions_empty"]()}
						</p>
					{:else if isDefault}
						<p class="text-xs text-ink-muted">{m["workspace.agents.instructions_follows"]()}</p>
					{/if}
					{#if marker}
						<p class="text-sm text-danger" role="alert">
							{m["workspace.agents.marker"]({ marker: marker.trim() })}
						</p>
					{/if}
				</div>

				{#if frame}
					<details class="p-4" data-testid="agents-how">
						<summary class="cursor-pointer text-sm font-medium"
							>{m["workspace.agents.how_title"]()}</summary
						>
						<div class="mt-2 flex flex-col gap-1.5">
							<p class="text-xs text-ink-muted" data-testid="agents-threshold-mechanics">
								{m["workspace.agents.threshold_mechanics"]({
									threshold: Number.isFinite(threshold) ? threshold.toFixed(2) : "?",
								})}
							</p>
							<p class="text-xs text-ink-muted">{m["workspace.agents.frame_intro"]()}</p>
							<div class="rounded-md {FRAME}" data-testid="agents-frame-top">
								<span class="mb-0.5 block font-sans font-medium"
									>{m["workspace.agents.frame_top_label"]()}</span
								>
								<span class="break-words whitespace-pre-wrap">{frame.top}</span>
							</div>
							<div class="rounded-md {FRAME}" data-testid="agents-frame-bottom">
								<span class="mb-0.5 block font-sans font-medium"
									>{m["workspace.agents.frame_bottom_label"]()}</span
								>
								<span class="break-words whitespace-pre-wrap">{frame.bottom}</span>
							</div>
							<div class="mt-2 flex flex-col gap-1.5" data-testid="agents-sees">
								<h4 class="text-sm font-medium">{m["workspace.agents.sees_title"]()}</h4>
								<p class="text-xs text-ink-muted">{m["workspace.agents.sees_detail"]()}</p>
								<p class="text-xs text-ink-muted">
									{m["workspace.agents.sees_example"]({
										command: frame.exampleWithContext.command,
									})}
								</p>
								<pre
									class="{FRAME} rounded-md break-words whitespace-pre-wrap"
									data-testid="agents-sees-example">{frame.exampleWithContext.input}</pre>
							</div>
						</div>
					</details>
				{/if}

				<div class="flex flex-col gap-2 p-4">
					<div class="flex flex-wrap items-center gap-2">
						<button
							type="button"
							class={BTN2}
							onclick={runTest}
							disabled={testing || !modelId || invalid}
							data-testid="agents-test"
						>
							{testing ? m["workspace.agents.test.running"]() : m["workspace.agents.test.button"]()}
						</button>
					</div>
					<p class="text-xs text-ink-muted">{m["workspace.agents.test.detail"]()}</p>
					{#if testFailure}<p class="text-sm text-danger" role="alert">{testFailure}</p>{/if}
					{#if testReport}
						{@const keyCases = testReport.cases.filter((c) => c.key)}
						{@const examples = testReport.cases.filter((c) => !c.key)}
						<div data-testid="agents-test-report" class="text-sm">
							<p class="font-medium">
								{testReport.passed
									? m["workspace.agents.test.passed"]()
									: m["workspace.agents.test.not_passed"]()}
							</p>
							<h4 class="mt-2 font-medium">{m["workspace.agents.test.key_title"]()}</h4>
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
								<h4 class="mt-3 font-medium">{m["workspace.agents.test.examples_title"]()}</h4>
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
			{/snippet}
			{@render group(m["workspace.agents.policy_title"](), null, policyBody)}

			<div class="flex flex-wrap items-center gap-3">
				<button
					type="button"
					class={BTN}
					onclick={save}
					disabled={busy || !dirty || invalid}
					data-testid="agents-save"
				>
					{busy ? m["workspace.agents.saving"]() : m["workspace.agents.save"]()}
				</button>
				{#if failure}<p class="text-sm text-danger" role="alert">{failure}</p>{/if}
				{#if note}<p class="text-sm text-ok" role="status">{note}</p>{/if}
			</div>
		{/if}
	</section>

	<RelayedCoordination />

	<LocalAgentConnectors />
</div>
