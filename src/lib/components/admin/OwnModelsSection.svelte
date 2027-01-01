<!--
	Administration -> Agents (ADR 0180): "Allow models outside Pystino". Hidden without a gateway,
	where there are no Pystino models to force.
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import TopicBody from "#lib/components/settings/TopicBody.svelte";
	import SettingsCard from "#lib/components/settings/SettingsCard.svelte";
	import SwitchRow from "#lib/components/settings/SwitchRow.svelte";
	import { adminSettings } from "#lib/settings/adminSettings.svelte.ts";

	const setting = adminSettings().ownModels;
</script>

<div id="own-models">
	<TopicBody {setting} testid="own-models">
		{#snippet children(data)}
			{#if data.applies}
				<SettingsCard title={m["admin.own_models.title"]()}>
					<SwitchRow
						name="own-models"
						label={m["admin.own_models.enabled"]()}
						description={m["admin.own_models.detail"]()}
						checked={data.enabled}
						testid="own-models-enabled"
						onchange={(enabled) => void setting.save({ enabled }, { shown: { enabled } })}
					/>
				</SettingsCard>
			{/if}
		{/snippet}
	</TopicBody>
</div>
