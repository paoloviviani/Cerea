<!--
	Scheduled actions, one page for chats and agents (`/tools/schedules`): the list, the
	editor and one schedule's history, switched by the address — no query the
	list, `?new=1` the editor (`&device=&ws=&agent=` prefill it, which is what a
	session's "Schedule this…" sends), `?schedule=<id>` the history and
	`?schedule=<id>&edit=1` the editor on it. `?kind=chat|agent` filters the list
	(and fixes the kind a new schedule is made as); the sidebar's row passes the
	mode you came from, and All is the page's own default. Like the rest of the
	app the address is the state, so back and reload land where you were.
	(`/code?view=schedules` redirects here.)

	The list shows what a person decides by: where it runs ("machine ›
	workspace › new session | session"), when next (in their own time), how
	the last run went, and the actions. Nothing here talks to a machine; the
	server owns the rows and the executor does the work.
-->
<script lang="ts">
	import { visibleInterval } from "#lib/utils/visibleInterval.ts";
	import { m } from "#lib/paraglide/messages.js";
	import { onMount } from "svelte";
	import { page } from "$app/state";
	import { base } from "#lib/utils/base.ts";
	import { goto } from "$app/navigation";
	import { setScheduleAttention } from "#lib/stores/scheduleAttention.svelte.ts";
	import ScheduleCreatedBy from "./ScheduleCreatedBy.svelte";
	import LucideClock from "~icons/lucide/clock";
	import LucidePlus from "~icons/lucide/plus";
	import LucidePencil from "~icons/lucide/pencil";
	import LucideTrash2 from "~icons/lucide/trash-2";
	import LucidePlay from "~icons/lucide/play";
	import LucideList from "~icons/lucide/list";
	import LucideTriangleAlert from "~icons/lucide/triangle-alert";
	import {
		deleteSchedule,
		listSchedules,
		runScheduleNow,
		updateSchedule,
		type ScheduleRunView,
		type ScheduleView,
	} from "#lib/codeApi.ts";
	import CodeConfirmDialog from "./CodeConfirmDialog.svelte";
	import ScheduleEditor from "./ScheduleEditor.svelte";
	import ScheduleHistory from "./ScheduleHistory.svelte";
	import { codeDeviceList } from "#lib/stores/codeDeviceList.svelte.ts";
	import { formatWhen, RUN_STATUS_TONE } from "#lib/utils/scheduleFormat.ts";
	import { recurrenceLabel, runStatusLabel } from "./scheduleLabels";
	import * as s from "#lib/components/overlay/styles.ts";

	const params = $derived(page.url.searchParams);
	const scheduleId = $derived(params.get("schedule"));
	const editing = $derived(params.get("edit") === "1");
	const creating = $derived(params.get("new") === "1");

	let schedules = $state<ScheduleView[]>([]);
	let limit = $state(20);
	let loading = $state(true);
	let failure = $state<string | null>(null);
	let busyId = $state<string | null>(null);
	let notice = $state<{ id: string; run: ScheduleRunView } | null>(null);
	let confirmDelete = $state<ScheduleView | null>(null);

	// Which kinds this deployment offers this user. The filter only exists when
	// there is more than one to choose between.
	const chatOn = $derived(page.data.chatSchedulesEnabled === true);
	const agentOn = $derived(page.data.codeSchedulesEnabled === true);
	const filterShown = $derived(chatOn && agentOn);
	const requested = $derived(params.get("kind"));
	const filter = $derived<"all" | "chat" | "agent">(
		!filterShown
			? agentOn && !chatOn
				? "agent"
				: chatOn && !agentOn
					? "chat"
					: "all"
			: requested === "chat" || requested === "agent"
				? requested
				: "all"
	);
	const shown = $derived(schedules.filter((x) => filter === "all" || x.kind === filter));
	// A new schedule is made as the filtered kind; under All the editor asks.
	const kind = $derived<"agent" | "chat" | undefined>(filter === "all" ? undefined : filter);

	const address = (extra: Record<string, string> = {}) => {
		const query = new URLSearchParams(filter === "all" ? {} : { kind: filter });
		for (const [key, value] of Object.entries(extra)) query.set(key, value);
		const text = query.toString();
		return `${base}/tools/schedules${text ? `?${text}` : ""}`;
	};
	const filterHref = (next: "all" | "chat" | "agent") =>
		`${base}/tools/schedules${next === "all" ? "" : `?kind=${next}`}`;
	const toList = () => void goto(address());

	async function load() {
		try {
			const answer = await listSchedules();
			schedules = answer.schedules;
			setScheduleAttention(answer.schedules);
			limit = answer.limit;
			failure = null;
		} catch (err) {
			failure = err instanceof Error ? err.message : m["code.schedules.could_not_load"]();
		} finally {
			loading = false;
		}
	}

	// Coming back to the list (after a save, from the history) reads it afresh.
	let wasList = false;
	$effect(() => {
		const onList = !creating && !scheduleId;
		if (onList && !wasList && !loading) void load();
		wasList = onList;
	});

	onMount(() => {
		void load();
		return visibleInterval(() => {
			if (!scheduleId && !creating) void load();
		}, 15_000);
	});

	async function toggle(schedule: ScheduleView) {
		busyId = schedule.id;
		try {
			await updateSchedule(schedule.id, { enabled: !schedule.enabled });
			await load();
		} catch (err) {
			failure = err instanceof Error ? err.message : m["code.schedules.could_not_change"]();
		} finally {
			busyId = null;
		}
	}

	async function runNow(schedule: ScheduleView) {
		busyId = schedule.id;
		notice = null;
		try {
			const { run } = await runScheduleNow(schedule.id);
			notice = { id: schedule.id, run };
			await load();
		} catch (err) {
			failure = err instanceof Error ? err.message : m["code.schedules.could_not_run"]();
		} finally {
			busyId = null;
		}
	}

	async function remove(schedule: ScheduleView) {
		await deleteSchedule(schedule.id);
		confirmDelete = null;
		await load();
	}

	const deviceOnline = (schedule: ScheduleView) => {
		// Only an agent schedule has a machine to be offline.
		if (schedule.kind !== "agent") return true;
		const id = schedule.target.deviceId;
		return codeDeviceList.devices.find((d) => d.id === id)?.online === true;
	};

	const prefill = $derived({
		deviceId: params.get("device") ?? undefined,
		workspaceId: params.get("ws") ?? undefined,
		sessionId: params.get("agent") ?? undefined,
		conversationId: params.get("conversation") ?? undefined,
	});
	const edited = $derived(shown.find((x) => x.id === scheduleId));
</script>

{#if creating}
	<ScheduleEditor {prefill} {kind} onsaved={toList} oncancel={toList} />
{:else if scheduleId && editing}
	{#if edited}
		{#key edited.id}
			<ScheduleEditor editing={edited} {kind} onsaved={toList} oncancel={toList} />
		{/key}
	{:else if loading}
		<p class="p-6 text-sm text-ink-muted">{m["code.schedules.loading"]()}</p>
	{:else}
		<div class="p-6"><div class={s.ERROR}>{m["code.schedules.no_such"]()}</div></div>
	{/if}
{:else if scheduleId}
	<ScheduleHistory {scheduleId} onback={toList} />
{:else}
	<div class="pointer-events-auto scrollbar-custom min-h-0 flex-1 overflow-y-auto p-3 sm:p-6">
		<div class={s.EMBEDDED} data-testid="schedules-list">
			<div class="p-4 sm:p-6">
				<div class={s.HEADER}>
					<h2 class={s.TITLE}>{m["code.schedules.title"]()}</h2>
					<p class={s.SUBTITLE}>
						{filter === "chat"
							? m["code.schedules.subtitle_chat"]()
							: filter === "agent"
								? m["code.schedules.subtitle"]()
								: m["code.schedules.subtitle_all"]()}
					</p>
				</div>

				{#if filterShown}
					<!-- A gray segmented pill. Links, not buttons: the filter is the address, so it survives reload and back. -->
					<div
						class="mb-4 flex w-fit rounded-lg bg-sunken p-0.5"
						role="group"
						aria-label={m["code.schedules.filter_label"]()}
						data-testid="schedules-filter"
					>
						{#each [{ key: "all", label: m["code.schedules.filter_all"]() }, { key: "chat", label: m["code.schedules.filter_chats"]() }, { key: "agent", label: m["code.schedules.filter_agents"]() }] as const as option (option.key)}
							<a
								href={filterHref(option.key)}
								data-testid="schedules-filter-{option.key}"
								aria-current={filter === option.key ? "true" : undefined}
								class="rounded-md px-3 py-1 text-xs font-medium transition-colors {filter ===
								option.key
									? 'bg-surface text-ink shadow-xs'
									: 'text-ink-muted hover:text-ink'}"
							>
								{option.label}
							</a>
						{/each}
					</div>
				{/if}

				<div class="{s.STRIP} {shown.length ? s.STRIP_ACTIVE : s.STRIP_IDLE}">
					<div class="flex items-center gap-3">
						<div class="{s.STRIP_TILE} {shown.length ? '' : 'grayscale'} shrink-0">
							<LucideClock class="size-5 text-accent" />
						</div>
						<div class="min-w-0">
							<p class={s.STRIP_HEADLINE}>
								{m["code.schedules.count"]({ count: shown.length })}
							</p>
							<p class={s.STRIP_DETAIL}>
								{m["code.schedules.on_up_to"]({
									on: shown.filter((x) => x.enabled).length,
									limit,
								})}
							</p>
						</div>
					</div>
					<!-- With nothing listed the empty state below offers it, once. -->
					{#if shown.length > 0}
						<a href={address({ new: "1" })} class={s.PRIMARY} data-testid="new-schedule">
							<LucidePlus class="size-4" />
							{m["code.schedules.new"]()}
						</a>
					{/if}
				</div>

				{#if failure}
					<div class="{s.ERROR} mb-4" role="alert">{failure}</div>
				{/if}

				{#if loading}
					<p class="text-sm text-ink-muted">{m["code.schedules.loading"]()}</p>
				{:else if shown.length === 0}
					<div class={s.EMPTY}>
						<LucideClock class={s.EMPTY_ICON} />
						<p class={s.EMPTY_TITLE}>{m["code.schedules.empty_title"]()}</p>
						<p class="{s.EMPTY_DETAIL} text-center">
							{filter === "chat"
								? m["code.schedules.empty_detail_chat"]()
								: filter === "agent"
									? m["code.schedules.empty_detail"]()
									: m["code.schedules.empty_detail_all"]()}
						</p>
						<a href={address({ new: "1" })} class={s.PRIMARY} data-testid="new-schedule">
							<LucidePlus class="size-4" />
							{m["code.schedules.new"]()}
						</a>
					</div>
				{:else}
					<ul class="space-y-3">
						{#each shown as schedule (schedule.id)}
							<li
								class={s.card(schedule.enabled)}
								data-testid="schedule-row"
								data-schedule-name={schedule.name}
							>
								<div class={s.CARD_BODY}>
									<div class="flex items-start justify-between gap-3">
										<div class="min-w-0">
											<p class="{s.CARD_TITLE} break-words !whitespace-normal">
												{schedule.name}
												<span
													class="ml-1.5 align-middle {s.PILL} {s.PILL_TONES.neutral}"
													data-testid="schedule-kind"
												>
													{schedule.kind === "chat"
														? m["code.schedules.kind_chat"]()
														: m["code.schedules.kind_agent"]()}
												</span>
											</p>
											<p class="text-sm break-words text-ink-muted" data-testid="schedule-target">
												{schedule.targetLabel}
											</p>
											<ScheduleCreatedBy createdBy={schedule.createdBy} class="mt-0.5" />
										</div>
										<button
											type="button"
											role="switch"
											aria-checked={schedule.enabled}
											aria-label={schedule.enabled
												? m["code.schedules.turn_off"]({ name: schedule.name })
												: m["code.schedules.turn_on"]({ name: schedule.name })}
											class="relative mt-0.5 h-5 w-9 shrink-0 rounded-full transition-colors {schedule.enabled
												? 'bg-accent-solid'
												: 'bg-line-strong'} disabled:opacity-50"
											disabled={busyId === schedule.id}
											onclick={() => toggle(schedule)}
										>
											<span
												class="absolute top-0.5 left-0.5 size-4 rounded-full bg-white shadow transition-transform {schedule.enabled
													? 'translate-x-4'
													: ''}"
											></span>
										</button>
									</div>

									<dl class="mt-2 grid grid-cols-1 gap-x-6 gap-y-1 text-xs sm:grid-cols-3">
										<div class="min-w-0">
											<dt class="text-ink-faint">{m["code.schedules.repeats"]()}</dt>
											<dd class="break-words text-ink">
												{recurrenceLabel(schedule.recurrence)}
												<span class="text-ink-muted">· {schedule.timezone}</span>
											</dd>
										</div>
										<div class="min-w-0">
											<dt class="text-ink-faint">{m["code.schedules.next_run"]()}</dt>
											<dd class="text-ink" data-testid="next-run">
												{#if schedule.enabled}
													<!-- In the schedule's own zone, named: the browser's zone may differ. -->
													{formatWhen(schedule.nextRunAt, schedule.timezone)}
													<span class="text-ink-muted">· {schedule.timezone}</span>
												{:else}
													{m["code.schedules.off"]()}
												{/if}
											</dd>
										</div>
										<div class="min-w-0">
											<dt class="text-ink-faint">{m["code.schedules.last_run"]()}</dt>
											<dd class="flex flex-wrap items-center gap-1.5 text-ink">
												{#if schedule.lastStatus}
													<span
														class="{s.PILL} {s.PILL_TONES[RUN_STATUS_TONE[schedule.lastStatus]]}"
														data-testid="last-status"
													>
														{runStatusLabel(schedule.lastStatus)}
													</span>
													{#if schedule.lastRunAt}
														<span class="text-ink-muted"
															>{formatWhen(schedule.lastRunAt, schedule.timezone)}</span
														>
													{/if}
												{:else}
													<span class="text-ink-muted">{m["code.schedules.never"]()}</span>
												{/if}
											</dd>
										</div>
										{#if schedule.maxOccurrences !== undefined}
											<div class="min-w-0">
												<dt class="text-ink-faint">{m["code.schedules.runs"]()}</dt>
												<dd class="text-ink" data-testid="run-progress">
													{m["code.schedules.run_progress"]({
														fired: schedule.firedCount,
														max: schedule.maxOccurrences,
													})}
												</dd>
											</div>
										{/if}
									</dl>

									{#if schedule.again && schedule.enabled}
										<div class="mt-2 text-xs text-ink-muted" data-testid="planned-check">
											<p>
												{m["code.schedules.checks_again"]({
													when: formatWhen(schedule.again.at, schedule.timezone),
												})}
											</p>
											{#if schedule.again.note}
												<p class="break-words">{schedule.again.note}</p>
											{/if}
										</div>
									{/if}

									{#if schedule.disabledReason && !schedule.enabled}
										<p
											class="mt-2 flex items-start gap-1.5 rounded-lg bg-danger-subtle px-2.5 py-1.5 text-xs text-danger"
											data-testid="disabled-reason"
										>
											<LucideTriangleAlert class="mt-px size-3.5 shrink-0" />
											<span class="min-w-0 break-words">{schedule.disabledReason}</span>
										</p>
									{:else if schedule.accessIssue && schedule.enabled}
										<p
											class="mt-2 flex items-start gap-1.5 rounded-lg bg-warn-subtle px-2.5 py-1.5 text-xs text-warn"
											data-testid="access-issue"
										>
											<LucideTriangleAlert class="mt-px size-3.5 shrink-0" />
											<span class="min-w-0 break-words">{schedule.accessIssue}</span>
										</p>
									{:else if !deviceOnline(schedule) && schedule.enabled}
										<p class="mt-2 text-xs text-ink-muted">
											{m["code.schedules.offline_note"]()}
										</p>
									{/if}

									{#if notice?.id === schedule.id}
										<p class="{s.NOTICE} mt-2 break-words" data-testid="run-notice">
											{notice.run.detail
												? m["code.schedules.run_notice"]({
														status: runStatusLabel(notice.run.status),
														detail: notice.run.detail,
													})
												: runStatusLabel(notice.run.status)}
										</p>
									{/if}

									<div class="mt-3 flex flex-wrap gap-2">
										<button
											type="button"
											class={s.CARD_ACTION}
											disabled={busyId === schedule.id}
											onclick={() => runNow(schedule)}
										>
											<LucidePlay class="size-3.5" />
											{m["code.schedules.run_now"]()}
										</button>
										<a href={address({ schedule: schedule.id })} class={s.CARD_ACTION}>
											<LucideList class="size-3.5" />
											{m["code.schedules.history"]()}
										</a>
										<a href={address({ schedule: schedule.id, edit: "1" })} class={s.CARD_ACTION}>
											<LucidePencil class="size-3.5" />
											{m["code.schedules.edit"]()}
										</a>
										<button
											type="button"
											class={s.CARD_DESTRUCTIVE}
											onclick={() => (confirmDelete = schedule)}
										>
											<LucideTrash2 class="size-3.5" />
											{m["code.schedules.delete"]()}
										</button>
									</div>
								</div>
							</li>
						{/each}
					</ul>
				{/if}

				<div class="{s.TIPS} mt-6">
					<p class={s.TIPS_TITLE}>{m["code.schedules.tips.title"]()}</p>
					<ul class={s.TIPS_LIST}>
						<li>{m["code.schedules.tips.spacing"]()}</li>
						<li>{m["code.schedules.tips.offline"]()}</li>
						<li>{m["code.schedules.tips.skipped"]()}</li>
						<li>{m["code.schedules.tips.failures"]()}</li>
						<li>{m["code.schedules.tips.chat"]()}</li>
					</ul>
				</div>
			</div>
		</div>
	</div>
{/if}

{#if confirmDelete}
	{@const target = confirmDelete}
	<CodeConfirmDialog
		title={m["code.schedules.delete_title"]()}
		target={target.name}
		message={m["code.schedules.delete_message"]()}
		confirmLabel={m["code.schedules.delete_title"]()}
		busyLabel={m["code.schedules.deleting"]()}
		onconfirm={() => remove(target)}
		onclose={() => (confirmDelete = null)}
	/>
{/if}
