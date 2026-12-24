<!--
	The Permissions sheet, opened from the shield beside the composer's Plan / Ask / Auto step (and
	from a session's menu in the sidebar): what reaches the user on this machine, class by
	class (ADR 0107 section 3), from the machine's limits (its hello), the administrator's rows and
	the reviewer's availability. Then the session's Exceptions (what "Always allow" on a card left
	behind, with Remove). The exceptions are read from
	the machine for this session (`permission.rules`) and re-read after every change; the machine's
	own rules are never listed.
-->
<script lang="ts">
	import { base } from "#lib/utils/base.ts";
	import { m } from "#lib/paraglide/messages.js";
	import { untrack } from "svelte";
	import Modal from "#lib/components/Modal.svelte";
	import {
		CodeApiError,
		getAutoApproval,
		getPermissionRules,
		removeSavedApproval,
		type CodeDeviceView,
	} from "#lib/codeApi.ts";
	import type { PermissionRulesResult, PermissionStep } from "#lib/types/machineProtocol.ts";
	import {
		className,
		classRows,
		expectationLine,
		outcomeText,
		reasonText,
		reviewerFor,
		type AutoSetup,
	} from "#lib/utils/autoApproval.ts";
	import { error as errorToast } from "#lib/stores/errors.ts";
	import IconShield from "~icons/lucide/shield";
	import { codeReauth } from "#lib/stores/codeReauth.svelte.ts";
	import * as s from "#lib/components/overlay/styles.ts";
	import SessionConnectors from "./SessionConnectors.svelte";

	interface Props {
		deviceId: string;
		agentId: string;
		/** The session's step (Plan is the wire's `deny`; Auto is `allow` with its per-class map),
		 * for the one sentence on what reaches the user; the sentence is left out when unknown. */
		mode?: PermissionStep | null;
		/** The reviewer's availability and the user's own rows; read here when the opener has
		 * none. */
		setup?: AutoSetup | null;
		/** The device row this session belongs to (its name and reviewer opt-out). */
		device?: CodeDeviceView;
		/** A subagent follows its root: the connectors section is left out. */
		subagent?: boolean;
		/** Called after an exception is removed (the dialog re-reads itself);
		 * a parent showing the exceptions count re-reads with it. */
		onchanged?: () => void;
		onclose: () => void;
	}

	let {
		deviceId,
		agentId,
		mode = null,
		setup: given,
		device,
		subagent = false,
		onchanged,
		onclose,
	}: Props = $props();

	let removing = $state<string | null>(null);

	/** The machine's `permission.rules` answer for this session, read here:
	 * the dialog owns its read, so it can be opened for any session's row,
	 * selected or not. A failed read keeps the last good answer; that the
	 * computer has no such op (an older galopin) is said, not retried. */
	let result = $state<PermissionRulesResult | null>(null);
	let missing = $state(false);
	let loading = $state(true);
	let loadToken = 0;

	async function load() {
		const token = ++loadToken;
		loading = true;
		try {
			const read = await getPermissionRules(deviceId, agentId);
			if (token === loadToken) {
				result = read;
				missing = false;
			}
		} catch (err) {
			if (token === loadToken) {
				missing = err instanceof CodeApiError && err.code === "not_supported_by_computer";
				if (missing) result = null;
			}
		} finally {
			if (token === loadToken) loading = false;
		}
	}

	$effect(() => {
		void deviceId;
		void agentId;
		untrack(() => void load());
	});

	let exceptions = $derived(result?.savedApprovals ?? []);

	/** The reviewer's side, from the opener when it has it, else read once. */
	let fetched = $state<AutoSetup | null>(null);
	$effect(() => {
		if (given !== undefined) return;
		untrack(() => {
			getAutoApproval()
				.then(
					(v) =>
						(fetched = {
							reviewerAvailable: v.available,
							perClass: v.perClass,
							degraded: v.degraded,
							noDecisionModel: v.noDecisionModel,
						})
				)
				.catch(() => (fetched = null));
		});
	});
	let setup = $derived<AutoSetup>({
		...(given ?? fetched ?? { reviewerAvailable: false, perClass: {} as AutoSetup["perClass"] }),
		neverReview: (given ?? fetched)?.neverReview || device?.neverReview === true,
	});
	let rows = $derived(classRows(setup));
	let machineName = $derived(device?.name ?? "");
	let stepSentence = $derived(
		mode === "deny"
			? m["code.permissions.step_plan"]()
			: mode === "ask"
				? m["code.permissions.step_ask"]()
				: mode === "auto"
					? expectationLine(machineName, rows)
					: mode === "allow"
						? m["code.permissions.step_allow"]()
						: ""
	);

	/** A link to another page: the dialog goes, unless the link opens in a new tab. */
	function leave(event: MouseEvent) {
		if (!event.ctrlKey && !event.metaKey && !event.shiftKey) onclose();
	}

	async function remove(id: string) {
		if (removing) return;
		removing = id;
		try {
			await removeSavedApproval(deviceId, agentId, id);
			await load();
			onchanged?.();
		} catch (err) {
			errorToast.set(err instanceof Error ? err.message : m["code.permissions.could_not_remove"]());
		} finally {
			removing = null;
		}
	}
</script>

