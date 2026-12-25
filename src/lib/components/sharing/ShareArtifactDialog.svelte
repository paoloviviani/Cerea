<!--
	Share link… (ADR 0120): make, change and revoke the public link to one artifact.

	A link shows a frozen copy of one version; the dialog says so, and says in
	plain words who will see it. The token is shown once, when the link is made
	(or replaced): only its hash is stored, so a reopened dialog manages the link
	but cannot show it again.
-->

<script lang="ts" module>
	import { SELECT_NATIVE } from "#lib/components/overlay/styles.ts";
	import type { ShareExpiry, ShareLink as Link } from "#lib/utils/shareLinks.ts";

	export type SharedArtifact =
		| {
				kind: "text";
				identifier: string;
				title: string;
				type: string;
				version: number;
				/** The messages that made this version and the newest: they say which branch counts. */
				messageId?: string;
				latestMessageId?: string;
				/** The newest version the chat has, to say when the link is behind it. */
				latestVersion: number;
				content: string;
		  }
		| { kind: "file"; name: string; sha256: string; mime: string; size: number };

	const ghost =
		"inline-flex items-center rounded-lg border border-line bg-surface px-3 py-1.5 text-sm font-medium text-ink shadow-sm outline-hidden hover:bg-hover disabled:opacity-50";
	const primary =
		"inline-flex items-center rounded-lg bg-accent-solid px-3 py-1.5 text-sm font-medium text-white hover:bg-accent-solid-hover disabled:opacity-50";

	/** The dropdown's value for a link: the nearest offered period still ahead, or never. */
	function currentExpiryDays(link: Link): ShareExpiry {
		if (!link.expiresAt) return null;
		const left = (new Date(link.expiresAt).getTime() - Date.now()) / 86_400_000;
		if (left <= 7) return 7;
		if (left <= 30) return 30;
		return 90;
	}
</script>

