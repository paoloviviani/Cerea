/**
 * The chat drives coding-agent sessions (ADR 0106): the shared shape of the
 * session card a conversation keeps. Server (the `agent_*` builtins) and client
 * (the card) both build on it.
 */
/** Names shown with no live machine ("machine › workspace"). */
export interface AgentSessionLabels {
	device: string;
	workspace: string;
}

/**
 * Emitted by `agent_start` ("started") and `agent_send` ("prompted"), stored
 * with the message so the card survives a reload. Ids are the caller's own
 * device and session; the card reads the live state from the /code data.
 */
export interface AgentSessionCard {
	/**
	 * `ended`: a session this chat started has ended and the chat was not picked up (see `wake`).
	 * `deleted`: `agent_delete` removed it; the chat's earlier cards read it as deleted.
	 */
	action: "started" | "prompted" | "ended" | "deleted";
	deviceId: string;
	workspaceId: string;
	sessionId: string;
	title: string;
	labels: AgentSessionLabels;
	/**
	 * A one-line note under the card about the chat picking itself up when the session ends (ADR 0106
	 * amendment). `needs-access`: it cannot without the user's background sign-in, shown once on the
	 * first start from a chat and again when a session ends with no access. `paused`: this chat has
	 * been picked up `WAKE_MAX_PER_HOUR` times in the last hour, so this end only notified.
	 */
	wake?: "needs-access" | "paused";
}
