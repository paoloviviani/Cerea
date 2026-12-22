<!--
	How this computer's galopin is kept running, as a short muted label in the machine's band, next
	to its name ("service", "terminal", "Desktop app", "container"). The words that say what it means ("Runs as a
	service") are the label's accessible name and tooltip; the full guidance (how to stop or remove
	it) lives in the machine's ⋯ menu, "How it runs…" (DeviceRunModeDialog). galopin reports the mode
	in its hello (`agent.runMode`); an older galopin reports none and nothing is shown. The retired
	Mac connector is the one mode that needs the user to act, so its label is amber.
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import type { CodeDeviceView } from "#lib/server/codeDevices.ts";
	import { displayRunMode } from "#lib/galopinRunMode.ts";

	interface Props {
		device: CodeDeviceView;
	}

	let { device }: Props = $props();

	const mode = $derived(displayRunMode(device));
	const short = $derived(
		mode === "service" || mode === "system_service"
			? m["code.nav.run_mode_short_service"]()
			: mode === "terminal"
				? m["code.nav.run_mode_short_terminal"]()
				: mode === "mac_app"
					? m["code.nav.run_mode_short_mac_app"]()
					: mode === "desktop_app"
						? m["code.nav.run_mode_short_desktop_app"]()
						: m["code.nav.run_mode_short_docker"]()
	);
	const full = $derived(
		mode === "service"
			? m["code.nav.run_mode_service"]()
			: mode === "system_service"
				? m["code.nav.run_mode_system_service"]()
				: mode === "terminal"
					? m["code.nav.run_mode_terminal"]()
					: mode === "mac_app"
						? m["code.nav.run_mode_mac_app"]()
						: mode === "desktop_app"
							? m["code.nav.run_mode_desktop_app"]()
							: m["code.nav.run_mode_docker"]()
	);
</script>

{#if mode}
	<span
		class="shrink-0 text-xs font-medium {mode === 'mac_app' ? 'text-warn' : 'text-ink-muted'}"
		data-testid="device-run-mode"
		data-mode={mode}
		title={full}
	>
		<span aria-hidden="true">{short}</span><span class="sr-only">{full}</span>
	</span>
{/if}
