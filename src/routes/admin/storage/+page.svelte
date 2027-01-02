<!--
	What the chat keeps, and for how long.

	Two settings: how many days files produced by code (documents,
	spreadsheets, charts from the Python sandbox) are kept, and how many versions
	of one artifact are kept (C122). Text artifacts and uploaded attachments live
	with their conversation and have no expiry, which the screen says, so nobody
	reads this as "everything goes after N days".

	A shorter period deletes files, so its cost is said before it is saved: under the number while
	it is typed, and in a question when that ends "Never expire". Switching that off therefore waits
	for its number of days: the number is typed first, and both go in one save.
-->
<script lang="ts">
	import { onMount } from "svelte";
	import { goto } from "$app/navigation";
	import { page } from "$app/state";
	import { base } from "#lib/utils/base.ts";
	import { m } from "#lib/paraglide/messages.js";
	import { formatNumber } from "#lib/i18n/format.ts";
	import { INPUT, NOTICE_WARN } from "#lib/components/overlay/styles.ts";
	import TopicBody from "#lib/components/settings/TopicBody.svelte";
	import SettingsCard from "#lib/components/settings/SettingsCard.svelte";
	import SettingRow from "#lib/components/settings/SettingRow.svelte";
	import SwitchRow from "#lib/components/settings/SwitchRow.svelte";
	import ConfirmDialog from "#lib/components/settings/ConfirmDialog.svelte";
	import {
		adminSettings,
		filesExpiring,
		type StorageSetting,
	} from "#lib/settings/adminSettings.svelte.ts";
	import { Draft, offerDraft, saveOnEnter } from "#lib/settings/draft.svelte.ts";

	const setting = adminSettings().storage;
	const data = $derived(setting.data);

	// The shared links were a section of this page, and have a screen of their own.
	onMount(() => {
		if (page.url.hash === "#shared-links")
			void goto(`${base}/admin/shared-links`, { replaceState: true });
	});

	const keptDays = (from: StorageSetting | null) => from?.retentionDays || null;
	const versionsText = (from: StorageSetting | null) =>
		from && from.maxArtifactVersions > 0 ? String(from.maxArtifactVersions) : "";

	const days = new Draft<number | null>(() => keptDays(setting.data));
	const versions = new Draft(() => versionsText(setting.data));

	/** "Never expire" was switched off and the days are not saved yet. */
	let ending = $state(false);
	const forever = $derived(data?.retentionDays === 0 && !ending);
	const daysBad = $derived(
		!forever &&
			(!Number.isInteger(days.value) ||
				Number(days.value) < 1 ||
				Number(days.value) > (data?.maxDays ?? 3650))
	);
	const versionsWanted = $derived(versions.value.trim() === "" ? 0 : Number(versions.value));
	const versionsBad = $derived(
		!Number.isInteger(versionsWanted) ||
			versionsWanted < 0 ||
			versionsWanted > (data?.maxArtifactVersionsLimit ?? 1000)
	);

	/** "Never expire" is about to end, and the user is asked. */
	let asking = $state(false);
	async function save() {
		asking = false;
		const settle = [days.sending(), versions.sending()];
		const from = {
			days: days.dirty ? days.over : undefined,
			versions: versions.dirty ? versions.over : undefined,
		};
		const kept = await setting.save(
			{
				...(days.dirty ? { retentionDays: Number(days.value) } : {}),
				...(versions.dirty ? { maxArtifactVersions: versionsWanted } : {}),
			},
			{
				unchanged: (now) =>
					(from.days === undefined || keptDays(now) === from.days) &&
					(from.versions === undefined || versionsText(now) === from.versions),
			}
		);
		settle.forEach((done) => done(kept));
		if (setting.data?.retentionDays !== 0) ending = false;
	}
	offerDraft(() => ({
		dirty: ending || days.dirty || versions.dirty,
		invalid: daysBad || versionsBad,
		busy: setting.busy,
		save: () => {
			if (ending) asking = true;
			else void save();
		},
		discard: () => {
			ending = false;
			days.reset();
			versions.reset();
		},
	}));

	const keep = (retentionDays: number) =>
		setting.save({ retentionDays }, { shown: { retentionDays } });

	function setForever(on: boolean) {
		days.reset();
		if (!on) {
			ending = true;
			days.value = data?.defaultDays ?? 90;
		} else if (ending) ending = false;
		else void keep(0);
	}

	// The cost of a shorter period, for the value being typed.
	const shorter = $derived(
		days.dirty && !daysBad && (ending || Number(days.value) < Number(days.over)) ? days.value : null
	);
	let cost = $state<{ days: number; files: number; bytes: number } | null>(null);
	$effect(() => {
		const target = shorter;
		cost = null;
		if (target === null) return;
		let current = true;
		const timer = setTimeout(async () => {
			try {
				const answer = await filesExpiring(target);
				if (current) cost = { days: target, files: answer.files, bytes: answer.bytes };
			} catch {
				// The number is a courtesy: without it the question says what happens in general.
			}
		}, 250);
		return () => {
			current = false;
			clearTimeout(timer);
		};
	});
	const costText = $derived(
		cost &&
			(cost.files === 0
				? m["admin.storage.preview.none"]()
				: m["admin.storage.preview.some"]({
						count: cost.files,
						size: size(cost.bytes),
						days: cost.days,
					}))
	);

	function size(bytes: number): string {
		if (bytes < 1024 * 1024)
			return m["admin.storage.size.kb"]({
				value: formatNumber(Math.max(1, Math.round(bytes / 1024))),
			});
		if (bytes < 1024 * 1024 * 1024)
			return m["admin.storage.size.mb"]({
				value: formatNumber(bytes / (1024 * 1024), {
					minimumFractionDigits: 1,
					maximumFractionDigits: 1,
				}),
			});
		return m["admin.storage.size.gb"]({
			value: formatNumber(bytes / (1024 * 1024 * 1024), {
				minimumFractionDigits: 2,
				maximumFractionDigits: 2,
			}),
		});
	}
