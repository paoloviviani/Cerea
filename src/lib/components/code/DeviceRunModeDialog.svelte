<!--
	What the machine's run-mode label means and how to stop or remove it: the content the Agents
	list used to show as a "Runs as a service" disclosure under the machine's name, now opened
	from the machine's ⋯ menu ("How it runs…").
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import Modal from "#lib/components/Modal.svelte";
	import * as s from "#lib/components/overlay/styles.ts";
	import type { CodeDeviceView } from "#lib/server/codeDevices.ts";
	import { displayRunMode } from "#lib/galopinRunMode.ts";

	interface Props {
		device: CodeDeviceView;
		onclose: () => void;
	}

	let { device, onclose }: Props = $props();

	const mode = $derived(displayRunMode(device));
</script>

{#if mode}
	<Modal width="max-w-md" closeButton labelledBy="run-mode-title" {onclose}>
		<div class="p-6" data-testid="device-run-mode-dialog" data-mode={mode}>
			<h2 id="run-mode-title" class={s.TITLE}>
				{mode === "service"
					? m["code.nav.run_mode_service"]()
					: mode === "system_service"
						? m["code.nav.run_mode_system_service"]()
						: mode === "terminal"
							? m["code.nav.run_mode_terminal"]()
							: mode === "mac_app"
								? m["code.nav.run_mode_mac_app"]()
								: mode === "desktop_app"
									? m["code.nav.run_mode_desktop_app"]()
									: m["code.nav.run_mode_docker"]()}
			</h2>
			<p class="{s.SUBTITLE} mb-3 truncate">{device.name}</p>
			<p class="text-sm text-ink" data-testid="device-run-mode-help">
				{mode === "service"
					? m["code.nav.run_mode_service_title"]()
					: mode === "system_service"
						? m["code.nav.run_mode_system_service_title"]()
						: mode === "terminal"
							? m["code.nav.run_mode_terminal_title"]()
							: mode === "mac_app"
								? m["code.nav.run_mode_mac_app_title"]()
								: mode === "desktop_app"
									? m["code.nav.run_mode_desktop_app_title"]()
									: m["code.nav.run_mode_docker_title"]()}
			</p>
		</div>
	</Modal>
{/if}
