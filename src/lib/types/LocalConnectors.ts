import type { McpLocalView } from "./McpConnector";

/** One server of a machine, as the Local connectors tab shows it. */
export interface LocalServerView {
	/** `local:<deviceId>:<server>`: what the chat's selection and the MCP panel call it. */
	id: string;
	name: string;
	transport: McpLocalView["transport"];
	description?: string;
	/** `offline` whatever the server's last known state, while its machine is not connected. */
	state: McpLocalView["state"];
	detail?: string;
	allowedTools?: string[];
}

/** One of the person's machines that serves local connectors (ADR 0102). */
export interface LocalMachineView {
	id: string;
	name: string;
	/** `pending` waits for the person's approval; nothing is offered to the chat before it. */
	status: "pending" | "paired";
	/** `agent` is a coding-agent machine that also has an `mcp.json`: paired in the Agents panel,
	 * listed here for its servers, and removable from either place. */
	mode: "connectors" | "agent";
	/** The user switched coding agents off for this computer and may switch them on again. Only sent
	 * to a user who may use coding agents. */
	canUseForAgents?: true;
	/** A cloud environment's computer: deleted from the sidebar (Computers), not from here. */
	cloud?: true;
	online: boolean;
	/** The user's own browser, connected by the Cerea extension (ADR 0149); nothing else runs there. */
	extension?: true;
	createdAt: string;
	lastSeenAt?: string;
	pairedAt?: string;
	/** When the servers below were last read from the machine. */
	serversAt?: string;
	servers: LocalServerView[];
	/**
	 * The machine's browser (ADR 0116, 0144), when it has registered one; absent otherwise. `busy` is a
	 * ready browser a task holds right now (one task per computer).
	 */
	browser?: "ready" | "busy" | "offline" | "problem";
	/** The computer's galopin still has the retired browser (`cerea-browser`): it is replaced at its next `galopin browser setup`. */
	browserRetired?: true;
	/** This computer is the user's default for Open browser. */
	browserDefault?: boolean;
	/** The browser runs without a window (`galopin browser enable --headless`): Open browser says so. */
	browserHeadless?: boolean;
}

/** `GET /api/v2/local-connectors/tools`: one local server's tool names, or why they could not be listed. */
export type LocalToolsAnswer =
	| { tools: { name: string; description?: string }[]; error?: undefined }
	| { error: string; tools?: undefined };