</script>

<svelte:head
	><title>{m["admin.layout.section.storage"]()} · {m["admin.layout.title"]()}</title></svelte:head
>

<TopicBody {setting} envName="CHAT_FILE_RETENTION_DAYS">
	{#snippet children(summary)}
		<SettingsCard title={m["admin.storage.title"]()} note={m["admin.storage.description"]()}>
			<p class="p-4 text-sm" data-testid="storage-usage">
				{summary.files === 0
					? m["admin.storage.usage.none"]()
					: m["admin.storage.usage.some"]({ count: summary.files, size: size(summary.bytes) })}
			</p>
			<SwitchRow
				name="storage-forever"
				label={m["admin.storage.never_expire"]()}
				checked={forever}
				disabled={!summary.configurable}
				testid="storage-forever"
				onchange={setForever}
			/>
			{#if !forever}
				<SettingRow
					label={m["admin.storage.keep_for"]()}
					for="storage-days"
					description={m["admin.storage.default_days"]({ days: summary.defaultDays })}
				>
					<span class="flex items-center gap-2 text-sm text-ink-muted">
						<input
							id="storage-days"
							type="number"
							inputmode="numeric"
							min="1"
							max={summary.maxDays}
							step="1"
							bind:value={days.value}
							onkeydown={saveOnEnter}
							disabled={!summary.configurable}
							aria-invalid={daysBad}
							class="{INPUT} !w-24"
							data-testid="storage-days"
						/>
						{m["admin.storage.days_unit"]()}
					</span>
					{#snippet after()}
						{#if daysBad}
							<p class="text-sm text-danger" role="alert">
								{m["admin.storage.invalid"]({ max: summary.maxDays })}
							</p>
						{:else if costText}
							<p class={NOTICE_WARN} role="status" data-testid="storage-expiring">{costText}</p>
						{/if}
					{/snippet}
				</SettingRow>
			{/if}
		</SettingsCard>

		<SettingsCard
			title={m["admin.storage.versions.title"]()}
			note={m["admin.storage.versions.help"]()}
		>
			<SettingRow
				label={m["admin.storage.versions.label"]()}
				for="storage-versions"
				description={m["admin.storage.versions.env"]({
					value:
						summary.maxArtifactVersionsEnv > 0
							? String(summary.maxArtifactVersionsEnv)
							: m["admin.storage.versions.unlimited"](),
				})}
			>
				<input
					id="storage-versions"
					type="text"
					inputmode="numeric"
					bind:value={versions.value}
					onkeydown={saveOnEnter}
					placeholder={m["admin.storage.versions.unlimited"]()}
					aria-invalid={versionsBad}
					class="{INPUT} !w-28"
					data-testid="max-versions-input"
				/>
				{#snippet after()}
					{#if versionsBad}
						<p class="text-sm text-danger" role="alert">
							{m["admin.storage.versions.invalid"]({ max: summary.maxArtifactVersionsLimit })}
						</p>
					{/if}
					{#if summary.maxArtifactVersionsOverridden}
						<button
							type="button"
							class="min-h-8 w-fit text-sm text-accent hover:underline max-lg:min-h-11"
							onclick={() => {
								versions.reset();
								void setting.save({ maxArtifactVersions: null });
							}}
							data-testid="max-versions-reset"
						>
							{m["admin.storage.versions.reset"]()}
						</button>
					{/if}
				{/snippet}
			</SettingRow>
		</SettingsCard>
	{/snippet}
</TopicBody>

{#if asking}
	<ConfirmDialog
		title={m["admin.storage.confirm_expire.title"]({ days: Number(days.value) })}
		body={costText ?? m["admin.storage.confirm_expire.body"]()}
		cancel={m["settings.confirm.cancel"]()}
		confirm={m["admin.storage.confirm_expire.confirm"]()}
		testid="storage-confirm-expire"
		oncancel={() => (asking = false)}
		onconfirm={() => void save()}
	/>
{/if}