<Modal width="max-w-xl" closeButton labelledBy="permissions-dialog-title" {onclose}>
	<div class="p-4 sm:p-6">
		<div class="mb-6 flex items-center gap-3">
			<div class="{s.STRIP_TILE} shrink-0">
				<IconShield class="size-5 text-accent" />
			</div>
			<div class="min-w-0 pr-8">
				<h2 id="permissions-dialog-title" class="{s.TITLE} break-words">
					{machineName
						? m["code.permissions.title"]({ machine: machineName })
						: m["code.permissions.title_plain"]()}
				</h2>
				<p class="{s.SUBTITLE} break-words">
					{m["code.permissions.subtitle"]()}
				</p>
			</div>
		</div>

		{#if result && !codeReauth.required}
			<div class="flex flex-col gap-2 text-sm" data-testid="permissions-detail">
				{#if stepSentence}
					<p class="text-ink" data-testid="permission-step">{stepSentence}</p>
				{/if}
				{#if setup.noDecisionModel && mode === "auto"}
					<p class="text-warn" data-testid="permission-no-model">
						{m["code.auto.no_model"]()}
					</p>
				{:else if setup.degraded && mode === "auto"}
					<p class="text-warn" data-testid="permission-degraded">
						{m["code.auto.degraded"]()}
					</p>
				{/if}

				{#if mode === "auto"}
					<div>
						<p class="mb-1 font-medium text-ink">{m["code.permissions.classes_auto"]()}</p>
						<table class="w-full text-left" data-testid="permission-classes">
							<tbody>
								{#each rows as row (row.class)}
									<tr
										class="border-t border-line align-top"
										data-testid="permission-class-{row.class}"
									>
										<th scope="row" class="py-1 pr-2 font-medium text-ink"
											>{className(row.class)}</th
										>
										<td class="py-1 pr-2 text-ink" data-testid="permission-outcome-{row.class}"
											>{outcomeText(row)}</td
										>
										<td class="py-1 text-ink-muted" data-testid="permission-reason-{row.class}"
											>{reasonText(row)}</td
										>
									</tr>
								{/each}
							</tbody>
						</table>
						<a
							href="{base}/workspace?tab=agents"
							onclick={leave}
							class="mt-1 mr-3 inline-block text-xs text-ink-muted underline hover:text-ink"
							data-testid="permission-agents-link">{m["code.permissions.agents_link"]()}</a
						>
						{#if reviewerFor(setup)}
							<a
								href="{base}/settings/review-log"
								onclick={leave}
								class="mt-1 inline-block text-xs text-ink-muted underline hover:text-ink"
								data-testid="permission-review-log-link"
								>{m["code.permissions.review_log_link"]()}</a
							>
						{/if}
					</div>
				{/if}

				<div>
					<p class="mb-1 font-medium text-ink">{m["code.permissions.exceptions"]()}</p>
					{#if exceptions.length === 0}
						<p class="text-ink-muted">
							{m["code.permissions.exceptions_none"]()}
						</p>
					{:else}
						<ul class="flex flex-col gap-1" data-testid="permission-exceptions">
							{#each exceptions as exception (exception.id)}
								<li
									class="flex flex-wrap items-center gap-1.5"
									data-testid="permission-exception-item"
								>
									<span class="text-ink-muted">{m["code.permissions.allowed_for_session"]()}</span>
									<span class="min-w-0 truncate font-mono text-ink">
										{exception.patterns.length > 0
											? exception.patterns.join(", ")
											: exception.permission}
									</span>
									{#if exception.permission !== "bash" && exception.patterns.length > 0}
										<span class="text-ink-faint">({exception.permission})</span>
									{/if}
									<span class="min-w-0 flex-1"></span>
									{#if exception.removable === false}
										<span class="text-ink-faint">{m["code.permissions.held"]()}</span>
									{:else}
										<button
											type="button"
											class="rounded-lg border border-line px-2 py-0.5 text-xs font-medium text-ink-muted hover:bg-sunken disabled:opacity-60"
											disabled={removing !== null}
											title={m["code.permissions.remove_title"]()}
											aria-label={m["code.permissions.remove_label"]({
												permission: exception.permission,
											})}
											onclick={() => void remove(exception.id)}
										>
											{removing === exception.id
												? m["code.permissions.removing"]()
												: m["code.permissions.remove"]()}
										</button>
									{/if}
								</li>
							{/each}
						</ul>
						<p class="mt-1 text-ink-faint">
							{m["code.permissions.exceptions_note"]()}
						</p>
					{/if}
				</div>

				{#if !subagent}
					<SessionConnectors {deviceId} sessionId={agentId} />
				{/if}
			</div>
		{:else if !codeReauth.required}
			{#if loading}
				<p class="text-sm text-ink-muted" data-testid="permissions-loading">
					{m["code.permissions.reading"]()}
				</p>
			{:else if missing}
				<p class="text-sm text-ink-muted" data-testid="permissions-unavailable">
					{m["code.permissions.too_old"]()}
				</p>
			{:else}
				<p class="text-sm text-ink-muted" data-testid="permissions-unavailable">
					{m["code.permissions.no_answer"]()}
				</p>
			{/if}
		{/if}
		<!-- While the sign-in is stale the detail goes, with the fallback:
		     the server refuses every call anyway, and what it held was
		     machine-derived. -->
		<div class={s.SHEET_FOOTER}>
			<button type="button" class={s.PRIMARY} onclick={onclose} data-testid="permissions-done"
				>{m["code.permissions.done"]()}</button
			>
		</div>
	</div>
</Modal>
