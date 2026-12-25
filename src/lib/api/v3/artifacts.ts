/** Artifacts of chats and agents, and apps shown in a chat. No server imports. */
import { z } from "zod";
import { DIAG_KINDS } from "../../utils/mcpApp.ts";
import { codeId, computerId, COMPUTER_CALL_ERRORS, COMPUTER_ERRORS } from "./agentCommon.ts";
import { defineEndpoint, type Endpoint } from "./define.ts";
import { pageOf, pageQuery } from "./pagination.ts";
import { webOnly } from "./replyEvents.ts";
import { openEnum } from "./schema.ts";

const artifact = z
	.object({
		kind: openEnum(
			["file", "artifact", "agent"],
			"A file the model made, a document inside a message, or a file an agent showed."
		),
		name: z.string(),
		identifier: z
			.string()
			.describe("The file's name, the artifact's identifier, or the agent's path."),
		type: z.string().describe("A media type; for `artifact`, `html`, `markdown` and so on."),
		version: z.number().int().describe("The latest version's number."),
		versionCount: z.number().int(),
		updatedAt: z.string().describe("ISO 8601."),
		conversationId: z
			.string()
			.optional()
			.describe("The chat. Absent for an agent's file with no chat."),
		conversationTitle: z.string().optional(),
		size: z.number().int().optional().describe("Bytes, for `file` and `agent`."),
		fileId: z
			.string()
			.optional()
			.describe("`file`: the chat's file, as `/conversations/{id}/files/{fileId}` names it."),
		versionId: z
			.string()
			.optional()
			.describe(
				"The latest version: of the chat's file (`file`), or of the agent's copy (`agent`)."
			),
		withheld: z
			.object({ rule: z.string(), pipeline: z.string().optional() })
			.optional()
			.describe("`file`: a privacy rule withheld this version, so its content is not given out."),
		agent: z
			.object({
				artifactId: z.string().describe("As `/agents/artifacts/{id}` names it."),
				computerId: z.string(),
				workspaceId: z.string(),
				sessionId: z.string(),
				computerName: z.string(),
				sessionTitle: z.string(),
			})
			.optional(),
		web: webOnly,
	})
	.meta({ id: "Artifact" });

export const listArtifactsEndpoint = defineEndpoint({
	name: "listArtifacts",
	method: "GET",
	path: "/api/v3/artifacts",
	area: "files",
	access: "user",
	recentSignIn: false,
	summary:
		"What the model made in your own chats, one item per artifact, newest first: of one project, or of the chats in no project.",
	query: z.object({
		projectId: z.string().min(1).max(64).describe("A project's id, or `none`."),
		q: z.string().max(200).optional().describe("Part of the name, ignoring case and accents."),
		...pageQuery(),
	}),
	response: pageOf(artifact),
	errors: ["not_found", "invalid_cursor"],
});

const identifier = z.string().min(1);

export const getTextArtifactContentEndpoint = defineEndpoint({
	name: "getTextArtifactContent",
	method: "GET",
	path: "/api/v3/conversations/{id}/artifacts/content",
	area: "files",
	access: "user",
	recentSignIn: false,
	summary:
		"The latest version of a document that lives inside the messages (`kind` `artifact`), as a file.",
	params: z.object({ id: z.string() }),
	query: z.object({ identifier: identifier.max(2000) }),
	response: z.undefined(),
	raw: {
		description: "Plain UTF-8 text, served as an attachment.",
		responseType: "text/plain",
		responseHeaders: { "Content-Disposition": "`attachment`, with a file name." },
	},
	errors: ["not_found"],
});

export const deleteOlderArtifactVersionsEndpoint = defineEndpoint({
	name: "deleteOlderArtifactVersions",
	method: "DELETE",
	path: "/api/v3/conversations/{id}/artifacts/older-versions",
	area: "files",
	access: "user",
	recentSignIn: false,
	summary:
		"Keep an artifact's or produced file's current version and delete the older ones. A version with an active share link stays.",
	params: z.object({ id: z.string() }),
	query: z.object({
		identifier: identifier.max(500).describe("The artifact's identifier, or the file's name."),
		leafId: z
			.string()
			.min(1)
			.max(200)
			.optional()
			.describe(
				"The newest version's `branchId`, else the message that made it: only its branches are pruned."
			),
	}),
	response: z.object({
		deleted: z.number().int(),
		keptShared: z.number().int().describe("Older versions kept because a share link shows them."),
		freedFiles: z.number().int(),
		web: webOnly,
	}),
	errors: ["not_found"],
});

