<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import { tap } from "$lib/utils/haptics";

	interface Props {
		checked: boolean;
		name: string;
		size?: "sm" | "md";
		disabled?: boolean;
		/** The switch's accessible name: what it turns on or off. Defaults to a generic word. */
		label?: string;
		/** The id of the element that explains it, read after the name. */
		describedby?: string;
	}

	let {
		checked = $bindable(),
		name,
		size = "md",
		disabled = false,
		label,
		describedby,
	}: Props = $props();

	// Explicit class strings per size (Tailwind needs literal class names to scan).
	const trackClasses = $derived(
		size === "sm"
			? "h-3.5 w-6 p-0.5 peer-checked:[&>div]:translate-x-2.5"
			: "h-5 w-9 p-0.5 peer-checked:[&>div]:translate-x-4"
	);
	const thumbClasses = $derived(size === "sm" ? "h-2.5 w-2.5" : "size-4");

	function toggle() {
		if (disabled) return;
		checked = !checked;
		tap();
	}

	/**
	 * The visible control, not the hidden input, owns the click. Without this a
	 * switch nested in a `<label>` toggles twice per trusted click: once here,
	 * and once more when the label forwards its activation to the input — which
	 * nets to no change and reads as the switch being stuck. Cancelling the
	 * event's default stops the forwarded click; a click on the label's text
	 * still reaches the input and toggles once, as before.
	 */
	function onToggleClick(event: MouseEvent) {
		event.preventDefault();
		toggle();
	}

	function onKeydown(e: KeyboardEvent) {
		if (disabled) return;
		if (e.key === " " || e.key === "Enter") {
			e.preventDefault();
			toggle();
		}
	}
</script>

<!--
	The track and thumb are the `SWITCH_*` recipe in `overlay/styles.ts`. The structure is kept as it was (a
	hidden checkbox that carries the form value, and the visible `role="switch"` that owns the click and
	the keys) so callers, forms and tests see the same elements; Bits UI `Switch` would replace both.
-->
<input
	bind:checked
	{disabled}
	type="checkbox"
	{name}
	class="peer pointer-events-none absolute opacity-0"
/>
<div
	aria-checked={checked}
	aria-disabled={disabled}
	aria-roledescription={m["app.switch.role_description"]()}
	aria-label={label ?? m["app.switch.label"]()}
	aria-describedby={describedby}
	role="switch"
	tabindex={disabled ? -1 : 0}
	onclick={onToggleClick}
	onkeydown={onKeydown}
	class="relative inline-flex shrink-0 items-center rounded-full bg-line-strong transition-colors peer-checked:bg-accent-solid focus-visible:shadow-focus focus-visible:outline-hidden {trackClasses} {disabled
		? 'cursor-not-allowed opacity-50'
		: 'cursor-pointer hover:peer-checked:bg-accent-solid-hover'}"
>
	<div class="rounded-full bg-white shadow-sm transition-transform {thumbClasses}"></div>
</div>
