<!--
	The reviewer's log (ADR 0107): what it allowed or sent back, newest first, filterable, paged.
	`scope` picks the data source: "admin" reads every machine (administrators), "own" reads only the
	signed-in user's machines (the server scopes by session). From the sm breakpoint up it is a
	table; below it each entry is a stacked row, so the command and the outcome stay in view.
-->
<script lang="ts">
	import { SELECT_NATIVE } from "#lib/components/overlay/styles.ts";
	import { delayedLoading } from "#lib/utils/delayedLoading.svelte.ts";
	import SkeletonBusy from "#lib/components/skeleton/SkeletonBusy.svelte";
	import SkeletonFormRow from "#lib/components/skeleton/SkeletonFormRow.svelte";
	import { onMount } from "svelte";
	import { base } from "#lib/utils/base.ts";
	import { apiV3, ApiV3Error } from "#lib/utils/apiV3.ts";
	import type { reviewLogEntrySchema } from "#lib/api/v3/agentSettings.ts";
	import type { z } from "zod";
	import { m } from "#lib/paraglide/messages.js";
	import { formatDateTime } from "#lib/i18n/format.ts";
	import { FULL_DATE_TIME } from "#lib/i18n/dateOptions.ts";
	import { PERMISSION_CLASSES } from "#lib/types/machineProtocolConstants.ts";
	import type { ReviewOutcome } from "#lib/types/AgentReview.ts";
	import { className } from "#lib/utils/autoApproval.ts";

	interface Entry {
		id: string;
		time: string;
		machine: string;
		deviceId: string;
		sessionId: string;
		class: (typeof PERMISSION_CLASSES)[number];
		summary: string;
		probability: number | null;
		outcome: ReviewOutcome;
		reason: string;
		applied: boolean;
		modelId: string;
	}

	type ReviewLogItem = z.infer<typeof reviewLogEntrySchema>;

	interface Props {
		scope?: "admin" | "own";
	}
	let { scope = "admin" }: Props = $props();
	let entries = $state<Entry[]>([]);
	let next = $state<string | null>(null);
	let machine = $state("");
	let outcome = $state("");
	let cls = $state("");
	let loading = $state(true);
	const sk = delayedLoading(() => loading);
	let failure = $state<string | null>(null);
	/** The agents sign-in expired (older than 7 days) or is gone: say so and offer the way back. */
	let signInAgain = $state(false);
	const reauthHref = $derived(
		`${base}/login?reauth=1&next=${encodeURIComponent(
			scope === "own" ? `${base}/settings/review-log` : `${base}/admin/auto-approval`
		)}`
	);

	interface Page {
		entries: Entry[];
		next: string | null;
	}

	function refusedSignIn(): Error {
		signInAgain = true;
		return new Error(m["admin.auto.log.reauth"]());
	}

	/** The user's own log, over the public API: `next` is its page cursor. */
	async function fetchOwnPage(cursor: string | null): Promise<Page> {
		const q = new URLSearchParams();
		if (machine) q.set("onComputerId", machine);
		if (outcome) q.set("outcome", outcome);
		if (cls) q.set("class", cls);
		if (cursor) q.set("cursor", cursor);
		try {
			const page = await apiV3<{ items: ReviewLogItem[]; nextCursor: string | null }>(
				`/agents/review-log?${q}`
			);
			return {
				entries: page.items.map(({ computerId, computerName, agentId, ...entry }) => ({
					...entry,
					deviceId: computerId,
					machine: computerName,
					sessionId: agentId,
				})),
				next: page.nextCursor,
			};
		} catch (err) {
			if (!(err instanceof ApiV3Error)) throw err;
			if (err.status === 401) throw refusedSignIn();
			throw new Error(m["admin.common.error_status"]({ status: err.status }));
		}
	}

	/** Every computer's log, for an administrator. */
	async function fetchAdminPage(before: string | null): Promise<Page> {
		const q = new URLSearchParams();
		if (machine) q.set("machine", machine);
		if (outcome) q.set("outcome", outcome);
		if (cls) q.set("class", cls);
		if (before) q.set("before", before);
		const response = await fetch(`${base}/api/v2/admin/agent-review/log?${q}`);
		if (response.status === 401) throw refusedSignIn();
		if (!response.ok) throw new Error(m["admin.common.error_status"]({ status: response.status }));
		return response.json();
	}

	const fetchPage = (from: string | null) =>
		scope === "own" ? fetchOwnPage(from) : fetchAdminPage(from);

	async function reload() {
		loading = true;
		failure = null;
		signInAgain = false;
		try {
			const page = await fetchPage(null);
			entries = page.entries;
			next = page.next;
		} catch (err) {
			failure = err instanceof Error ? err.message : m["admin.common.read_failed"]();
		} finally {
			loading = false;
		}
	}

	async function more() {
		if (!next) return;
		try {
			const page = await fetchPage(next);
			const have = new Set(entries.map((e) => e.id));
			entries = [...entries, ...page.entries.filter((e) => !have.has(e.id))];
			next = page.next;
		} catch (err) {
			failure = err instanceof Error ? err.message : m["admin.common.read_failed"]();
		}
	}
	onMount(reload);

	/** The machines seen in what is loaded, so the filter offers real ones. */
	const machines = $derived(
		[...new Map(entries.map((e) => [e.deviceId, e.machine])).entries()].map(([id, name]) => ({
			id,
			name,
		}))
	);
	let known = $state<{ id: string; name: string }[]>([]);
	$effect(() => {
		for (const x of machines) if (!known.some((k) => k.id === x.id)) known = [...known, x];
	});

	const OUTCOMES: ReviewOutcome[] = ["allowed", "escalated", "error", "read-only"];
	const outcomeLabel = (o: ReviewOutcome) =>
		({
			allowed: m["admin.auto.log.outcome.allowed"],
			escalated: m["admin.auto.log.outcome.escalated"],
			error: m["admin.auto.log.outcome.error"],
			"read-only": m["admin.auto.log.outcome.read_only"],
		})[o]();
