<script lang="ts">
	import { useRevealAsk } from "#lib/utils/scroll/revealAsk.ts";
	import { visibleInterval } from "#lib/utils/visibleInterval.ts";
	import { m } from "#lib/paraglide/messages.js";
	import Rich from "#lib/i18n/Rich.svelte";
	import { questionSummary } from "#lib/utils/questionSummary.ts";
	import { MAX_OTHER_CHARS } from "#lib/types/McpElicitation.ts";
	import type {
		ElicitationAction,
		ElicitationField,
		ElicitationRequestPayload,
		ElicitationValue,
	} from "#lib/types/McpElicitation.ts";
	import type { MessageElicitationResolvedUpdate } from "#lib/types/MessageUpdate.ts";
	import LucideExternalLink from "~icons/lucide/external-link";
	import LucideChevronRight from "~icons/lucide/chevron-right";
	import BlockWrapper from "./BlockWrapper.svelte";
	import { sendElicitationAnswer } from "#lib/utils/sendElicitationAnswer.ts";
	import { isCatchAllLabel } from "#lib/utils/questionOptions.ts";
	import { registerQuestion, unregisterQuestion } from "#lib/stores/pendingQuestion.ts";
	import { forDateInput } from "#lib/utils/elicitationDate.ts";

	interface Props {
		conversationId: string;
		request: ElicitationRequestPayload;
		/** Epoch ms; absent for a 2026-era prompt, which nothing is waiting on. */
		expiresAt?: number;
		resolved?: MessageElicitationResolvedUpdate;
	}

	let { conversationId, request, expiresAt, resolved }: Props = $props();

	const fields = $derived(request.fields ?? []);

	function initialValues(source: ElicitationField[]): Record<string, ElicitationValue> {
		const out: Record<string, ElicitationValue> = {};
		for (const field of source) {
			if (field.kind === "boolean") {
				out[field.name] = field.default ?? false;
			} else if (field.kind === "select" && field.multiple) {
				out[field.name] = Array.isArray(field.default) ? [...field.default] : [];
			} else if (field.kind === "select") {
				out[field.name] = typeof field.default === "string" ? field.default : "";
			} else if (
				field.kind === "string" &&
				(field.format === "date" || field.format === "date-time") &&
				field.default !== undefined
			) {
				out[field.name] = forDateInput(field.default, field.format);
			} else {
				// Kept as a string while typing; parsed back on submit.
				out[field.name] = field.default !== undefined ? String(field.default) : "";
			}
		}
		return out;
	}

	// Seeded once: re-deriving would discard whatever the user has typed.
	// svelte-ignore state_referenced_locally
	let values = $state<Record<string, ElicitationValue>>(initialValues(request.fields ?? []));
	/** Optional fields the user actually interacted with; see `payload`. */
	let touched = $state(new Set<string>());
	let submitting = $state(false);
	let error = $state<string | null>(null);
	/** Settles the form without waiting for the run to echo the outcome back. */
	let submitted = $state<ElicitationAction | null>(null);

	let now = $state(Date.now());
	let outcome = $derived(resolved?.action ?? submitted);
	let expired = $derived(!outcome && expiresAt !== undefined && now >= expiresAt);
	let open = $derived(!outcome && !expired);
	/** Drawn by the composer instead; this component still renders the settled row. */
	let liftedToComposer = $derived(open && request.source === "assistant");

	$effect(() => {
		if (!liftedToComposer) return;
		registerQuestion(conversationId, request);
		// Removed on settling and on unmount, so switching conversations cannot leave a
		// question hanging over a chat it was never asked in.
		return () => unregisterQuestion(request.elicitationId);
	});

	$effect(() => {
		if (!open || expiresAt === undefined) return;
		const period = expiresAt - now > 120_000 ? 30_000 : 1_000;
		return visibleInterval(() => (now = Date.now()), period);
	});

	let timeLeft = $derived.by(() => {
		if (expiresAt === undefined) return "";
		const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000));
		if (seconds >= 3_600)
			return m["chat.elicitation.hours_left"]({ count: Math.floor(seconds / 3_600) });
		if (seconds >= 120)
			return m["chat.elicitation.minutes_left"]({ count: Math.floor(seconds / 60) });
		return m["chat.elicitation.seconds_left"]({ count: seconds });
	});

	/** Hosts that only exist inside a network the user did not choose to expose. */
	const isPrivateHost = (host: string) =>
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host.endsWith(".local") ||
		host.endsWith(".internal") ||
		host === "::1" ||
		host === "[::1]" ||
		/^127\./.test(host) ||
		/^10\./.test(host) ||
		/^192\.168\./.test(host) ||
		/^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
		/^169\.254\./.test(host);

	/** The spec asks clients to flag ambiguous or suspicious link targets, punycode included. */
	let urlWarnings = $derived.by(() => {
		if (!request.url) return [];
		let parsed: URL;
		try {
			parsed = new URL(request.url);
		} catch {
			return [m["chat.elicitation.url_unreadable"]()];
		}
		const out: string[] = [];
		if (/(^|\.)xn--/i.test(parsed.hostname)) {
			out.push(m["chat.elicitation.url_lookalike"]());
		}
		if (parsed.protocol !== "https:") out.push(m["chat.elicitation.url_insecure"]());
		if (isPrivateHost(parsed.hostname)) out.push(m["chat.elicitation.url_private"]());
		return out;
	});

	let linkHost = $derived.by(() => {
		if (!request.url) return "";
		try {
			return new URL(request.url).host;
		} catch {
			return request.url;
		}
	});

	const textValue = (name: string): string => {
		const value = values[name];
		return typeof value === "string" || typeof value === "number" ? String(value) : "";
	};

	const isChecked = (name: string): boolean => values[name] === true;

	const pickedCount = (name: string): number => {
		const value = values[name];
		return Array.isArray(value) ? value.length : 0;
	};

	const isPicked = (name: string, option: string): boolean => {
		const value = values[name];
		return Array.isArray(value) && value.includes(option);
	};

	/** A control character, so it can never collide with a label the model or a server sent. */
	const OTHER = "\u0000other";
	/**
	 * The option the ask itself offered as its catch-all, if any: the built-in
	 * free-text entry takes its place (and label) instead of standing beside it.
	 */
	const catchAllOption = (field: ElicitationField) =>
		field.kind === "select" ? field.options.find((o) => isCatchAllLabel(o.label)) : undefined;
	const fieldOptions = (field: ElicitationField) => {
		if (field.kind !== "select") return [];
		const catchAll = catchAllOption(field);
		return catchAll ? field.options.filter((o) => o !== catchAll) : field.options;
	};
	const otherLabel = (field: ElicitationField) =>
		catchAllOption(field)?.label ?? m["chat.ask.other"]();
	let otherText = $state<Record<string, string>>({});
	const otherPicked = (field: ElicitationField) =>
		field.kind === "select" &&
		(field.multiple ? isPicked(field.name, OTHER) : values[field.name] === OTHER);
	const resolveOther = (name: string, value: string) =>
		value === OTHER ? (otherText[name] ?? "").trim() : value;

	function setOtherText(name: string, text: string) {
		otherText = { ...otherText, [name]: text };
		touched = new Set(touched).add(name);
	}

	function set(name: string, value: ElicitationValue) {
		values = { ...values, [name]: value };
		touched = new Set(touched).add(name);
	}

	function toggleOption(name: string, option: string, checked: boolean) {
		const current = Array.isArray(values[name]) ? (values[name] as string[]) : [];
		set(name, checked ? [...current, option] : current.filter((v) => v !== option));
	}

	function payload(): Record<string, ElicitationValue> {
		const out: Record<string, ElicitationValue> = {};
		for (const field of fields) {
			const value = values[field.name];
			if (value === "" || value === undefined || value === null) continue;
			// A checkbox nobody touched is not an answer of "false" — leaving it out lets
			// the server apply its own default.
			if (
				field.kind === "boolean" &&
				!field.required &&
				field.default === undefined &&
				!touched.has(field.name)
			) {
				continue;
			}
			if (field.kind === "number") {
				const parsed = typeof value === "number" ? value : Number(value);
				if (Number.isFinite(parsed)) out[field.name] = parsed;
				continue;
			}
			// `datetime-local` has no offset, but the schema asked for RFC 3339.
			if (field.kind === "string" && field.format === "date-time" && typeof value === "string") {
				const parsed = new Date(value);
				if (!Number.isNaN(parsed.getTime())) out[field.name] = parsed.toISOString();
				continue;
			}
			if (field.kind === "select" && field.allowOther) {
				if (Array.isArray(value)) {
					const resolved = value.map((v) => resolveOther(field.name, v)).filter(Boolean);
					if (resolved.length > 0) out[field.name] = resolved;
					continue;
				}
				const resolved = resolveOther(field.name, String(value));
				if (resolved) out[field.name] = resolved;
				continue;
			}
			out[field.name] = value;
		}
		return out;
	}

	/** Submitting a blank "Other" would drop the answer silently, so stop before sending. */
	function missingOtherText(): boolean {
		return fields.some((field) => otherPicked(field) && !(otherText[field.name] ?? "").trim());
	}

	async function send(action: ElicitationAction) {
		if (submitting || !open) return;
		if (action === "accept" && missingOtherText()) {
			error = m["chat.elicitation.other_needed"]();
			return;
		}
		submitting = true;
		error = null;
		const result = await sendElicitationAnswer({
			conversationId,
			elicitationId: request.elicitationId,
			action,
			...(action === "accept" && request.mode === "form" ? { content: payload() } : {}),
		});
		submitting = false;
		if (!result.ok) {
			error = result.error;
			return;
		}
		submitted = action;
	}

	// Submitting through the form is what runs the browser's own field validation.
	const formId = $derived(`elicit-form-${request.elicitationId}`);

	let showAnswers = $state(false);

	/** What was submitted: from this session if we just sent it, else from the transcript. */
	let answered = $derived(resolved?.content ?? (submitted === "accept" ? payload() : undefined));

	let summary = $derived(questionSummary(request, answered));

	let settledLabel = $derived.by(() => {
		if (outcome === "accept")
			return request.mode === "url"
				? m["chat.elicitation.opened_link"]()
				: m["chat.elicitation.answered"]();
		if (outcome === "decline") return m["chat.elicitation.declined"]();
		if (resolved?.resolution === "aborted") return m["chat.elicitation.cancelled_reply"]();
		if (resolved?.resolution === "withdrawn")
			return request.source === "assistant"
				? m["chat.elicitation.no_longer_asked"]()
				: m["chat.elicitation.stopped_waiting"]({ server: request.server });
		if (expired || resolved?.resolution === "expired") return m["chat.elicitation.expired"]();
		return m["chat.elicitation.cancelled"]();
	});

	const labelFor = (name: string) => fields.find((f) => f.name === name)?.title ?? name;

	const shown = (value: ElicitationValue) =>
		Array.isArray(value) ? value.join(", ") : String(value);

	const inputClass =
		"w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm " +
		"focus:ring-2 focus:ring-gray-300 focus:outline-hidden";

	/** Brings the buttons above the composer when the card appears. */
	const revealAsk = useRevealAsk();