const agentVersion = z
	.object({
		id: z
			.string()
			.describe(
				"Names this version. Not a checksum of its file: versions that differ only in the files kept beside it, or that bring earlier content back, have different ids."
			),
		size: z.number().int(),
		type: z.string().describe("The media type."),
		author: openEnum(["agent", "user"], "`user`: an edit of yours, written to the computer."),
		turn: z.string().optional(),
		createdAt: z.string().describe("ISO 8601."),
		revision: z.string().optional().describe("The computer's revision that was read."),
		shownRevision: z.string().optional().describe("The revision the agent showed."),
		callId: z.string().optional().describe("The `show_user` call."),
		callIds: z.array(z.string()).describe("Every show this copy stands for."),
		changedSinceShown: z.boolean(),
		files: z
			.array(z.object({ path: z.string(), size: z.number().int() }))
			.describe("The files kept with a page, beside the main one."),
		web: webOnly,
	})
	.meta({ id: "AgentArtifactVersion" });

const agentArtifact = z
	.object({
		id: z.string(),
		path: z.string().describe("Relative to the workspace."),
		versions: z.array(agentVersion).describe("Oldest first."),
	})
	.meta({ id: "AgentArtifact" });

export const listAgentArtifactsEndpoint = defineEndpoint({
	name: "listAgentArtifacts",
	method: "GET",
	path: "/api/v3/agents/artifacts",
	area: "agents",
	access: "user",
	recentSignIn: true,
	summary:
		"The copies kept of the files a session showed, one per path. Works with the computer offline.",
	query: z.object({ computerId, sessionId: codeId, ...pageQuery(50) }),
	response: pageOf(agentArtifact).extend({ computerName: z.string() }),
	errors: ["not_found", "invalid_cursor"],
});

export const copyAgentArtifactEndpoint = defineEndpoint({
	name: "copyAgentArtifact",
	method: "POST",
	path: "/api/v3/agents/artifacts",
	area: "agents",
	access: "user",
	recentSignIn: true,
	summary:
		"Keep a copy of a file the agent showed: call it when the user first opens the file. The computer's own record of the call is checked.",
	body: z.object({
		computerId,
		workspaceId: codeId,
		sessionId: codeId,
		path: z.string().min(1).max(1024),
		callId: z.string().min(1).max(200),
		sources: z
			.array(z.string().max(1024))
			.max(200)
			.optional()
			.describe("The files a page loaded, to keep with it."),
	}),
	response: z.object({
		copied: z.boolean(),
		reason: openEnum(
			["unsupported", "too_large", "cap", "unavailable"],
			"Why the file stays only on the computer. `unavailable` may pass."
		).optional(),
		artifact: agentArtifact.optional(),
	}),
	errors: COMPUTER_ERRORS,
});

export const getAgentArtifactContentEndpoint = defineEndpoint({
	name: "getAgentArtifactContent",
	method: "GET",
	path: "/api/v3/agents/artifacts/{id}/versions/{versionId}/content",
	area: "agents",
	access: "user",
	recentSignIn: true,
	summary: "The bytes of one version of a copy. Works with the computer offline.",
	params: z.object({ id: z.string(), versionId: z.string() }),
	query: z.object({
		file: z.string().min(1).max(1024).optional().describe("A file kept with a page, by its path."),
	}),
	response: z.undefined(),
	raw: {
		description: "Served as an attachment.",
		responseType: "application/octet-stream",
		responseHeaders: {
			ETag: "Names the content.",
			"Content-Disposition": "`attachment`, with the file's name.",
		},
	},
	errors: ["not_found"],
});

