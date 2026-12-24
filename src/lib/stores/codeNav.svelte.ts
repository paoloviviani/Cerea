import { onCodeReauth } from "#lib/stores/codeReauth.svelte.ts";

/**
 * The open agent's title rides along because the mobile top bar names the screen it is on, and
 * the layout knows the route but not the agent. A module, not a component: the bar and the
 * screen never render each other.
 */
export const codeNav = $state({ agentTitle: "" });

// The open agent's title is machine-derived: a stale sign-in forgets it.
onCodeReauth(() => {
	codeNav.agentTitle = "";
});
