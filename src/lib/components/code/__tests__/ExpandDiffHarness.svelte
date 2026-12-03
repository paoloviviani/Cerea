<!-- Test harness: the review pane's frame and body, as AgentView mounts them. -->
<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import SidePane from "$lib/components/chat/SidePane.svelte";
	import AgentDiff from "../AgentDiff.svelte";
</script>

<SidePane label={m["code.view.changes_label"]()} title={m["code.view.changes"]()} expandable>
	<AgentDiff deviceId="d" agentId="a" workspaceId={null} />
</SidePane>
