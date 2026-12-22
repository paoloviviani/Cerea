<script lang="ts">
	import { useRevealAsk } from "#lib/utils/scroll/revealAsk.ts";
	import { visibleInterval } from "#lib/utils/visibleInterval.ts";
	import * as s from "#lib/components/overlay/styles.ts";
	import { m } from "#lib/paraglide/messages.js";
	import Rich from "#lib/i18n/Rich.svelte";
	import { getContext, untrack } from "svelte";
	import type { ElicitationAction, ElicitationRequestPayload } from "#lib/types/McpElicitation.ts";
	import type { MessageElicitationResolvedUpdate } from "#lib/types/MessageUpdate.ts";
	import LucideCheck from "~icons/lucide/check";
	import LucideX from "~icons/lucide/x";
	import LucideChevronRight from "~icons/lucide/chevron-right";
	import BlockWrapper from "./BlockWrapper.svelte";
	import { sendElicitationAnswer } from "#lib/utils/sendElicitationAnswer.ts";
	import {
		CONFIRM_ALWAYS_TAGS,
		RISK_LABELS,
		summarizeApproval,
		type RiskTag,
	} from "#lib/utils/approvalSummary.ts";
	import type { PermissionClass } from "#lib/types/machineProtocol.ts";
	import type { RelayCardView } from "#lib/types/CodeRelay.ts";
	import { isDetailsOpen, setDetailsOpen } from "#lib/stores/approvalDetails.ts";
	import { recurrenceText } from "#lib/utils/scheduleFormat.ts";
	import type { Recurrence } from "#lib/types/Schedule.ts";
	import { ALWAYS_CAPPED, type AlwaysCapped } from "#lib/utils/alwaysCappedContext.ts";
	import {
		ALWAYS_ASKS_KEYS,
		firstTurnHint,
		firstTurnLabel,
		FIRST_TURN_SUBAGENT,
		type FirstTurnSubagent,
	} from "#lib/utils/firstTurnSubagent.ts";

	/**
	 * The tool-approval gate (ADR 0075): a dedicated card, not the generic
	 * `ElicitationForm` select — an approval needs exactly three buttons
	 * (accept once, accept for longer, deny), never a dropdown. Wired the
	 * same way as any other elicitation: `sendElicitationAnswer` posts to the
	 * same endpoint, with the scope carried in `content`.
	 */
	interface Props {
		conversationId: string;
		request: ElicitationRequestPayload;
		expiresAt?: number;
		resolved?: MessageElicitationResolvedUpdate;
		/**
		 * Pluggable answer path: when set, the card answers through it instead
		 * of `sendElicitationAnswer`, and the second button reads "Always
		 * allow (this session)" rather than "Allow for this conversation" — the
		 * caller owns the semantics (the coding-agent surface answers a daemon
		 * permission through its own forwarder; `scope: "always"` there asks the
		 * machine for an exception for this session, which the Permissions line
		 * lists and can remove — not a conversation-scoped grant).
		 */
		onanswer?: (
			action: ElicitationAction,
			scope?: "always"
		) => Promise<{ ok: boolean; error?: string; note?: string }>;
		/** The allow button's label; the agent path approves a single request. */
		approveLabel?: string;
	}

	let {
		conversationId,
		request,
		expiresAt,
		resolved,
		onanswer,
		approveLabel = m["chat.approval.allow_once"](),
	}: Props = $props();

	const toolApproval = $derived(request.toolApproval);
	/** A browsing sub-agent's ask (ADR 0116): the sentence, the site, a picture of the element. */
	const browse = $derived(onanswer === undefined ? request.browse : undefined);
	const BROWSE_REASONS: Record<string, () => string> = {
		submit: m["chat.approval.browse.reason.submit"],
		verb: m["chat.approval.browse.reason.verb"],
		download: m["chat.approval.browse.reason.download"],
		"new-domain": m["chat.approval.browse.reason.new-domain"],
		"unknown-element": m["chat.approval.browse.reason.unknown-element"],
		"bad-url": m["chat.approval.browse.reason.bad-url"],
		clipboard: m["chat.approval.browse.reason.clipboard"],
		"user-tab": m["chat.approval.browse.reason.user-tab"],
		upload: m["chat.approval.browse.reason.upload"],
		script: m["chat.approval.browse.reason.script"],
		dialog: m["chat.approval.browse.reason.dialog"],
		drag: m["chat.approval.browse.reason.drag"],
	};
	const browseReason = $derived(browse?.reason ? BROWSE_REASONS[browse.reason]?.() : undefined);

	/**
	 * The agent path's "always" for a file edit is scoped by the machine to the
	 * file(s) of this ask (never the agent's own `*`): the button says so.
	 */
	let alwaysLabel = $derived(
		toolApproval?.tool === "edit" ? m["chat.approval.always_edits"]() : m["chat.approval.always"]()
	);

	let submitting = $state<"once" | "conversation" | "always" | "site" | "task" | "deny" | null>(
		null
	);
	let error = $state<string | null>(null);
	/** Settles the card without waiting for the run to echo the outcome back. */
	let submitted = $state<ElicitationAction | null>(null);

	let now = $state(Date.now());
	let outcome = $derived(resolved?.action ?? submitted);
	let expired = $derived(!outcome && expiresAt !== undefined && now >= expiresAt);
	let open = $derived(!outcome && !expired);

	$effect(() => {
		if (!open || expiresAt === undefined) return;
		const period = expiresAt - now > 120_000 ? 30_000 : 1_000;
		return visibleInterval(() => (now = Date.now()), period);
	});

	let timeLeft = $derived.by(() => {
		if (expiresAt === undefined) return "";
		const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000));
		if (seconds >= 3_600)
			return m["chat.approval.wait_hours"]({ count: Math.floor(seconds / 3_600) });
		if (seconds >= 120) return m["chat.approval.wait_minutes"]({ count: Math.floor(seconds / 60) });
		return m["chat.approval.wait_seconds"]({ count: seconds });
	});

	let showArgs = $state(false);
	/** Open card: the raw command or JSON behind "Show details". */
	let showDetails = $state(untrack(() => isDetailsOpen(conversationId, request.elicitationId)));
	// Kept outside the card: the message id swap after the first turn remounts it.
	$effect(() => setDetailsOpen(conversationId, request.elicitationId, showDetails));
	/** A risky "always allow" asks once more before it is sent. */
	let confirmingAlways = $state(false);

	/**
	 * Who is asking: a subagent's approval carries the child's session (set
	 * by the coding-agent stream bridge, never by chat) — the card names it
	 * ("Subagent ‹title›"), since the tool and its args alone do not say
	 * which session is blocked on this click.
	 */
	let subagentLabel = $derived.by(() => {
		// One of the chat's own helpers (ADR 0147): named, so it is plain the ask is not the assistant's.
		const helper = request.helper;
		if (helper) {
			const title = helper.title.trim();
			return helper.kind === "research"
				? m["chat.approval.helper_research"]()
				: title
					? m["chat.approval.helper_named"]({ title })
					: m["chat.approval.helper"]();
		}
		if (!request.childSessionId) return null;
		const title = request.childTitle?.trim();
		return title ? m["chat.approval.subagent_named"]({ title }) : m["chat.approval.subagent"]();
	});

	/** Set when the machine said the ask was already answered (by itself, for a
	 * subagent its root allows, or by another client): not an error, and the
	 * click's own verb would be a lie on the settled row. */
	let alreadyAnswered = $state<string | null>(null);
	/** Brings the buttons above the composer when the card appears. */
	const revealAsk = useRevealAsk();

	let settledLabel = $derived.by(() => {
		if (alreadyAnswered && !resolved) return alreadyAnswered;
		if (resolved?.note) return resolved.note;
		if (outcome === "accept") return m["chat.approval.allowed"]();
		if (outcome === "decline") return m["chat.approval.denied"]();
		if (resolved?.resolution === "expired" || expired) return m["chat.approval.timed_out"]();
		if (resolved?.resolution === "aborted") return m["chat.approval.cancelled"]();
		if (resolved?.resolution === "withdrawn") return m["chat.approval.withdrawn"]();
		return m["chat.approval.denied"]();
	});

	async function send(
		action: ElicitationAction,
		scope?: "once" | "conversation" | "always" | "site" | "task"
	) {
		if (submitting || !open) return;
		submitting = scope ?? "deny";
		error = null;
		if (onanswer) {
			const result = await onanswer(action, scope === "always" ? "always" : undefined);
			submitting = null;
			if (!result.ok) {
				error = result.error ?? m["chat.approval.no_answer"]();
				return;
			}
			if (result.note) alreadyAnswered = result.note;
			submitted = action;
			return;
		}
		const result = await sendElicitationAnswer({
			conversationId,
			elicitationId: request.elicitationId,
			action,
			...(scope ? { content: { scope } } : {}),
		});
		submitting = null;
		if (!result.ok) {
			error = result.error;
			return;
		}
		submitted = action;
	}

	/**
	 * galopin's own approvals (`session_spawn`, `session_send`, `session_read`; PROTOCOL.md §6
	 * "Agent tools") are recognised by the request itself, never by the tool's
	 * name, exactly as the machine does. They read as a person-facing summary
	 * of what the model is about to do — the whole prompt or message, since a
	 * truncated preview would approve text the person never saw — and offer no
	 * "always": the machine never remembers one, so a button for it would lie.
	 * Only on the agent surface (`onanswer`): in chat the args are a model's own
	 * tool arguments, which may say anything.
	 */
	const galopin = $derived(onanswer !== undefined && toolApproval?.args?.galopin === true);
	/** The ceiling holds this tool below allow: a new subagent's first turn
	 * asks anyway there, so the first-turn chip is not drawn (see
	 * `alwaysCappedContext`). The "Always allow" button is NOT hidden by it: a
	 * human's "always" is stored by the machine even where the class asks. */
	const alwaysCapped = getContext<AlwaysCapped | undefined>(ALWAYS_CAPPED);
	/** A new subagent's first turn asks whatever the setting is (see
	 * `firstTurnSubagent`): say so, so the ask does not read as the setting
	 * being ignored. Only on the agent surface, where a provider is above. */
	const firstTurn = getContext<FirstTurnSubagent | undefined>(FIRST_TURN_SUBAGENT);
	const askingChild = $derived(
		onanswer ? (request.childSessionId ?? firstTurn?.childId) : undefined
	);
	$effect(() => {
		if (askingChild && open) firstTurn?.ensure(askingChild, request.elicitationId);
	});
	const firstTurnChip = $derived(
		askingChild !== undefined &&
			firstTurn?.isFirst(askingChild, request.elicitationId) === true &&
			// The chip explains a surprise, so it draws only where one
			// exists: the root on Allow (under Ask everything asks anyway),
			// a key the ceiling leaves alone (a capped key asks every turn,
			// and the machine-limit wording already explains it), and never
			// a key that asks under every setting. Unknown root mode draws
			// nothing rather than guessing.
			firstTurn?.rootMode === "allow" &&
			!(alwaysCapped?.(toolApproval?.tool ?? "") ?? false) &&
			(toolApproval?.tool === undefined || !ALWAYS_ASKS_KEYS.has(toolApproval.tool))
	);
	/** The loop brake is once-only: an "always" on "you are repeating yourself"
	 * is meaningless, so the machine keeps it once and the card does not offer it. */
	const onceOnly = $derived(toolApproval?.tool === "doom_loop");
	type Fact = { label: string; value: string; long?: boolean };
	const galopinFacts = $derived.by((): Fact[] => {
		const args = toolApproval?.args;
		if (!galopin || !args) return [];
		const text = (value: unknown) => (typeof value === "string" ? value : "");
		const facts: Fact[] = [];
		if (toolApproval?.tool === "session_spawn") {
			facts.push({ label: m["chat.approval.fact.title"](), value: text(args.title) });
			facts.push({ label: m["chat.approval.fact.mode"](), value: text(args.modeId) });
			facts.push({
				label: m["chat.approval.fact.model"](),
				value: text(args.modelId) || m["chat.approval.fact.session_model"](),
			});
			// A profile is a name and a model: the card names it, and the Model
			// line above shows the model it chose.
			if (text(args.profile))
				facts.push({ label: m["chat.approval.fact.profile"](), value: text(args.profile) });
			if (text(args.committee))
				facts.push({
					label: m["chat.approval.fact.part_of"](),
					value: m["chat.approval.fact.committee"](),
				});
			facts.push({ label: m["chat.approval.fact.prompt"](), value: text(args.prompt), long: true });
		} else if (toolApproval?.tool === "session_read") {
			const target = args.target as { title?: unknown } | undefined;
			facts.push({ label: m["chat.approval.fact.session"](), value: text(target?.title) });
			if (typeof args.last === "number")
				facts.push({
					label: m["chat.approval.fact.reads"](),
					value: m["chat.approval.fact.reads_value"]({ count: args.last }),
				});
		} else if (toolApproval?.tool === "session_send") {
			const target = args.target as { title?: unknown } | undefined;
			if (args.fromSubagent === true) {
				// A task subagent reporting sideways: galopin cards every send it
				// makes, because its final message is its report to its parent.
				const parent = text(args.parentTitle);
				facts.push({
					label: m["chat.approval.fact.from"](),
					value: parent
						? m["chat.approval.fact.from_parent"]({ parent })
						: m["chat.approval.fact.from_unnamed"](),
				});
			}
			facts.push({ label: m["chat.approval.fact.to"](), value: text(target?.title) });
			facts.push({ label: m["chat.approval.fact.message"](), value: text(args.text), long: true });
			if (typeof args.hop === "number")
				facts.push({
					label: m["chat.approval.fact.hop"](),
					value:
						args.hop > 3
							? m["chat.approval.fact.hop_passed"]({ hop: args.hop })
							: m["chat.approval.fact.hop_of"]({ hop: args.hop }),
				});
		}
		return facts.filter((fact) => fact.value !== "");
	});

	/**
	 * A call to another of the user's computers (ADR 0121): the agent wants to message, read or start
	 * a session on one. The card is drawn from Cerea's own record, which the server puts in
	 * `args.relay` in place of anything the asking computer wrote; a request with no record reads
	 * `approvable: false` and offers no way to allow it. Only on the agent surface (`onanswer`), and
	 * never an "always": each use asks again.
	 */
	const relay = $derived.by((): RelayCardView | undefined => {
		if (onanswer === undefined) return undefined;
		const raw = toolApproval?.args?.relay;
		if (!raw || typeof raw !== "object") return undefined;
		return raw as RelayCardView;
	});
	const relayFacts = $derived(relay && relay.approvable ? relay : undefined);
	/** The message or prompt is cut at this many characters until the user asks for all of it. */
	const RELAY_PREVIEW = 600;
	let showAllText = $state(false);
	const relayBody = $derived(relayFacts?.op === "spawn" ? relayFacts.prompt : relayFacts?.text);
	const relayBodyShown = $derived(
		relayBody === undefined || showAllText || relayFacts?.op === "spawn"
			? (relayBody ?? "")
			: relayBody.slice(0, RELAY_PREVIEW)
	);
	const relayWord = (word: string | undefined) =>
		word === "plan"
			? m["chat.approval.relay.word.plan"]()
			: word === "ask"
				? m["chat.approval.relay.word.ask"]()
				: word === "auto"
					? m["chat.approval.relay.word.auto"]()
					: word === "allow"
						? m["chat.approval.relay.word.allow"]()
						: "";
	const relayTitle = $derived(
		relayFacts?.op === "read"
			? m["chat.approval.relay.title.read"]()
			: relayFacts?.op === "spawn"
				? m["chat.approval.relay.title.spawn"]()
				: m["chat.approval.relay.title.send"]()
	);

	/**
	 * The assistant's `schedule` proposal, on the same card: what will be made, in
	 * words, before the person says yes. Chat only (`onanswer` is the agent path), and
	 * no "for this conversation" button: a schedule is confirmed one at a time.
	 */
	const proposesSchedule = $derived(onanswer === undefined && toolApproval?.tool === "schedule");
	const scheduleFacts = $derived.by((): Fact[] => {
		const args = toolApproval?.args;
		if (!proposesSchedule || !args) return [];
		const text = (value: unknown) => (typeof value === "string" ? value : "");
		const recurrence = args.recurrence as Recurrence | undefined;
		const facts: Fact[] = [
			{ label: m["chat.approval.schedule.name"](), value: text(args.name) },
			{
				label: m["chat.approval.schedule.repeats"](),
				value: recurrence ? `${recurrenceText(recurrence)} (${text(args.timezone) || "UTC"})` : "",
			},
			{
				label: m["chat.approval.schedule.where"](),
				value:
					args.mode === "new"
						? m["chat.approval.schedule.where_new"]()
						: args.mode === "dedicated"
							? m["chat.approval.schedule.where_dedicated"]()
							: m["chat.approval.schedule.where_continue"](),
			},
			{
				label: m["chat.approval.schedule.permission"](),
				value:
					args.permissionMode === "allow"
						? m["chat.approval.schedule.permission_allow"]()
						: m["chat.approval.schedule.permission_ask"](),
			},
			{ label: m["chat.approval.schedule.prompt"](), value: text(args.prompt), long: true },
		];
		if (typeof args.maxOccurrences === "number") {
			facts.push({
				label: m["chat.approval.schedule.stops"](),
				value: m["chat.approval.schedule.stops_value"]({ count: args.maxOccurrences }),
			});
		}
		return facts.filter((fact) => fact.value !== "");
	});
	const shownFacts = $derived(galopin ? galopinFacts : scheduleFacts);

	/** Plain-words title and risk tags: only for an ordinary tool ask, never for
	 * galopin's own or a schedule proposal, which already read as facts. */
	const summary = $derived(
		toolApproval && !galopin && !proposesSchedule && !browse && !relay
			? summarizeApproval({
					tool: toolApproval.tool,
					args: toolApproval.args ?? {},
					class: (request.permissionClass as PermissionClass | undefined) ?? null,
					readOnly: request.readOnly ?? null,
					chat: onanswer === undefined,
				})
			: null
	);
	const needsAlwaysConfirm = $derived(
		summary?.tags.some((tag: RiskTag) => CONFIRM_ALWAYS_TAGS.has(tag)) ?? false
	);
	const TAG_TONES: Record<RiskTag, string> = {
		readonly: "bg-ok-subtle text-ok",
		changes: "bg-warn-subtle text-warn",
		runs: "bg-warn-subtle text-warn",
		connector: "bg-warn-subtle text-warn",
		agents: "bg-warn-subtle text-warn",
		deletes: "bg-danger-subtle text-danger",
		network: "bg-danger-subtle text-danger",
		secrets: "bg-danger-subtle text-danger",
		outside: "bg-danger-subtle text-danger",
	};

	function chooseAlways() {
		if (needsAlwaysConfirm && !confirmingAlways) {
			confirmingAlways = true;
			return;
		}
		confirmingAlways = false;
		void send("accept", onanswer ? "always" : "conversation");
	}

	const argsJson = $derived.by(() => {
		if (!toolApproval) return "";
		try {
			return JSON.stringify(toolApproval.args, null, 2);
		} catch {
			return String(toolApproval.args);
		}
	});
