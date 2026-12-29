<!--
	The send button of a composer. While something runs, `onstopandsend` adds the chevron beside it
	with "Stop and send". The chat and the agent composer share it.
-->
<script lang="ts">
	import { DropdownMenu } from "bits-ui";
	import IconArrowUp from "~icons/lucide/arrow-up";
	import LucideChevronDown from "~icons/lucide/chevron-down";
	import { MENU_CONTENT } from "#lib/components/overlay/styles.ts";

	interface Props {
		disabled: boolean;
		/** Nothing to send yet: drawn quiet. */
		muted: boolean;
		label: string;
		title?: string;
		/** The id of the text that says why it is disabled. */
		describedby?: string;
		class?: string;
		moreLabel?: string;
		queueLabel?: string;
		onqueue?: () => void;
		steerLabel?: string;
		onsteer?: () => void;
		stopAndSendLabel?: string;
		onstopandsend?: () => void;
	}

	let {
		disabled,
		muted,
		label,
		title,
		describedby,
		class: classes = "",
		moreLabel,
		queueLabel,
		onqueue,
		steerLabel,
		onsteer,
		stopAndSendLabel,
		onstopandsend,
	}: Props = $props();

	const hasMenu = $derived(Boolean(onqueue || onsteer || onstopandsend));

	const tone = $derived(
		muted
			? "bg-sunken text-ink-faint"
			: "bg-accent-solid text-white enabled:hover:bg-accent-solid-hover"
	);
</script>

<span class="flex items-end {classes}">
	<button
		class="btn size-8 self-end transition-colors focus-visible:shadow-focus {hasMenu
			? 'rounded-l-full rounded-r-none'
			: 'rounded-full'} {tone}"
		{disabled}
		type="submit"
		aria-label={label}
		aria-describedby={describedby}
		{title}
		name="submit"
	>
		<IconArrowUp />
	</button>
	{#if hasMenu}
		<DropdownMenu.Root>
			<DropdownMenu.Trigger
				class="btn h-8 w-5 flex-none self-end rounded-l-none rounded-r-full px-0 transition-colors focus-visible:shadow-focus {tone}"
				{disabled}
				aria-label={moreLabel}
			>
				<LucideChevronDown class="size-3" />
			</DropdownMenu.Trigger>
			<DropdownMenu.Portal>
				<DropdownMenu.Content
					class={MENU_CONTENT}
					side="top"
					align="end"
					sideOffset={8}
					trapFocus={false}
					onCloseAutoFocus={(e) => e.preventDefault()}
					interactOutsideBehavior="defer-otherwise-close"
				>
					{#if onqueue}
						<DropdownMenu.Item
							class="flex h-9 items-center gap-1.5 rounded-md px-2 text-sm text-ink-muted select-none focus-visible:outline-hidden data-highlighted:bg-hover sm:h-8"
							onSelect={() => onqueue?.()}
						>
							<span class="whitespace-nowrap">{queueLabel}</span>
						</DropdownMenu.Item>
					{/if}
					{#if onsteer}
						<DropdownMenu.Item
							class="flex h-9 items-center gap-1.5 rounded-md px-2 text-sm text-ink-muted select-none focus-visible:outline-hidden data-highlighted:bg-hover sm:h-8"
							onSelect={() => onsteer?.()}
						>
							<span class="whitespace-nowrap">{steerLabel}</span>
						</DropdownMenu.Item>
					{/if}
					{#if onstopandsend}
						<DropdownMenu.Item
							class="flex h-9 items-center gap-1.5 rounded-md px-2 text-sm text-ink-muted select-none focus-visible:outline-hidden data-highlighted:bg-hover sm:h-8"
							onSelect={() => onstopandsend?.()}
						>
							<span class="whitespace-nowrap">{stopAndSendLabel}</span>
						</DropdownMenu.Item>
					{/if}
				</DropdownMenu.Content>
			</DropdownMenu.Portal>
		</DropdownMenu.Root>
	{/if}
</span>