</script>

{#snippet code(text: string)}
	<code class="rounded-sm bg-sunken px-1 py-px font-mono text-ink-muted">{text}</code>
{/snippet}

{#if liftedToComposer}
	<!-- shown over the composer -->
{:else if !open}
	<BlockWrapper>
		<div class="flex max-w-full flex-col items-start gap-1 select-none">
			<button
				type="button"
				class="group/header flex max-w-full cursor-pointer items-center gap-1 text-left whitespace-nowrap focus:outline-hidden"
				onclick={() => (showAnswers = !showAnswers)}
				aria-label={showAnswers ? m["chat.elicitation.collapse"]() : m["chat.elicitation.expand"]()}
			>
				<span
					class="shrink-0 text-sm font-medium text-ink-faint transition-colors group-hover/header:text-gray-600 dark:group-hover/header:text-gray-300"
				>
					{settledLabel}{summary && outcome === "accept" ? ":" : ""}
				</span>
				{#if summary}
					<!-- The assistant's own question: say what was asked and chosen, not
					     which "server" asked (chat's has none; an agent's is no server). -->
					<span class="min-w-0 truncate text-sm text-ink-muted">{summary}</span>
				{:else if request.source !== "assistant"}
					<code
						class="min-w-0 truncate rounded-sm bg-sunken px-1 py-px font-mono text-xs text-ink-muted opacity-90"
						>{request.server}</code
					>
				{/if}
				<LucideChevronRight
					class="size-3.5 shrink-0 transition-all duration-200 group-hover/header:text-gray-600 dark:group-hover/header:text-gray-300 {showAnswers
						? 'rotate-90 text-ink-muted'
						: 'text-ink-faint'}"
				/>
			</button>
		</div>

		{#if showAnswers}
			<div class="mt-2 mb-4 space-y-3 text-ink-faint">
				<div class="space-y-1">
					<div class="text-xs font-semibold text-ink-faint uppercase">
						{m["chat.elicitation.asked"]()}
					</div>
					<p class="text-xs whitespace-pre-wrap">{request.message}</p>
					{#if request.url}
						<p class="font-mono text-xs break-all">{request.url}</p>
					{/if}
				</div>
				{#if answered && Object.keys(answered).length > 0}
					<div class="space-y-1">
						<div class="text-xs font-semibold text-ink-faint uppercase">
							{m["chat.elicitation.answered"]()}
						</div>
						<dl class="rounded-lg bg-sunken p-2 text-xs">
							{#each Object.entries(answered) as [name, value] (name)}
								<div class="flex gap-2 py-px">
									<dt class="shrink-0 font-medium text-ink-faint">
										{labelFor(name)}
									</dt>
									<dd class="min-w-0 break-words text-ink-muted">
										{shown(value)}
									</dd>
								</div>
							{/each}
						</dl>
					</div>
				{/if}
			</div>
		{/if}
	</BlockWrapper>
{:else}
	<BlockWrapper>
		<div class="rounded-xl border border-line bg-sunken p-4" data-ask-card={request.elicitationId}>
			<div class="flex flex-wrap items-baseline gap-x-2 gap-y-1">
				<span class="text-sm font-medium text-ink-muted">
					{request.mode === "url"
						? m["chat.elicitation.reply_needed"]()
						: m["chat.elicitation.question"]()}
				</span>
				{#if request.source !== "assistant"}
					<span class="text-xs text-ink-faint">
						<Rich
							parts={m["chat.elicitation.from"].parts({ server: request.server })}
							tags={{ code }}
						/>
					</span>
				{/if}
				{#if open}
					<span class="ml-auto text-xs text-ink-faint tabular-nums">
						{timeLeft}
					</span>
				{/if}
			</div>

			<p class="mt-2 text-sm whitespace-pre-wrap text-ink-muted">
				{request.message}
			</p>

			{#if request.mode === "url" && request.url}
				<div class="mt-3">
					<a
						href={request.url}
						target="_blank"
						rel="noopener noreferrer nofollow"
						class="inline-flex items-center gap-1.5 rounded-lg bg-gray-900 px-3 py-2 text-sm text-white hover:bg-hover"
					>
						<LucideExternalLink class="size-3.5" />
						{m["chat.elicitation.open_host"]({ host: linkHost })}
					</a>
					<p class="mt-1.5 font-mono text-xs break-all text-ink-faint">
						{request.url}
					</p>
					{#each urlWarnings as warning (warning)}
						<p class="mt-1.5 text-xs text-warn">{warning}</p>
					{/each}
				</div>
			{:else if fields.length > 0}
				<form
					id={formId}
					class="mt-3 space-y-3"
					onsubmit={(event) => {
						event.preventDefault();
						send("accept");
					}}
				>
					{#each fields as field (field.name)}
						{@const id = `elicit-${request.elicitationId}-${field.name}`}
						<div>
							{#if field.kind === "boolean"}
								<label class="flex items-start gap-2 text-sm text-ink-muted">
									<input
										{id}
										type="checkbox"
										checked={isChecked(field.name)}
										onchange={(event) => set(field.name, event.currentTarget.checked)}
										disabled={!open}
										class="mt-0.5"
									/>
									<span>{field.title ?? field.name}</span>
								</label>
							{:else}
								{@const grouped = field.kind === "select" && field.multiple}
								<svelte:element
									this={grouped ? "span" : "label"}
									id={`${id}-label`}
									for={grouped ? undefined : id}
									class="mb-1 block text-sm font-medium text-ink-muted"
								>
									{field.title ?? field.name}
									{#if field.required}<span class="text-danger">*</span>{/if}
								</svelte:element>
							{/if}

							{#if field.description}
								<p class="mb-1 text-xs text-ink-faint">{field.description}</p>
							{/if}

							{#if field.kind === "string"}
								<input
									{id}
									type={field.format === "email"
										? "email"
										: field.format === "date"
											? "date"
											: field.format === "date-time"
												? "datetime-local"
												: field.format === "uri"
													? "url"
													: "text"}
									value={textValue(field.name)}
									oninput={(event) => set(field.name, event.currentTarget.value)}
									required={field.required}
									minlength={field.minLength}
									maxlength={field.maxLength}
									disabled={!open}
									class={inputClass}
								/>
							{:else if field.kind === "number"}
								<input
									{id}
									type="number"
									value={textValue(field.name)}
									oninput={(event) => set(field.name, event.currentTarget.value)}
									required={field.required}
									min={field.minimum}
									max={field.maximum}
									step={field.integer ? 1 : "any"}
									disabled={!open}
									class={inputClass}
								/>
							{:else if field.kind === "select" && !field.multiple}
								<select
									{id}
									value={textValue(field.name)}
									onchange={(event) => set(field.name, event.currentTarget.value)}
									required={field.required}
									disabled={!open}
									class={inputClass}
								>
									<option value="" disabled={field.required}
										>{m["chat.elicitation.choose"]()}</option
									>
									{#each fieldOptions(field) as option (option.value)}
										<option value={option.value}>{option.label}</option>
									{/each}
									{#if field.allowOther}
										<option value={OTHER}>{otherLabel(field)}</option>
									{/if}
								</select>
							{:else if field.kind === "select"}
								{@const atLimit =
									field.maxItems !== undefined && pickedCount(field.name) >= field.maxItems}
								<div class="space-y-1" role="group" aria-labelledby={`${id}-label`}>
									{#each fieldOptions(field) as option (option.value)}
										{@const picked = isPicked(field.name, option.value)}
										<label class="flex items-center gap-2 text-sm text-ink-muted">
											<input
												type="checkbox"
												value={option.value}
												checked={picked}
												onchange={(event) =>
													toggleOption(field.name, option.value, event.currentTarget.checked)}
												disabled={!open || (atLimit && !picked)}
											/>
											{option.label}
										</label>
									{/each}
									{#if field.allowOther}
										{@const picked = isPicked(field.name, OTHER)}
										<label class="flex items-center gap-2 text-sm text-ink-muted">
											<input
												type="checkbox"
												checked={picked}
												onchange={(event) =>
													toggleOption(field.name, OTHER, event.currentTarget.checked)}
												disabled={!open || (atLimit && !picked)}
											/>
											{otherLabel(field)}
										</label>
									{/if}
									{#if field.maxItems !== undefined}
										<p class="text-xs text-ink-faint">
											{field.minItems
												? m["chat.elicitation.up_to_min"]({
														max: field.maxItems,
														min: field.minItems,
													})
												: m["chat.elicitation.up_to"]({ max: field.maxItems })}
										</p>
									{/if}
								</div>
							{/if}
							{#if otherPicked(field)}
								<input
									type="text"
									value={otherText[field.name] ?? ""}
									oninput={(event) => setOtherText(field.name, event.currentTarget.value)}
									maxlength={MAX_OTHER_CHARS}
									disabled={!open}
									placeholder={m["chat.ask.other_placeholder"]()}
									aria-label={m["chat.elicitation.own_answer"]({ name: field.title ?? field.name })}
									class={`mt-2 ${inputClass}`}
								/>
							{/if}
						</div>
					{/each}
				</form>
			{/if}

			{#if error}
				<p class="mt-3 text-xs text-danger">{error}</p>
			{/if}

			{#if open}
				<div class="mt-4 flex flex-wrap gap-2" use:revealAsk>
					{#if request.mode === "form" && fields.length > 0}
						<button
							type="submit"
							form={formId}
							disabled={submitting}
							class="rounded-lg bg-gray-900 px-3 py-1.5 text-sm text-white hover:bg-hover disabled:opacity-50"
						>
							{m["chat.elicitation.send"]()}
						</button>
					{:else}
						<button
							type="button"
							onclick={() => send("accept")}
							disabled={submitting}
							class="rounded-lg bg-gray-900 px-3 py-1.5 text-sm text-white hover:bg-hover disabled:opacity-50"
						>
							{m["chat.elicitation.done"]()}
						</button>
					{/if}
					<button
						type="button"
						onclick={() => send("decline")}
						disabled={submitting}
						class="rounded-lg border border-line px-3 py-1.5 text-sm text-ink-muted hover:bg-hover disabled:opacity-50"
					>
						{m["chat.elicitation.decline"]()}
					</button>
					<!-- Distinct from Decline: the spec requires a way to dismiss without choosing. -->
					<button
						type="button"
						onclick={() => send("cancel")}
						disabled={submitting}
						class="rounded-lg px-3 py-1.5 text-sm text-ink-faint hover:bg-hover disabled:opacity-50"
					>
						{m["chat.elicitation.dismiss"]()}
					</button>
				</div>
			{/if}
		</div>
	</BlockWrapper>
{/if}
