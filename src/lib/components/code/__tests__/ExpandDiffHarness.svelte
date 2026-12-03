<!-- Test harness: the review pane's frame and body, as AgentView mounts them. -->
<script lang="ts">
	import SidePane from "$lib/components/chat/SidePane.svelte";
	import AgentDiff from "../AgentDiff.svelte";
</script>

<SidePane label="Changes" title="Changes" expandable>
	<AgentDiff deviceId="d" agentId="a" />
</SidePane>
