<!--
	"New chat": one click, a link to the start page. Where agents are on, the arrow at its right
	end opens a menu with the two things that can be started, a chat or an agent session.
-->
<script lang="ts">
	import { goto } from "$app/navigation";
	import { base } from "#lib/utils/base.ts";
	import { m } from "#lib/paraglide/messages.js";
	import { DropdownMenu } from "bits-ui";
	import LucideSquarePen from "~icons/lucide/square-pen";
	import LucideChevronDown from "~icons/lucide/chevron-down";
	import LucideMessageSquare from "~icons/lucide/message-square";
	import LucideCodeXml from "~icons/lucide/code-xml";
	import { MENU_CONTENT, MENU_ITEM } from "#lib/components/overlay/styles.ts";
	import NewAgentSession from "../code/NewAgentSession.svelte";
	import { codeReauth } from "#lib/stores/codeReauth.svelte.ts";
	import { isAborted } from "#lib/stores/isAborted.ts";
	import { requireAuthUser } from "#lib/utils/auth.ts";

	let { agents }: { agents: boolean } = $props();

	let sessionOpen = $state(false);
	let menuOpen = $state(false);

	function newChat(event?: MouseEvent) {
		isAborted.set(true);
		if (requireAuthUser()) {
			event?.preventDefault();
			return false;
		}
		return true;
	}

	function newSession() {
		// A stale sign-in cannot start one: /code says why and offers the way back.
		if (codeReauth.required) void goto(`${base}/code`);
		else sessionOpen = true;
	}

	const ITEM = `${MENU_ITEM} h-auto items-start gap-2.5 py-2`;
</script>

<div class="flex items-stretch rounded-lg text-sm font-medium text-ink">
	<a
		href={`${base}/`}
		onclick={newChat}
		class="flex h-9 min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2.5 transition-colors hover:bg-hover focus-visible:shadow-focus focus-visible:outline-hidden max-sm:h-11"
		data-testid="new-chat"
		title={m["app.nav.new_chat_shortcut"]()}
	>
		<LucideSquarePen class="size-4 shrink-0" />
		<span class="truncate">{m["app.nav.new_chat"]()}</span>
	</a>
	{#if agents}
		<DropdownMenu.Root bind:open={menuOpen}>
			<DropdownMenu.Trigger
				class="flex h-9 w-9 flex-none items-center justify-center rounded-lg text-ink-muted transition-colors hover:bg-hover hover:text-ink focus-visible:shadow-focus focus-visible:outline-hidden data-[state=open]:bg-hover max-sm:h-11 max-sm:w-11"
				aria-label={m["app.nav.new_menu"]()}
				title={m["app.nav.new_menu"]()}
				data-testid="new-menu"
			>
				<LucideChevronDown class="size-4" />
			</DropdownMenu.Trigger>
			<!-- Rendered only while open: a mounted portal puts Svelte's event delegation on <body>,
			     and a dialog that stops a click there then costs a link in it its client-side
			     navigation (a full page load instead). -->
			{#if menuOpen}
				<DropdownMenu.Portal>
					<DropdownMenu.Content
						class="{MENU_CONTENT} w-72 max-w-[calc(100vw-1.5rem)]"
						align="end"
						sideOffset={4}
						preventScroll={false}
					>
						<DropdownMenu.Item
							class={ITEM}
							data-testid="new-menu-chat"
							onSelect={() => {
								if (newChat()) void goto(`${base}/`);
							}}
						>
							<LucideMessageSquare class="mt-0.5 size-4 shrink-0" />
							<span class="flex min-w-0 flex-col">
								<span>{m["app.nav.new_chat"]()}</span>
								<span class="text-xs font-normal text-ink-muted"
									>{m["app.nav.new_chat_detail"]()}</span
								>
							</span>
						</DropdownMenu.Item>
						<DropdownMenu.Item class={ITEM} data-testid="new-agent-session" onSelect={newSession}>
							<LucideCodeXml class="mt-0.5 size-4 shrink-0" />
							<span class="flex min-w-0 flex-col">
								<span>{m["app.nav.new_agent_session"]()}</span>
								<span class="text-xs font-normal text-ink-muted"
									>{m["app.nav.new_session_detail"]()}</span
								>
							</span>
						</DropdownMenu.Item>
					</DropdownMenu.Content>
				</DropdownMenu.Portal>
			{/if}
		</DropdownMenu.Root>
	{/if}
</div>

{#if sessionOpen}
	<NewAgentSession onclose={() => (sessionOpen = false)} />
{/if}