</script>

<section aria-labelledby="auto-log-title" class="flex flex-col gap-3" data-testid="auto-log">
	<div>
		<h2 id="auto-log-title" class="text-lg font-semibold" data-scope={scope}>
			{m["admin.auto.log.title"]()}
		</h2>
		<p class="mt-1 text-sm text-ink-muted">
			{scope === "own" ? m["admin.auto.log.intro_own"]() : m["admin.auto.log.intro"]()}
		</p>
	</div>
	<div class="flex flex-wrap gap-2">
		<select
			bind:value={machine}
			onchange={reload}
			class={SELECT_NATIVE}
			aria-label={m["admin.auto.log.machine"]()}
		>
			<option value="">{m["admin.auto.log.all_machines"]()}</option>
			{#each known as k (k.id)}<option value={k.id}>{k.name}</option>{/each}
		</select>
		<select
			bind:value={outcome}
			onchange={reload}
			class={SELECT_NATIVE}
			aria-label={m["admin.auto.log.outcome"]()}
		>
			<option value="">{m["admin.auto.log.all_outcomes"]()}</option>
			{#each OUTCOMES as o (o)}<option value={o}>{outcomeLabel(o)}</option>{/each}
		</select>
		<select
			bind:value={cls}
			onchange={reload}
			class={SELECT_NATIVE}
			aria-label={m["admin.auto.log.class"]()}
		>
			<option value="">{m["admin.auto.log.all_classes"]()}</option>
			{#each PERMISSION_CLASSES as c (c)}<option value={c}>{className(c)}</option>{/each}
		</select>
	</div>
	{#if signInAgain}
		<div
			class="flex flex-wrap items-center gap-3 text-sm"
			role="alert"
			data-testid="auto-log-reauth"
		>
			<p class="text-ink-muted">{m["admin.auto.log.reauth"]()}</p>
			<a
				href={reauthHref}
				data-sveltekit-reload
				class="rounded-lg bg-accent-solid px-3 py-1.5 text-white"
				>{m["admin.auto.log.reauth_button"]()}</a
			>
		</div>
	{:else if failure}<p class="text-sm text-danger" role="alert">{failure}</p>{/if}
	{#if sk.visible}
		<SkeletonBusy label={m["admin.common.loading"]()}>
			<SkeletonFormRow count={3} />
		</SkeletonBusy>
	{:else if loading}
		<!-- inside the delay: nothing yet -->
	{:else if entries.length === 0}
		<p class="text-sm text-ink-muted" data-testid="auto-log-empty">
			{m["admin.auto.log.empty"]()}
		</p>
	{:else}
		<ul class="flex flex-col sm:hidden" data-testid="auto-log-cards">
			{#each entries as e (e.id)}
				<li
					class="flex flex-col gap-0.5 border-t border-line py-2 text-sm"
					data-testid="auto-log-card"
				>
					<div class="flex flex-wrap gap-x-1 text-xs text-ink-faint">
						<span>{formatDateTime(e.time, FULL_DATE_TIME)}</span>
						<span aria-hidden="true">·</span>
						<span class="text-ink-muted">{e.machine}</span>
						<span aria-hidden="true">·</span>
						<span>{className(e.class)}</span>
					</div>
					<div class="truncate font-mono text-xs" title={`${e.summary}\n${e.reason}`}>
						{e.summary}
					</div>
					<div class="flex flex-wrap gap-x-1 text-xs">
						<span class="font-medium">{outcomeLabel(e.outcome)}</span>
						<span aria-hidden="true">·</span>
						<span>{e.probability === null ? "—" : `${Math.round(e.probability * 100)}%`}</span>
						<span aria-hidden="true">·</span>
						<span class="text-ink-faint"
							>{m["admin.auto.log.col.applied"]()}: {e.applied
								? m["admin.auto.log.yes"]()
								: m["admin.auto.log.no"]()}</span
						>
					</div>
				</li>
			{/each}
		</ul>
		<div class="hidden overflow-x-auto sm:block">
			<table class="w-full min-w-[52rem] text-left text-sm">
				<thead class="text-xs text-ink-faint">
					<tr>
						<th class="py-1 pr-3 font-medium whitespace-nowrap">{m["admin.auto.log.col.time"]()}</th
						>
						<th class="py-1 pr-3 font-medium whitespace-nowrap"
							>{m["admin.auto.log.col.machine"]()}</th
						>
						<th class="py-1 pr-3 font-medium whitespace-nowrap"
							>{m["admin.auto.log.col.class"]()}</th
						>
						<th class="py-1 pr-3 font-medium whitespace-nowrap">{m["admin.auto.log.col.what"]()}</th
						>
						<th class="py-1 pr-3 font-medium whitespace-nowrap"
							>{m["admin.auto.log.col.probability"]()}</th
						>
						<th class="py-1 pr-3 font-medium whitespace-nowrap"
							>{m["admin.auto.log.col.outcome"]()}</th
						>
						<th class="py-1 font-medium whitespace-nowrap">{m["admin.auto.log.col.applied"]()}</th>
					</tr>
				</thead>
				<tbody>
					{#each entries as e (e.id)}
						<tr class="border-t border-line align-top" data-testid="auto-log-row">
							<td class="py-1.5 pr-3 whitespace-nowrap">{formatDateTime(e.time, FULL_DATE_TIME)}</td
							>
							<td class="py-1.5 pr-3 whitespace-nowrap">{e.machine}</td>
							<td class="py-1.5 pr-3 whitespace-nowrap">{className(e.class)}</td>
							<td class="min-w-48 py-1.5 pr-3 font-mono text-xs break-all" title={e.reason}
								>{e.summary}</td
							>
							<td class="py-1.5 pr-3 whitespace-nowrap"
								>{e.probability === null ? "—" : `${Math.round(e.probability * 100)}%`}</td
							>
							<td class="py-1.5 pr-3 whitespace-nowrap">{outcomeLabel(e.outcome)}</td>
							<td class="py-1.5 whitespace-nowrap"
								>{e.applied ? m["admin.auto.log.yes"]() : m["admin.auto.log.no"]()}</td
							>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
		{#if next}
			<button
				type="button"
				onclick={more}
				class="min-h-9 self-start rounded-md border border-line px-3 py-1.5 text-sm max-sm:min-h-11"
				data-testid="auto-log-more">{m["admin.auto.log.more"]()}</button
			>
		{/if}
	{/if}
</section>
