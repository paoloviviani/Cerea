<!--
	Agents: what the deployment decides about coding agents. Auto-approval (ADR 0109): whether Auto
	may use a reviewer here; each user sets their own reviewer in Resources. And whether computers
	may use models outside Pystino (ADR 0180).
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import AgentReviewSection from "#lib/components/admin/AgentReviewSection.svelte";
	import OwnModelsSection from "#lib/components/admin/OwnModelsSection.svelte";
</script>

<svelte:head><title>{m["admin.auto.page_title"]()}</title></svelte:head>

<AgentReviewSection />
<OwnModelsSection />