<script lang="ts">
	import { onMount } from "svelte";
	import { m } from "#lib/paraglide/messages.js";
	import { formatDate } from "#lib/i18n/format.ts";
	import Modal from "#lib/components/Modal.svelte";
	import CopyToClipBoardBtn from "#lib/components/CopyToClipBoardBtn.svelte";
	import LucideX from "~icons/lucide/x";
	import {
		createShare,
		fileShareIds,
		listShares,
		revokeShare,
		updateShare,
		type ShareLink,
	} from "#lib/utils/shareLinks.ts";

	interface Props {
		/** The chat the artifact is from; absent for a file an agent showed (`agent`). */
		conversationId?: string;
		/**
		 * A file an agent showed and Cerea kept a copy of (ADR 0150 item 3): its registry entry and
		 * the version shown. The link is made to that version of the copy, by the same route.
		 */
		agent?: { fileId: string; versionId: string };
		artifact: SharedArtifact;
		onclose?: () => void;
	}

	let { conversationId, agent, artifact, onclose }: Props = $props();

	const audienceOf = (link: ShareLink) => (link.audience === "anyone" ? "anyone" : "signed_in");

	const artifactId = $derived(
		agent ? agent.fileId : artifact.kind === "text" ? artifact.identifier : artifact.name
	);
	const KIND_LABELS: Record<string, () => string> = {
		html: m["chat.artifact.kind.html"],
		react: m["chat.artifact.kind.react"],
		svg: m["chat.artifact.kind.svg"],
		markdown: m["chat.artifact.kind.markdown"],
		mermaid: m["chat.artifact.kind.mermaid"],
		slides: m["chat.artifact.kind.slides"],
		table: m["chat.artifact.kind.table"],
		code: m["chat.artifact.kind.code"],
	};
	const heading = $derived(artifact.kind === "text" ? artifact.title : artifact.name);

	let loading = $state(true);
	let existing = $state<ShareLink | null>(null);
	let url = $state<string | null>(null);
	let audience = $state<"signed_in" | "anyone">("signed_in");
	let expiry = $state<ShareExpiry>(30);
	let busy = $state(false);
	let failure = $state<string | null>(null);
	let note = $state<string | null>(null);

	const EXPIRIES: Array<{ value: ShareExpiry; label: () => string }> = [
		{ value: 7, label: () => m["share.dialog.expiry_days"]({ days: 7 }) },
		{ value: 30, label: () => m["share.dialog.expiry_days"]({ days: 30 }) },
		{ value: 90, label: () => m["share.dialog.expiry_days"]({ days: 90 }) },
		{ value: null, label: () => m["share.dialog.expiry_never"]() },
	];

	onMount(async () => {
		try {
			const { data } = await listShares();
			existing =
				data.find(
					(link) =>
						link.status === "active" &&
						(agent ? link.source === "agent" : link.conversationId === conversationId) &&
						link.artifactId === artifactId
				) ?? null;
			if (existing) audience = audienceOf(existing);
		} catch {
			failure = m["share.dialog.error"]();
		} finally {
			loading = false;
		}
	});

	async function run(action: () => Promise<void>) {
		busy = true;
		failure = null;
		note = null;
		try {
			await action();
		} catch (err) {
			failure = err instanceof Error && err.message ? err.message : m["share.dialog.error"]();
		} finally {
			busy = false;
		}
	}

	const create = () =>
		run(async () => {
			const common = { audience, expiryDays: expiry };
			let body: Parameters<typeof createShare>[0];
			if (agent) {
				body = {
					...common,
					kind: "agent",
					artifactId: agent.fileId,
					versionId: agent.versionId,
					type: artifact.kind === "text" ? artifact.type : "file",
				};
			} else if (artifact.kind === "text") {
				body = {
					...common,
					conversationId: conversationId ?? "",
					kind: "artifact",
					identifier: artifact.identifier,
					version: artifact.version,
					messageId: artifact.messageId,
				};
			} else {
				const ids = await fileShareIds(conversationId ?? "", artifact.name, artifact.sha256);
				if (!ids) throw new Error(m["share.dialog.error"]());
				body = { ...common, conversationId: conversationId ?? "", kind: "file", ...ids };
			}
			const made = await createShare(body);
			existing = made.share;
			url = made.url;
		});

	const change = (changes: Parameters<typeof updateShare>[1], message?: string) =>
		run(async () => {
			if (!existing) return;
			const done = await updateShare(existing.id, changes);
			existing = done.share;
			if (done.url) url = done.url;
			if (message) note = message;
		});

	const toLatest = () =>
		change(
			{
				toLatest: true,
				// A file agent's copies are not a chat's messages.
				messageId: !agent && artifact.kind === "text" ? artifact.latestMessageId : undefined,
			},
			m["share.dialog.updated"]()
		);

	const revoke = () =>
		run(async () => {
			if (!existing) return;
			await revokeShare(existing.id);
			existing = null;
			url = null;
			note = m["share.dialog.revoked"]();
		});

	const shownAudience = $derived(existing ? existing.audience : audience);
	const behind = $derived(
		existing && artifact.kind === "text" && existing.version !== undefined
			? existing.version < artifact.latestVersion
			: artifact.kind === "file"
	);
	const excerpt = $derived(artifact.kind === "text" ? artifact.content.slice(0, 280) : "");
</script>

