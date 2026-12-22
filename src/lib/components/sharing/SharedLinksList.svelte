<!--
	A table of share links (ADR 0120), for Settings (your own) and Administration (all).
	Never shows a link's address: only its hash is stored.
-->
<script lang="ts">
	import { base } from "#lib/utils/base.ts";
	import { m } from "#lib/paraglide/messages.js";
	import { formatDate, formatNumber } from "#lib/i18n/format.ts";
	import type { ShareLink } from "#lib/utils/shareLinks.ts";

	interface Props {
		links: ShareLink[];
		/** Administration also shows who shared it. */
		showOwner?: boolean;
		busyId?: string | null;
		onrevoke: (link: ShareLink) => void;
	}

	let { links, showOwner = false, busyId = null, onrevoke }: Props = $props();

	const th = "px-3 py-2 text-left text-xs font-medium text-ink-faint";
	const td = "px-3 py-2 align-top text-sm text-ink";
</script>

<div class="overflow-x-auto rounded-lg border border-line bg-surface">
	<table class="w-full min-w-[640px] border-collapse" data-testid="shared-links-table">
		<thead>
			<tr class="border-b border-line">
				<th class={th}>{m["share.list.col_artifact"]()}</th>
				<th class={th}>{m["share.list.col_chat"]()}</th>
				{#if showOwner}<th class={th}>{m["share.list.col_owner"]()}</th>{/if}
				<th class={th}>{m["share.list.col_audience"]()}</th>
				<th class={th}>{m["share.list.col_expires"]()}</th>
				<th class={th}>{m["share.list.col_views"]()}</th>
				<th class={th}>{m["share.list.col_created"]()}</th>
				<th class={th}><span class="sr-only">{m["share.list.revoke"]()}</span></th>
			</tr>
		</thead>
		<tbody>
			{#each links as link (link.id)}
				<tr class="border-b border-line-quiet last:border-0" data-testid="shared-link-row">
					<td class={td}>{link.title}</td>
					<td class={td}>
						{#if link.source === "agent"}
							{link.conversationTitle
								? m["share.list.agent_on"]({ computer: link.conversationTitle })
								: m["share.list.agent"]()}
						{:else}
							<a
								class="text-accent hover:underline"
								href="{base}/conversation/{link.conversationId}"
							>
								{link.conversationTitle}
							</a>
						{/if}
					</td>
					{#if showOwner}<td class={td}>{link.ownerName}</td>{/if}
					<td class={td}>
						{link.audience === "anyone"
							? m["share.list.audience_anyone"]()
							: m["share.list.audience_signed_in"]()}
					</td>
					<td class={td}>
						{#if link.status === "revoked"}
							{m["share.list.status_revoked"]()}
						{:else if link.status === "expired"}
							{m["share.list.status_expired"]()}
						{:else if link.expiresAt}
							{formatDate(link.expiresAt)}
						{:else}
							{m["share.list.never"]()}
						{/if}
					</td>
					<td class={td}>{formatNumber(link.views)}</td>
					<td class={td}>{formatDate(link.createdAt)}</td>
					<td class="{td} text-right">
						{#if link.status !== "revoked"}
							<button
								type="button"
								class="rounded-lg border border-line px-2 py-1 text-xs font-medium hover:bg-hover disabled:opacity-50"
								disabled={busyId === link.id}
								aria-label={m["share.list.revoke_named"]({ title: link.title })}
								onclick={() => onrevoke(link)}
							>
								{m["share.list.revoke"]()}
							</button>
						{/if}
					</td>
				</tr>
			{/each}
		</tbody>
	</table>
</div>
