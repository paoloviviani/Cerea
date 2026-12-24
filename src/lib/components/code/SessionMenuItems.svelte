<!--
	What a session's ⋯ menu offers, for every row that is a session: under Computers and in the
	sidebar's list. It only asks; `SessionDialogs`, mounted once by the list that owns the row,
	does the rest.
-->
<script lang="ts">
	import { page } from "$app/state";
	import { goto } from "$app/navigation";
	import { base } from "#lib/utils/base.ts";
	import { m } from "#lib/paraglide/messages.js";
	import { DropdownMenu } from "bits-ui";
	import LucideClock from "~icons/lucide/clock";
	import LucideShield from "~icons/lucide/shield";
	import LucidePencil from "~icons/lucide/pencil";
	import LucideTrash2 from "~icons/lucide/trash-2";
	import { MENU_ITEM, MENU_ITEM_DANGER } from "./RowMenu.svelte";
	import type { SessionRequest } from "./SessionDialogs.svelte";
	import type { CodeDeviceView } from "#lib/codeApi.ts";
	import type { CodeAgentSession } from "#lib/types/CodeAgent.ts";

	interface Props {
		device: CodeDeviceView;
		agent: CodeAgentSession;
		onrequest: (request: SessionRequest) => void;
	}
	let { device, agent, onrequest }: Props = $props();
</script>

{#if page.data.codeSchedulesEnabled === true}
	<DropdownMenu.Item
		class={MENU_ITEM}
		onSelect={() =>
			goto(
				`${base}/tools/schedules?kind=agent&new=1&device=${device.id}&ws=${agent.workspaceId}&agent=${agent.id}`
			)}
	>
		<LucideClock class="size-4 opacity-90 dark:opacity-80" />
		{m["code.nav.schedule_this"]()}
	</DropdownMenu.Item>
{/if}
{#if !agent.parentId}
	<!-- Permissions belong to the session, so the item lives on its row's menu, next to rename
	     and archive; the dialog reads that session's rules itself. A subagent follows its root's
	     setting and has no rules of its own to read. -->
	<DropdownMenu.Item
		class={MENU_ITEM}
		onSelect={() => onrequest({ kind: "permissions", device, agent })}
	>
		<LucideShield class="size-4 opacity-90 dark:opacity-80" />
		{m["code.nav.permissions"]()}
	</DropdownMenu.Item>
{/if}
<DropdownMenu.Item class={MENU_ITEM} onSelect={() => onrequest({ kind: "rename", device, agent })}>
	<LucidePencil class="size-4 opacity-90 dark:opacity-80" />
	{m["code.nav.rename"]()}
</DropdownMenu.Item>
<DropdownMenu.Item class={MENU_ITEM} onSelect={() => onrequest({ kind: "archive", device, agent })}>
	<LucideTrash2 class="size-4 opacity-90 dark:opacity-80" />
	{m["code.nav.archive"]()}
</DropdownMenu.Item>
<DropdownMenu.Item
	class={MENU_ITEM_DANGER}
	onSelect={() => onrequest({ kind: "delete", device, agent })}
>
	<LucideTrash2 class="size-4 opacity-90 dark:opacity-80" />
	{m["code.nav.delete"]()}
</DropdownMenu.Item>