</script>

{#snippet code(text: string)}
	<code class="rounded-sm bg-sunken px-1 py-px font-mono text-ink-muted">{text}</code>
{/snippet}

{#if !toolApproval}
	<!-- Malformed payload; nothing safe to render. -->
{:else if request.reviewing && !outcome}
	<!-- The reviewer is still deciding: not the user's to answer yet, so no card and no buttons,
	     only a quiet line. It becomes the card if the reviewer escalates or gives up, and the
	     "Auto-allowed" line if it allows. -->
	<BlockWrapper>
		<p class="text-sm text-ink-faint select-none" data-testid="review-pending" aria-live="polite">
			{relay ? m["chat.approval.relay.checking"]() : m["chat.approval.reviewing"]()}
		</p>
	</BlockWrapper>
{:else if !open}
	<BlockWrapper>
		<div class="flex max-w-full flex-col items-start gap-1 select-none">
			<button
				type="button"
				class="group/header flex max-w-full cursor-pointer items-center gap-1 text-left whitespace-nowrap focus:outline-hidden"
				onclick={() => (showArgs = !showArgs)}
				aria-label={showArgs ? m["chat.approval.collapse"]() : m["chat.approval.expand"]()}
			>
				{#if subagentLabel}
					<!-- The title is what gives way on a narrow screen; the outcome
					     after it, the tool and the chevron stay on screen. -->
					<span
						class="min-w-0 truncate text-sm font-medium text-ink-faint transition-colors group-hover/header:text-gray-600 dark:group-hover/header:text-gray-300"
						title={subagentLabel}>{subagentLabel}</span
					>
				{/if}
				<span
					class="shrink-0 text-sm font-medium text-ink-faint transition-colors group-hover/header:text-gray-600 dark:group-hover/header:text-gray-300"
				>
					{#if subagentLabel}·
					{/if}{settledLabel}
				</span>
				<code
					class="min-w-0 shrink truncate rounded-sm bg-sunken px-1 py-px font-mono text-xs text-ink-muted opacity-90"
					>{browse ? browse.sentence : toolApproval.tool}</code
				>
				<LucideChevronRight
					class="size-3.5 shrink-0 transition-all duration-200 group-hover/header:text-gray-600 dark:group-hover/header:text-gray-300 {showArgs
						? 'rotate-90 text-ink-muted'
						: 'text-ink-faint'}"
				/>
			</button>
		</div>

		{#if showArgs}
			<div class="mt-2 mb-4 space-y-1 text-ink-faint">
				<div class="text-xs font-semibold text-ink-faint uppercase">
					{m["chat.approval.arguments"]()}
				</div>
				<pre
					class="overflow-x-auto rounded-lg bg-sunken p-2 font-mono text-xs whitespace-pre-wrap text-ink-muted">{argsJson}</pre>
			</div>
		{/if}
	</BlockWrapper>
{:else}
	<BlockWrapper>
		<div
			class="mx-1 my-4 rounded-lg border border-line bg-surface p-3.5"
			data-ask-card={request.elicitationId}
		>
			{#if relay}
				<p class="mb-1.5">
					<span class="{s.PILL} {s.PILL_TONES.warn}" data-testid="relay-badge"
						>{m["chat.approval.relay.badge"]()}</span
					>
				</p>
			{/if}
			<div class="flex flex-wrap items-baseline gap-x-2 gap-y-1">
				<span class="min-w-0 text-sm font-medium break-words text-ink" data-testid="approval-title"
					>{#if subagentLabel}{subagentLabel} ·
					{/if}{browse
						? browse.sentence
						: relay
							? relayFacts
								? relayTitle
								: m["chat.approval.relay.unapprovable_title"]()
							: summary
								? summary.title
								: galopin
									? m["chat.approval.agent_action"]()
									: m["chat.approval.schedule.title"]()}</span
				>
				{#if !summary && !browse && !relay}
					<span class="text-xs text-ink-faint">
						<Rich
							parts={m["chat.approval.wants_to_call"].parts({ tool: toolApproval.tool })}
							tags={{ code }}
						/>
					</span>
				{/if}
				{#if summary && summary.tags.length > 0}
					<ul class="flex flex-wrap gap-1.5" data-testid="risk-tags">
						{#each summary.tags as tag (tag)}
							<li class="rounded-full px-2 py-0.5 text-xs font-medium {TAG_TONES[tag]}">
								{RISK_LABELS[tag]()}
							</li>
						{/each}
					</ul>
				{/if}
				{#if firstTurnChip}
					<span
						class="{s.PILL} {s.PILL_TONES.warn}"
						data-testid="first-turn-chip"
						title={firstTurnHint()}>{firstTurnLabel()}</span
					>
				{/if}
			</div>

			{#if request.secretValue}
				<p class="mt-2 text-sm font-medium text-danger" data-testid="secret-value-note">
					{m["chat.approval.secret_value"]({
						key: request.secretValue.key,
						file: request.secretValue.file,
					})}
				</p>
			{/if}

			{#if request.reviewNote}
				<p class="mt-2 text-sm text-ink-faint" data-testid="review-note">
					{request.reviewNote}
				</p>
			{/if}

			{#if expiresAt !== undefined}
				<p
					class="mt-2 text-xs text-ink-faint tabular-nums"
					data-testid="approval-timer"
					title={m["chat.approval.wait_title"]()}
				>
					{timeLeft}
				</p>
			{/if}

			{#if browse}
				<div class="mt-3 space-y-2 text-sm" data-testid="browse-approval">
					<div class="flex flex-wrap gap-x-2">
						<span class="text-xs font-medium text-ink-faint"
							>{m["chat.approval.browse.site"]()}</span
						>
						<span class="min-w-0 break-all text-ink">{browse.site}</span>
					</div>
					{#if browse.url}
						<div class="flex flex-wrap gap-x-2">
							<span class="text-xs font-medium text-ink-faint"
								>{m["chat.approval.browse.page"]()}</span
							>
							<span class="min-w-0 break-all text-ink" data-testid="browse-approval-url"
								>{browse.url}</span
							>
						</div>
					{/if}
					{#if browseReason}
						<p class="text-xs text-ink-faint" data-testid="browse-approval-reason">
							<span class="font-medium">{m["chat.approval.browse.why"]()}:</span>
							{browseReason}
						</p>
					{/if}
					{#if browse.screenshot}
						<img
							src={`data:${browse.screenshot.mime};base64,${browse.screenshot.base64}`}
							alt={m["chat.approval.browse.screenshot"]()}
							class="max-h-40 max-w-full rounded-lg border border-line object-contain"
							data-testid="browse-approval-screenshot"
						/>
					{/if}
				</div>
			{:else if relay}
				<div class="mt-3 space-y-2 text-sm" data-testid="relay-approval">
					{#if relayFacts}
						<dl class="space-y-2">
							<div class="flex flex-wrap gap-x-2">
								<dt class="text-xs font-medium text-ink-faint">
									{m["chat.approval.fact.from"]()}
								</dt>
								<dd class="min-w-0 text-ink" data-testid="relay-from">
									{m["chat.approval.relay.where"]({
										session: relayFacts.caller.session,
										workspace: relayFacts.caller.workspace,
										computer: relayFacts.caller.computer,
									})}
								</dd>
							</div>
							<div class="flex flex-wrap gap-x-2">
								<dt class="text-xs font-medium text-ink-faint">
									{m["chat.approval.fact.to"]()}
								</dt>
								<dd class="min-w-0 text-ink" data-testid="relay-to">
									{#if relayFacts.target.session}
										{m["chat.approval.relay.where"]({
											session: relayFacts.target.session,
											workspace: relayFacts.target.workspace,
											computer: relayFacts.target.computer,
										})}
									{:else}
										{m["chat.approval.relay.where_workspace"]({
											workspace: relayFacts.target.workspace,
											computer: relayFacts.target.computer,
										})}
									{/if}
								</dd>
							</div>
							{#if relayFacts.target.session}
								<div class="flex flex-wrap gap-x-2">
									<dt class="text-xs font-medium text-ink-faint">
										{m["chat.approval.relay.state"]()}
									</dt>
									<dd class="min-w-0 text-ink" data-testid="relay-state">
										{m["chat.approval.relay.state_value"]({
											word: relayWord(relayFacts.target.word),
											mode: relayFacts.target.agentMode ?? "",
											status: relayFacts.target.status ?? "",
										})}
									</dd>
								</div>
							{/if}
							{#if relayFacts.op === "read" && relayFacts.last !== undefined}
								<div class="flex flex-wrap gap-x-2">
									<dt class="text-xs font-medium text-ink-faint">
										{m["chat.approval.fact.reads"]()}
									</dt>
									<dd class="min-w-0 text-ink">
										{m["chat.approval.fact.reads_value"]({ count: relayFacts.last })}
									</dd>
								</div>
							{/if}
							{#if relayFacts.op === "spawn"}
								<div class="flex flex-wrap gap-x-2">
									<dt class="text-xs font-medium text-ink-faint">
										{m["chat.approval.fact.title"]()}
									</dt>
									<dd class="min-w-0 text-ink">{relayFacts.title}</dd>
								</div>
								<div class="flex flex-wrap gap-x-2">
									<dt class="text-xs font-medium text-ink-faint">
										{m["chat.approval.fact.mode"]()}
									</dt>
									<dd class="min-w-0 text-ink">{relayFacts.mode}</dd>
								</div>
								<p class="text-xs text-ink-muted" data-testid="relay-starts-on-ask">
									{m["chat.approval.relay.starts_on_ask"]()}
								</p>
							{/if}
							{#if relayBody !== undefined}
								<div>
									<dt class="text-xs font-medium text-ink-faint">
										{relayFacts.op === "spawn"
											? m["chat.approval.fact.prompt"]()
											: m["chat.approval.fact.message"]()}
									</dt>
									<dd class="min-w-0 text-ink">
										<pre
											class="mt-1 max-h-48 overflow-auto rounded-lg bg-sunken p-2 font-sans text-sm whitespace-pre-wrap text-ink-muted"
											data-testid="relay-body">{relayBodyShown}</pre>
										{#if relayFacts.op !== "spawn" && relayBody.length > RELAY_PREVIEW}
											<button
												type="button"
												class="mt-1 min-h-8 text-xs font-medium text-ink-faint underline hover:text-ink"
												data-testid="relay-show-all"
												onclick={() => (showAllText = !showAllText)}
											>
												{showAllText
													? m["chat.approval.relay.show_less"]()
													: m["chat.approval.relay.show_all"]({ total: relayBody.length })}
											</button>
										{/if}
									</dd>
								</div>
							{/if}
							<div class="flex flex-wrap gap-x-2">
								<dt class="text-xs font-medium text-ink-faint">
									{m["chat.approval.fact.hop"]()}
								</dt>
								<dd class="min-w-0 text-ink">
									{m["chat.approval.fact.hop_of"]({ hop: relayFacts.hop })}
								</dd>
							</div>
						</dl>
						<p class="text-xs text-ink-faint" data-testid="relay-no-always">
							{m["chat.approval.relay.no_always"]()}
						</p>
					{:else}
						<p class="text-ink" data-testid="relay-unapprovable">
							{m["chat.approval.relay.unapprovable"]()}
						</p>
						{#if relay.reason}
							<p class="text-xs text-ink-faint" data-testid="relay-reason">
								{relay.reason}
							</p>
						{/if}
					{/if}
				</div>
			{:else if (galopin || proposesSchedule) && shownFacts.length > 0}
				<dl
					class="mt-3 space-y-2 text-sm"
					data-testid={proposesSchedule ? "schedule-approval" : "galopin-approval"}
				>
					{#each shownFacts as fact (fact.label)}
						<div class={fact.long ? "" : "flex flex-wrap gap-x-2"}>
							<dt class="text-xs font-medium text-ink-faint">{fact.label}</dt>
							<dd class="min-w-0 text-ink">
								{#if fact.long}
									<pre
										class="mt-1 max-h-48 overflow-auto rounded-lg bg-sunken p-2 font-sans text-sm whitespace-pre-wrap text-ink-muted">{fact.value}</pre>
								{:else}
									{fact.value}
								{/if}
							</dd>
						</div>
					{/each}
				</dl>
			{:else}
				<button
					type="button"
					class="mt-3 inline-flex min-h-8 items-center gap-1 text-xs font-medium text-ink-faint hover:text-ink"
					aria-expanded={showDetails}
					onclick={() => (showDetails = !showDetails)}
				>
					<LucideChevronRight
						class="size-3.5 transition-transform {showDetails ? 'rotate-90' : ''}"
					/>
					{showDetails ? m["chat.approval.details_hide"]() : m["chat.approval.details_show"]()}
				</button>
				{#if showDetails}
					<div class="mt-1 space-y-1" data-testid="approval-details">
						<div class="text-xs text-ink-faint">
							<Rich
								parts={m["chat.approval.wants_to_call"].parts({ tool: toolApproval.tool })}
								tags={{ code }}
							/>
						</div>
						<pre
							class="max-h-48 overflow-auto rounded-lg bg-sunken p-2 font-mono text-xs whitespace-pre-wrap text-ink-muted">{summary?.detail &&
							toolApproval.tool.toLowerCase() === "bash"
								? summary.detail
								: argsJson}</pre>
					</div>
				{/if}
			{/if}

			{#if error}
				<p class="mt-3 text-xs text-danger">{error}</p>
			{/if}

			{#if confirmingAlways}
				<div
					class="mt-4 rounded-lg border border-warn/30 bg-warn-subtle p-3 text-sm text-warn"
					role="alert"
				>
					<p>{m["chat.approval.always_confirm"]()}</p>
					<div class="mt-2 flex flex-wrap gap-2" use:revealAsk>
						<button
							type="button"
							onclick={chooseAlways}
							disabled={submitting !== null}
							class="min-h-9 rounded-lg bg-gray-900 px-3 py-1.5 text-sm text-white hover:bg-hover disabled:opacity-50"
							>{m["chat.approval.always_confirm_yes"]()}</button
						>
						<button
							type="button"
							onclick={() => (confirmingAlways = false)}
							class="min-h-9 rounded-lg border border-line px-3 py-1.5 text-sm text-ink-muted hover:bg-hover"
							>{m["chat.approval.always_confirm_no"]()}</button
						>
					</div>
				</div>
			{:else}
				{#if browse?.taskScope && !browse.challenge}
					<p class="mt-3 text-xs text-ink-faint" data-testid="browse-approval-task-help">
						{m["chat.approval.browse.allow_task_help"]()}
					</p>
				{/if}
				<!-- Deny on the left, the allow actions on the right, the primary last. On a phone the
				     buttons stack full width: Allow once, Always allow, then Deny. -->
				<div class="mt-3 grid grid-cols-1 items-center gap-2 sm:flex sm:flex-wrap" use:revealAsk>
					<button
						type="button"
						onclick={() => send("decline")}
						disabled={submitting !== null}
						class="min-h-11 rounded-lg border border-danger/30 px-3 py-1.5 text-sm text-danger transition-colors hover:bg-danger-subtle focus-visible:shadow-focus focus-visible:outline-hidden disabled:opacity-50 max-sm:order-3 sm:mr-auto sm:min-h-9"
					>
						<LucideX class="mr-1 inline size-3.5 align-text-bottom" />
						{browse?.challenge
							? m["chat.approval.browse.stop"]()
							: relay
								? m["chat.approval.relay.reject"]()
								: m["chat.approval.deny"]()}
					</button>
					{#if browse?.siteScope && !browse.challenge}
						<button
							type="button"
							onclick={() => send("accept", "site")}
							disabled={submitting !== null}
							data-testid="browse-approval-site"
							class="min-h-11 rounded-lg border border-line px-3 py-1.5 text-sm text-ink transition-colors hover:bg-hover focus-visible:shadow-focus focus-visible:outline-hidden disabled:opacity-50 max-sm:order-2 sm:min-h-9"
							>{browse.reason === "script"
								? m["chat.approval.browse.allow_scripts"]()
								: m["chat.approval.browse.allow_site"]()}</button
						>
					{/if}
					{#if browse?.taskScope && !browse.challenge}
						<button
							type="button"
							onclick={() => send("accept", "task")}
							disabled={submitting !== null}
							data-testid="browse-approval-task"
							class="min-h-11 rounded-lg border border-line px-3 py-1.5 text-sm text-ink transition-colors hover:bg-hover focus-visible:shadow-focus focus-visible:outline-hidden disabled:opacity-50 max-sm:order-2 sm:min-h-9"
							>{m["chat.approval.browse.allow_task"]()}</button
						>
					{/if}
					{#if !galopin && !onceOnly && !proposesSchedule && !browse && !relay}
						<button
							type="button"
							onclick={chooseAlways}
							disabled={submitting !== null}
							class="min-h-11 rounded-lg border border-line px-3 py-1.5 text-sm text-ink transition-colors hover:bg-hover focus-visible:shadow-focus focus-visible:outline-hidden disabled:opacity-50 max-sm:order-2 sm:min-h-9"
						>
							{onanswer ? alwaysLabel : m["chat.approval.allow_conversation"]()}
						</button>
					{/if}
					{#if !relay || relayFacts}
						<button
							type="button"
							onclick={() => send("accept", onanswer ? undefined : "once")}
							disabled={submitting !== null}
							class="min-h-11 rounded-lg bg-ink px-3 py-1.5 text-sm font-medium text-ink-inverse transition-opacity hover:opacity-85 focus-visible:shadow-focus focus-visible:outline-hidden disabled:opacity-50 max-sm:order-1 sm:min-h-9"
						>
							<LucideCheck class="mr-1 inline size-3.5 align-text-bottom" />
							{proposesSchedule
								? m["chat.approval.schedule.create"]()
								: browse
									? browse.challenge
										? m["chat.approval.browse.continue"]()
										: m["chat.approval.browse.allow"]()
									: approveLabel}
						</button>
					{/if}
				</div>
			{/if}
		</div>
	</BlockWrapper>
{/if}