<Modal onclose={() => onclose?.()} width="w-[92dvw] md:w-[520px]" labelledBy="share-dialog-title">
	<div class="flex w-full flex-col gap-4 p-6" data-testid="share-dialog">
		<div class="flex items-start justify-between gap-3">
			<h2 id="share-dialog-title" class="text-md font-semibold text-ink">
				{m["share.dialog.title"]()}
			</h2>
			<button
				type="button"
				class="group outline-hidden"
				onclick={() => onclose?.()}
				aria-label={m["app.close"]()}
			>
				<LucideX class="size-5 text-ink-muted group-hover:text-ink-faint" />
			</button>
		</div>

		<!-- The preview: what the link will show, as it stands now. -->
		<section
			class="rounded-lg border border-line bg-sunken p-3 text-sm"
			aria-label={m["share.dialog.preview"]()}
			data-testid="share-preview"
		>
			<p class="font-medium text-ink">{heading}</p>
			<p class="text-xs text-ink-faint">
				{#if artifact.kind === "text"}
					{m["share.dialog.preview_text"]({
						type: (KIND_LABELS[artifact.type] ?? KIND_LABELS.code)(),
						version: artifact.version,
					})}
				{:else}
					{m["share.dialog.preview_file"]({ type: artifact.mime })}
				{/if}
			</p>
			{#if excerpt}
				<pre
					class="mt-2 max-h-24 overflow-hidden text-xs break-words whitespace-pre-wrap text-ink-muted">{excerpt}</pre>
			{/if}
		</section>

		{#if loading}
			<p class="text-sm text-ink-faint">{m["share.dialog.loading"]()}</p>
		{:else}
			<fieldset class="flex flex-col gap-2" disabled={busy}>
				<legend class="mb-1 text-sm font-medium text-ink-muted">
					{m["share.dialog.audience"]()}
				</legend>
				{#each [{ value: "signed_in", label: m["share.dialog.audience_signed_in"]() }, { value: "anyone", label: m["share.dialog.audience_anyone"]() }] as option (option.value)}
					<label class="flex items-center gap-2 text-sm text-ink">
						<input
							type="radio"
							name="share-audience"
							value={option.value}
							checked={shownAudience === option.value}
							onchange={() => {
								audience = option.value as "signed_in" | "anyone";
								if (existing) void change({ audience });
							}}
						/>
						{option.label}
					</label>
				{/each}
			</fieldset>

			<label class="flex flex-col gap-1 text-sm font-medium text-ink-muted">
				{m["share.dialog.expiry"]()}
				<select
					class={SELECT_NATIVE}
					disabled={busy}
					value={String(existing ? currentExpiryDays(existing) : expiry)}
					onchange={(event) => {
						const raw = event.currentTarget.value;
						expiry = raw === "null" ? null : (Number(raw) as ShareExpiry);
						if (existing) void change({ expiryDays: expiry });
					}}
				>
					{#each EXPIRIES as option (String(option.value))}
						<option value={String(option.value)}>{option.label()}</option>
					{/each}
				</select>
				{#if existing?.expiresAt}
					<span class="text-xs font-normal text-ink-faint">
						{m["share.dialog.expires_on"]({ date: formatDate(existing.expiresAt) })}
					</span>
				{/if}
			</label>

			<p
				class="rounded-lg border border-warn/20 bg-warn-subtle p-3 text-sm text-warn"
				data-testid="share-notice"
			>
				{shownAudience === "anyone"
					? m["share.dialog.notice_anyone"]()
					: m["share.dialog.notice_signed_in"]()}
				{agent ? m["share.dialog.notice_frozen_agent"]() : m["share.dialog.notice_frozen"]()}
			</p>

			{#if url}
				<div class="flex flex-col gap-1">
					<label for="share-url" class="text-sm font-medium text-ink-muted">
						{m["share.dialog.link"]()}
					</label>
					<div class="flex items-center gap-2">
						<input
							id="share-url"
							readonly
							value={url}
							class="min-w-0 flex-1 rounded-lg border border-line bg-surface px-2 py-1.5 font-mono text-xs text-ink"
							onfocus={(event) => event.currentTarget.select()}
						/>
						<CopyToClipBoardBtn
							value={url}
							classNames="btn rounded-lg border border-line px-2.5 py-1.5 text-sm"
						>
							<span data-testid="share-copy">{m["share.dialog.copy"]()}</span>
						</CopyToClipBoardBtn>
					</div>
					<p class="text-xs text-ink-faint">{m["share.dialog.link_once"]()}</p>
				</div>
			{:else if existing}
				<p class="text-xs text-ink-faint">
					{m["share.dialog.existing"]({
						date: formatDate(existing.createdAt),
						views: existing.views,
					})}
				</p>
			{/if}

			{#if failure}
				<p class="text-sm text-danger" role="alert">{failure}</p>
			{/if}
			{#if note}
				<p class="text-sm text-ink-muted" role="status">{note}</p>
			{/if}

			<div class="flex flex-wrap items-center justify-end gap-2">
				{#if existing}
					<button type="button" class={ghost} disabled={busy} onclick={revoke}>
						{m["share.dialog.revoke"]()}
					</button>
					<button
						type="button"
						class={ghost}
						disabled={busy}
						onclick={() => change({ rotate: true }, m["share.dialog.replaced"]())}
					>
						{m["share.dialog.replace"]()}
					</button>
					<button type="button" class={ghost} disabled={busy || !behind} onclick={toLatest}>
						{m["share.dialog.update_latest"]()}
					</button>
				{:else}
					<button type="button" class={primary} disabled={busy} onclick={create}>
						{m["share.dialog.create"]()}
					</button>
				{/if}
			</div>
		{/if}
	</div>
</Modal>