export const createAgentArtifactVersionEndpoint = defineEndpoint({
	name: "createAgentArtifactVersion",
	method: "POST",
	path: "/api/v3/agents/artifacts/{id}/versions",
	area: "agents",
	access: "user",
	recentSignIn: true,
	summary:
		"Write your edit of a text file back to the computer. Refused with `file_changed` when the file moved on: nothing is overwritten.",
	description:
		"A `not_found` with `details.reason` `saving_off` means this instance does not save files.",
	params: z.object({ id: z.string() }),
	body: z.object({
		baseVersionId: z
			.string()
			.regex(/^[0-9a-f]{64}$/)
			.describe("The version the edit started from, which must still be the newest."),
		content: z.string().describe("The whole file."),
		editSession: z
			.string()
			.min(1)
			.max(64)
			.describe("The same for the saves of one editing session: they make one version."),
	}),
	// JSON escaping can grow the text a few times over.
	maxBodyBytes: 8 * 1024 * 1024,
	response: z.object({
		saved: z.boolean().describe("False: nothing differed."),
		artifact: agentArtifact.optional(),
		revision: z
			.string()
			.optional()
			.describe(
				"Saved without `artifact`: the computer has the edit and it could not be recorded here. This is its revision there."
			),
	}),
	errors: [
		...COMPUTER_CALL_ERRORS,
		"file_changed",
		"unsupported_file_type",
		"limit_reached",
		"forbidden",
	],
});

export const deleteOlderAgentArtifactVersionsEndpoint = defineEndpoint({
	name: "deleteOlderAgentArtifactVersions",
	method: "DELETE",
	path: "/api/v3/agents/artifacts/{id}/older-versions",
	area: "agents",
	access: "user",
	recentSignIn: true,
	summary: "Keep a copy's latest version and delete the rest, except those with a share link.",
	params: z.object({ id: z.string() }),
	response: z.object({
		deleted: z.number().int(),
		keptShared: z.number().int(),
		keptVersionIds: z.array(z.string()),
	}),
	errors: ["not_found"],
});

const appId = z.string().describe("The `app.id` of a tool's result.");

export const getMcpAppContentEndpoint = defineEndpoint({
	name: "getMcpAppContent",
	method: "GET",
	path: "/api/v3/conversations/{id}/mcp-apps/{appId}/content",
	area: "conversations",
	access: "user",
	recentSignIn: false,
	summary:
		"The HTML of an app's page, to show only in an isolated web view under the result's `app` rules.",
	description: [
		"UTF-8 HTML sent as plain text and as an attachment. The page is untrusted. The client that shows it must:",
		"- use a web view with an opaque origin, scripts only: no cookies, storage or token of the app's, no popups, downloads, modals, forms or top navigation, no native bridge but the MCP Apps one, and no referrer;",
		"- put `app.contentSecurityPolicy` before any of the page's markup, allow no network beyond `app.network` and never Cerea's own origin, and grant no device permission that `app.permissions` does not list;",
		"- show the user the origins the page may reach (`app.network.connect`, `resources` and `frames`);",
		"- cancel every navigation of the view before it loads, after the page's own document, and close the view if a second document loads or the page initialises a second time;",
		"- refuse every bridge request except `ui/initialize`, `ping`, `tools/call`, `ui/message`, `ui/open-link`, `ui/request-display-mode` and the size and log notifications;",
		"- for `ui/message`, accept role `user` with text blocks only, keep at most 4,000 characters, and only offer the text to the user to send, at most once in 10 seconds;",
		"- for `ui/open-link`, take only `http` and `https` addresses without a user name or password, and ask the user before opening one;",
		"- give full screen only just after the user acted on the view (the web interface: within 3 seconds), refuse it to the page for 10 seconds after the user left it, and let the user leave it at any time.",
	].join("\n"),
	params: z.object({ id: z.string(), appId }),
	response: z.undefined(),
	raw: {
		responseType: "text/plain",
		responseHeaders: { "Content-Disposition": "`attachment`." },
	},
	errors: ["not_found", "forbidden"],
});

export const callMcpAppToolEndpoint = defineEndpoint({
	name: "callMcpAppTool",
	method: "POST",
	path: "/api/v3/conversations/{id}/mcp-apps/calls",
	area: "connectors",
	access: "user",
	recentSignIn: false,
	summary:
		"Run a tool an app's page asked for, on the page's own connector. When it answers `approval_required`, ask the user outside the page and send the same call with `approval`.",
	description: [
		"- Ask outside the page, showing the tool and its arguments, with buttons that cannot be pressed the moment they appear.",
		"- Send the answer with exactly the same `tool` and `arguments`: the approval is for that call alone and works once.",
		"- Send `deny` when the user says no, and when they close the view with the question open. Otherwise the chat's one waiting place is held for 2 minutes and other calls answer `limit_reached`.",
		"- Keep a page from looping: the web interface sends at most 20 of a page's calls in 10 seconds and holds at most 3 questions.",
		"- On `rate_limited`, wait as long as `Retry-After` says.",
	].join("\n"),
	params: z.object({ id: z.string() }),
	body: z.object({
		connector: z.string().min(1).max(200).describe("The `app.connector` of the page."),
		tool: z.string().min(1).max(200),
		arguments: z.record(z.string(), z.unknown()).default({}),
		approval: z
			.object({
				id: z.string().uuid().describe("From `approval.id`."),
				choice: z.enum(["once", "conversation", "deny"]),
			})
			.optional()
			.describe("Only the user's own choice, never the page's."),
	}),
	maxBodyBytes: 1024 * 1024,
	response: z.object({
		status: openEnum(["done", "approval_required", "denied"]),
		result: z
			.object({
				content: z.array(z.unknown()),
				structuredContent: z.record(z.string(), z.unknown()).optional(),
				isError: z.boolean().optional(),
			})
			.optional()
			.describe("For `done`: an MCP `CallToolResult`, for the page."),
		approval: z
			.object({ id: z.string(), tool: z.string(), server: z.string(), toolName: z.string() })
			.optional()
			.describe("For `approval_required`: what to ask about, with the arguments sent."),
	}),
	errors: [
		"not_found",
		"forbidden",
		"no_longer_waiting",
		"limit_reached",
		"rate_limited",
		"upstream_error",
	],
});

export const reportMcpAppErrorsEndpoint = defineEndpoint({
	name: "reportMcpAppErrors",
	method: "POST",
	path: "/api/v3/conversations/{id}/mcp-apps/reports",
	area: "conversations",
	access: "user",
	recentSignIn: false,
	summary:
		"Say once that an app's page failed, for the server's log: kinds and addresses only, never messages or content.",
	params: z.object({ id: z.string() }),
	body: z.object({
		connector: z.string().min(1).max(200),
		uri: z.string().max(300).startsWith("ui://"),
		errors: z
			.array(
				z.object({
					kind: z.enum(DIAG_KINDS),
					source: z.string().max(300).optional(),
				})
			)
			.min(1)
			.max(5),
	}),
	status: 204,
	response: z.undefined(),
	errors: ["not_found", "forbidden"],
});

export const getTrackioStatusEndpoint = defineEndpoint({
	name: "getTrackioStatus",
	method: "GET",
	path: "/api/v3/trackio",
	area: "conversations",
	access: "user",
	recentSignIn: false,
	summary: "Whether an experiment dashboard (a Trackio Space) is up.",
	query: z.object({
		space: z
			.string()
			.max(200)
			.regex(/^[A-Za-z0-9][\w.-]*\/[\w.-]+$/)
			.describe("`owner/name`."),
	}),
	response: z.object({ status: openEnum(["missing", "building", "live", "failed"]) }),
	errors: [],
});

export const artifactEndpoints: readonly Endpoint[] = [
	listArtifactsEndpoint,
	getTextArtifactContentEndpoint,
	deleteOlderArtifactVersionsEndpoint,
	listAgentArtifactsEndpoint,
	copyAgentArtifactEndpoint,
	getAgentArtifactContentEndpoint,
	createAgentArtifactVersionEndpoint,
	deleteOlderAgentArtifactVersionsEndpoint,
	getMcpAppContentEndpoint,
	callMcpAppToolEndpoint,
	reportMcpAppErrorsEndpoint,
	getTrackioStatusEndpoint,
];
