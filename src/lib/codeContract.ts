/**
 * The code panel's HTTP contract (ADR 0165), client-safe: one entry per endpoint of
 * `/api/v2/code/v1/...`, shared by the routes that serve it and the client that calls it.
 *
 * An entry holds the method, the path (a builder), and zod schemas for the path parameters, the
 * query, the body and the response. The routes parse their input with it (`codeRoute`,
 * `#lib/server/code/panel/route.ts`) and the client's `call(entry, input)` (`code/client.ts`) takes its
 * types from it, so a path or body that changes fails type checking on both sides.
 *
 * Nothing here is new on the wire: the paths, methods, bodies, status codes and error messages are
 * the ones the forwarder always had. The messages in the schemas (`{ error: "..." }`) are the 400s
 * the routes answer, word for word; a route reads the first issue's message.
 *
 * The query schemas take the raw strings of the query (that is what a URL carries) and answer the
 * values the route uses, so a flag such as `?staged=true` is a string going in and a boolean coming
 * out. A route parses the query at the point its checks used to run (`ctx.query(keys?)`), because
 * the order of its gates and its 400s is part of the behaviour.
 *
 * Response schemas are checked in tests and development builds, never on a production response.
 * Where a result is the machine's own shape (a file list, a git status) the schema only says
 * "an object" and the type comes from `machineProtocol.ts`; those get real schemas with the
 * protocol's own (ADR 0165, Decision 4).
 */
import { z } from "zod";
import type {
	AutoClasses,
	DelegateProfiles,
	FileEntry,
	FilesFindResult,
	FilesGrepResult,
	FilesListResult,
	FilesReadResult,
	FilesStatusResult,
	GitBranchResult,
	GitCommitResult,
	GitDiffResult,
	GitStatusResult,
	PendingPermission,
	PendingQuestion,
	PermissionRulesResult,
	Terminal,
} from "#lib/types/machineProtocol.ts";
import {
	MAX_DELEGATE_PROFILES,
	MAX_PLUGIN_NAME_LEN,
	MAX_SESSION_PLUGINS,
	isValidPluginSpec,
} from "#lib/types/machineProtocol.ts";
import type { AgentStreamUpdate } from "#lib/types/CodeAgent.ts";

// -- shapes shared by the routes and the client -------------------------------------------------

/** The ids a workspace, session, terminal, request or approval may carry. */
export const CODE_ID = "[A-Za-z0-9_.:~-]+";
export const CODE_ID_RE = new RegExp(`^${CODE_ID}$`);
const SHA256_RE = /^[0-9a-f]{64}$/;

export const isCodeId = (value: string): boolean => CODE_ID_RE.test(value);
export const isSha256 = (value: string): boolean => SHA256_RE.test(value);

/** files.write's cap (§9.3), checked in the route too so an oversized save never crosses the link. */
export const MAX_FILE_WRITE_BYTES = 1024 * 1024;

/** How far back a turn may be named when asking what it used. */
export const MAX_USAGE_AGO_MS = 30 * 86_400_000;

/** Input limits of the files of a workspace, shared with `/api/v3`. */
export const MAX_FILE_PATH_CHARS = 4096;
export const MAX_FILE_REVISION_CHARS = 256;
export const MAX_FILE_QUERY_CHARS = 1000;
export const MAX_FILE_GLOB_CHARS = 256;
export const MAX_FILE_NAMES_FOUND = 200;
export const MAX_FILE_LINES_FOUND = 1000;
export const MAX_UPLOAD_ID_CHARS = 128;
export const MAX_FILE_WATCHED_PATHS = 64;

/** What the workspace and git routes accept, for the public API's own schemas too. */
export const WORKSPACE_LIMITS = {
	path: 1024,
	folderPrefix: 1024,
	title: 120,
	from: 120,
	branch: 200,
} as const;
export const GIT_LIMITS = { path: 4096, paths: 2000, message: 16384, name: 255 } as const;

export const isAbsoluteMachinePath = (path: string): boolean =>
	path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);

const message = (text: string) => ({ error: text });

/** What the machine answered, passed through as it sent it: typed from the protocol, checked only
 * for being an object until the protocol has schemas of its own. */
const machine = <T>() =>
	z.custom<T>((value) => typeof value === "object" && value !== null, "Expected an object.");

const ok = z.object({ ok: z.boolean() });

export const codeWorkspaceSchema = z.object({
	id: z.string(),
	name: z.string(),
	path: z.string(),
	isGitRepo: z.boolean(),
	worktreeOf: z.string().optional(),
	branch: z.string().optional(),
});

export const codeDirectorySchema = z.object({
	path: z.string(),
	name: z.string(),
	isGitRepo: z.boolean(),
	leadsToRoot: z.boolean().optional(),
});

export const codeAgentSessionSchema = z.object({
	id: z.string(),
	workspaceId: z.string(),
	title: z.string(),
	provider: z.string(),
	state: z.enum(["idle", "running", "waiting-permission", "done", "error"]),
	updatedAt: z.string(),
	modeId: z.string().nullable(),
	modelId: z.string().nullable(),
	effort: z.string().nullable().optional(),
	permissionMode: z.enum(["deny", "ask", "allow"]).optional(),
	autoClasses: machine<AutoClasses>().optional(),
	staleDeny: z.boolean().optional(),
	stalePolicy: z.boolean().optional(),
	cancelled: z.boolean().optional(),
	parentId: z.string().nullable().optional(),
	rootId: z.string().optional(),
	childSummary: z
		.object({ children: z.number(), running: z.number(), waiting: z.number() })
		.optional(),
	background: z.object({ running: z.number(), persistent: z.number() }).optional(),
	spawnedBy: z.object({ sessionId: z.string(), title: z.string() }).optional(),
});

export const codeSubagentSchema = z.object({
	id: z.string(),
	parentAgentId: z.string(),
	parentSubagentId: z.string().nullable().optional(),
	provider: z.string(),
	title: z.string().nullable(),
	description: z.string().nullable(),
	status: z.enum(["running", "completed", "failed", "canceled"]),
	createdAt: z.string(),
	updatedAt: z.string(),
	toolCallId: z.string().nullable(),
	cwd: z.string().nullable().optional(),
	subtitle: z.string().nullable().optional(),
});

export const codeCommandSchema = z.object({
	name: z.string(),
	description: z.string().optional(),
	source: z.enum(["command", "mcp", "skill"]),
	origin: z.enum(["builtin", "machine", "project"]).optional(),
	hints: z.array(z.string()),
	agent: z.string().optional(),
	model: z.string().optional(),
	subtask: z.boolean().optional(),
	shell: z.boolean().optional(),
	shellSnippets: z.array(z.string()).optional(),
	fileRefs: z.array(z.string()).optional(),
	templateHash: z.string().optional(),
});

export const codeProviderModeSchema = z.object({
	id: z.string(),
	label: z.string(),
	description: z.string().optional(),
});

export const codeProviderModelSchema = z.object({
	id: z.string(),
	label: z.string(),
	description: z.string().optional(),
	isDefault: z.boolean().optional(),
	images: z.boolean().optional(),
	efforts: z.array(z.string()).optional(),
});

export const codeFileChangeSchema = z.object({
	path: z.string(),
	oldText: z.string(),
	newText: z.string(),
	status: z.enum(["added", "modified", "deleted"]).optional(),
	binary: z.boolean().optional(),
	large: z.boolean().optional(),
	redacted: z.boolean().optional(),
});

export const codeChangesSchema = z.object({
	source: z.enum(["git", "events", "uncommitted"]),
	scope: z.enum(["turn", "session", "workspace"]),
	running: z.boolean(),
	legacy: z.boolean().optional(),
	since: z.number().optional(),
	truncated: z.boolean().optional(),
	files: z.array(codeFileChangeSchema),
});

/** Keep and Revert marks of one file, as the change review stores them per user. */
export const reviewMarkSchema = z.object({
	turn: z.string().trim().min(1).max(256),
	path: z.string().min(1).max(4096),
	pair: z.string().max(64),
	kept: z.boolean(),
	deleted: z.boolean().default(false),
	keptHunks: z.array(z.string().max(64)).max(500),
	reverted: z.array(z.string().max(64)).max(500),
});

const codeReviewMarkSchema = z.object({
	pair: z.string(),
	kept: z.boolean(),
	deleted: z.boolean(),
	keptHunks: z.array(z.string()),
	reverted: z.array(z.string()),
});

// -- the endpoint entry -------------------------------------------------------------------------

export type CodeMethod = "GET" | "POST" | "DELETE";

type Shape = z.ZodObject<z.ZodRawShape>;

export interface CodeEndpoint<
	P extends Shape = Shape,
	Q extends z.ZodType = z.ZodType,
	B extends z.ZodType | undefined = z.ZodType | undefined,
	R extends z.ZodType = z.ZodType,
> {
	/** A stable name, `resource.action`, for logs and the registry test. */
	readonly name: string;
	readonly method: CodeMethod;
	/** The path under `/api/v2/code/`, with `:param` for a segment and `*param` for a rest parameter. */
	readonly template: string;
	/** The route file's directory under `src/routes/api/v2/code/`, with SvelteKit's parameter names. */
	readonly routeDir: string;
	readonly params: P;
	readonly query: Q;
	/** `undefined`: no body. */
	readonly body: B;
	/** The 400 a body that fails the schema answers. */
	readonly bodyError: string;
	/** A body that may be empty: parsed as this instead. */
	readonly bodyDefault?: unknown;
	/** The request body is raw bytes, not JSON (the upload chunk). */
	readonly raw: boolean;
	/** The answer is bytes, not superjson (a download, an image): the client builds a URL for it. */
	readonly bytes: boolean;
	readonly response: R;
	/** The path under `/api/v2/code/` for these params, each segment encoded. */
	path(params: z.input<P>): string;
}

interface Definition<
	P extends Shape,
	Q extends z.ZodType,
	B extends z.ZodType | undefined,
	R extends z.ZodType,
> {
	name: string;
	method: CodeMethod;
	template: string;
	/** The route directory's name for a parameter, when it differs from the entry's (`id` → `[id=codeId]`). */
	params?: P;
	query?: Q;
	body?: B;
	bodyError?: string;
	bodyDefault?: unknown;
	raw?: boolean;
	bytes?: boolean;
	response: R;
}

const deviceOnly = z.object({ device: z.string() });
const noParams = z.object({});

/** The route directory for a template: `:id` is `[id=codeId]`, `:sha` `[sha=sha256]`, `*provider`
 * `[...provider]`, the rest as they are. */
function routeDirOf(template: string): string {
	return `v1/${template
		.replace(/^v1\//, "")
		.split("/")
		.map((segment) => {
			if (segment.startsWith("*")) return `[...${segment.slice(1)}]`;
			if (!segment.startsWith(":")) return segment;
			const name = segment.slice(1);
			return name === "sha" ? "[sha=sha256]" : `[${name}=codeId]`;
		})
		.join("/")}`;
}

function endpoint<
	P extends Shape = typeof noParams,
	Q extends z.ZodType = typeof deviceOnly,
	B extends z.ZodType | undefined = undefined,
	R extends z.ZodType = z.ZodType,
>(def: Definition<P, Q, B, R>): CodeEndpoint<P, Q, B, R> {
	const template = def.template;
	return {
		name: def.name,
		method: def.method,
		template,
		routeDir: routeDirOf(template),
		params: (def.params ?? noParams) as P,
		query: (def.query ?? deviceOnly) as Q,
		body: def.body as B,
		bodyError: def.bodyError ?? "",
		bodyDefault: def.bodyDefault,
		raw: def.raw ?? false,
		bytes: def.bytes ?? false,
		response: def.response,
		path(params) {
			const values = params as Record<string, string>;
			return template
				.split("/")
				.map((segment) => {
					if (segment.startsWith(":")) return encodeURIComponent(values[segment.slice(1)]);
					// A provider id holds "/" and "@": it is one encoded segment, as the client always sent it.
					if (segment.startsWith("*")) return encodeURIComponent(values[segment.slice(1)]);
					return segment;
				})
				.join("/");
		},
	};
}

// -- parameters, queries and bodies -------------------------------------------------------------

const codeId = (name: string) => z.string(message(`Expected a ${name} id.`)).regex(CODE_ID_RE);
const idParams = z.object({ id: codeId("valid") });
const agentParams = idParams;

/** A query value that is a flag only when it is exactly "true". */
const flag = z
	.string()
	.optional()
	.transform((value) => value === "true");

/** `searchLimit`: a whole number above zero, at most `max`; anything else is the fallback. */
const limitOf = (fallback: number, max: number) =>
	z
		.string()
		.optional()
		.transform((value) => {
			const n = Number(value ?? fallback);
			return Number.isInteger(n) && n > 0 ? Math.min(n, max) : fallback;
		});

/** A whole number, zero or more, with the message the route answers otherwise. */
const wholeNumber = (fallback: number, text: string) =>
	z
		.string()
		.optional()
		.transform((value, ctx) => {
			const n = Number(value ?? fallback);
			if (!Number.isInteger(n) || n < 0) {
				ctx.addIssue({ code: "custom", message: text });
				return z.NEVER;
			}
			return n;
		});

const filesPath = z
	.string()
	.max(MAX_FILE_PATH_CHARS, message("That path is too long."))
	.optional()
	.transform((value) => value ?? ".");

const filesBase = { device: z.string(), path: filesPath };

const FILES_QUERY_TEXT = "Expected ?q= with 1 to 1000 characters.";

/** The workspace an engine's lists are asked for: empty is none. */
const providerWorkspace = z
	.string()
	.optional()
	.transform((value) => (value === "" ? undefined : value))
	.pipe(
		z
			.string()
			.max(200, message("Expected ?workspace= with a workspace id."))
			.regex(CODE_ID_RE, message("Expected ?workspace= with a workspace id."))
			.optional()
	);

const workspaceBody = z.union([
	z.object({
		path: z
			.string()
			.trim()
			.min(1)
			.max(WORKSPACE_LIMITS.path)
			.refine(isAbsoluteMachinePath, "Expected an absolute path on the machine."),
		title: z.string().trim().max(WORKSPACE_LIMITS.title).optional(),
	}),
	z.object({
		worktree: z.object({
			from: z.string().trim().min(1).max(WORKSPACE_LIMITS.from),
			branch: z.string().trim().min(1).max(WORKSPACE_LIMITS.branch),
			base: z.string().trim().min(1).max(WORKSPACE_LIMITS.branch).optional(),
		}),
		title: z.string().trim().max(WORKSPACE_LIMITS.title).optional(),
	}),
]);

const gitPathsBody = z.object({
	paths: z.array(z.string().min(1).max(GIT_LIMITS.path)).min(1).max(GIT_LIMITS.paths),
});

const messageId = z.string().trim().min(1).max(128).optional();
/** Whether the composer saw pasted or quoted text (ADR 0156); absent from clients that do not track it. */
const pasted = z.boolean().optional();

const entry = machine<FileEntry>();
const noStoreResult = machine<Record<string, never>>();

// -- the endpoints ------------------------------------------------------------------------------

const W = "v1/workspaces/:id";
const A = "v1/agents/:id";

export const workspacesList = endpoint({
	name: "workspaces.list",
	method: "GET",
	template: "v1/workspaces",
	response: z.object({ workspaces: z.array(codeWorkspaceSchema) }),
});
export const workspacesCreate = endpoint({
	name: "workspaces.create",
	method: "POST",
	template: "v1/workspaces",
	body: workspaceBody,
	bodyError:
		"Expected { path, title? } with an absolute path, or { worktree: { from, branch, base? }, title? }.",
	response: z.object({ workspace: codeWorkspaceSchema }),
});
export const workspacesSuggest = endpoint({
	name: "workspaces.suggest",
	method: "GET",
	template: "v1/workspaces/suggest",
	query: z.object({
		device: z.string(),
		prefix: z
			.string()
			.max(WORKSPACE_LIMITS.folderPrefix, message("Expected ?prefix= with a reasonable length."))
			.optional()
			.transform((value) => value ?? ""),
	}),
	response: z.object({ directories: z.array(codeDirectorySchema) }),
});
export const workspacesGet = endpoint({
	name: "workspaces.get",
	method: "GET",
	template: W,
	params: idParams,
	response: z.object({ workspace: codeWorkspaceSchema }),
});
export const workspacesTitle = endpoint({
	name: "workspaces.title",
	method: "POST",
	template: `${W}/title`,
	params: idParams,
	body: z.object({ title: z.string().trim().max(WORKSPACE_LIMITS.title).nullable() }),
	bodyError: "Expected { title: string | null }.",
	response: z.object({ title: z.string().nullable() }),
});
export const workspacesAgents = endpoint({
	name: "workspaces.agents",
	method: "GET",
	template: `${W}/agents`,
	params: idParams,
	response: z.object({ agents: z.array(codeAgentSessionSchema) }),
});
export const workspacesArchive = endpoint({
	name: "workspaces.archive",
	method: "POST",
	template: `${W}/archive`,
	params: idParams,
	body: z.object({ removeWorktree: z.boolean().optional(), force: z.boolean().optional() }),
	bodyError: "Expected { removeWorktree?, force? }.",
	bodyDefault: {},
	response: ok,
});

export const filesList = endpoint({
	name: "files.list",
	method: "GET",
	template: `${W}/files`,
	params: idParams,
	query: z.object({
		...filesBase,
		ignored: z
			.string()
			.optional()
			.transform((value) => value !== "false"),
	}),
	response: machine<FilesListResult>(),
});
export const filesStat = endpoint({
	name: "files.stat",
	method: "GET",
	template: `${W}/files/stat`,
	params: idParams,
	query: z.object(filesBase),
	response: z.object({ entry }),
});
export const filesContent = endpoint({
	name: "files.content",
	method: "GET",
	template: `${W}/files/content`,
	params: idParams,
	query: z.object({
		...filesBase,
		offset: wholeNumber(0, "offset and length must be whole numbers."),
		length: wholeNumber(0, "offset and length must be whole numbers."),
	}),
	response: machine<FilesReadResult>(),
});
export const filesRaw = endpoint({
	name: "files.raw",
	method: "GET",
	template: `${W}/files/raw`,
	params: idParams,
	query: z.object(filesBase),
	bytes: true,
	response: z.unknown(),
});
export const filesStatus = endpoint({
	name: "files.status",
	method: "GET",
	template: `${W}/files/status`,
	params: idParams,
	query: z.object(filesBase),
	response: machine<FilesStatusResult>(),
});
export const filesDownload = endpoint({
	name: "files.download",
	method: "GET",
	template: `${W}/files/download`,
	params: idParams,
	query: z.object(filesBase),
	bytes: true,
	response: z.unknown(),
});
export const filesZip = endpoint({
	name: "files.zip",
	method: "GET",
	template: `${W}/files/zip`,
	params: idParams,
	query: z.object(filesBase),
	bytes: true,
	response: z.unknown(),
});
export const filesFind = endpoint({
	name: "files.find",
	method: "GET",
	template: `${W}/files/find`,
	params: idParams,
	query: z.object({
		...filesBase,
		q: z
			.string()
			.optional()
			.transform((value) => (value ?? "").trim())
			.pipe(
				z
					.string()
					.min(1, message(FILES_QUERY_TEXT))
					.max(MAX_FILE_QUERY_CHARS, message(FILES_QUERY_TEXT))
			),
		limit: limitOf(50, MAX_FILE_NAMES_FOUND),
	}),
	response: machine<FilesFindResult>(),
});
export const filesGrep = endpoint({
	name: "files.grep",
	method: "GET",
	template: `${W}/files/grep`,
	params: idParams,
	query: z.object({
		...filesBase,
		q: z
			.string()
			.optional()
			.transform((value) => value ?? "")
			.pipe(
				z
					.string()
					.min(1, message(FILES_QUERY_TEXT))
					.max(MAX_FILE_QUERY_CHARS, message(FILES_QUERY_TEXT))
			),
		glob: z
			.string()
			.optional()
			.transform((value) => value ?? "")
			.pipe(z.string().max(MAX_FILE_GLOB_CHARS, message("That glob is too long."))),
		regex: flag,
		case: flag,
		limit: limitOf(200, MAX_FILE_LINES_FOUND),
	}),
	response: machine<FilesGrepResult>(),
});
export const filesWrite = endpoint({
	name: "files.write",
	method: "POST",
	template: `${W}/files/content`,
	params: idParams,
	body: z.object({
		path: z.string().min(1).max(MAX_FILE_PATH_CHARS),
		// Base64 of 1 MiB is 1.4 MB; anything longer cannot be within the cap.
		content: z.string().max(2 * MAX_FILE_WRITE_BYTES),
		encoding: z.enum(["utf-8", "base64"]).default("utf-8"),
		baseRevision: z.string().max(MAX_FILE_REVISION_CHARS).nullable(),
	}),
	bodyError: "Expected { path, content, encoding?, baseRevision }.",
	response: z.object({ entry }),
});
export const filesDelete = endpoint({
	name: "files.delete",
	method: "POST",
	template: `${W}/files/delete`,
	params: idParams,
	body: z.object({
		path: z.string().min(1).max(MAX_FILE_PATH_CHARS),
		baseRevision: z.string().min(1).max(MAX_FILE_REVISION_CHARS),
	}),
	bodyError: "Expected { path, baseRevision }.",
	response: z.object({}),
});
export const filesUploadBegin = endpoint({
	name: "files.upload.begin",
	method: "POST",
	template: `${W}/files/upload/begin`,
	params: idParams,
	body: z.object({
		dir: z.string().max(MAX_FILE_PATH_CHARS).default("."),
		path: z.string().min(1).max(MAX_FILE_PATH_CHARS),
		size: z.number().int().min(0),
		overwrite: z.boolean().default(false),
		mkdirs: z.boolean().default(false),
	}),
	bodyError: "Expected { dir?, path, size, overwrite?, mkdirs? }.",
	response: z.object({ uploadId: z.string() }),
});
export const filesUploadChunk = endpoint({
	name: "files.upload.chunk",
	method: "POST",
	template: `${W}/files/upload/chunk`,
	params: idParams,
	query: z
		.object({
			device: z.string(),
			uploadId: z.string().optional(),
			// A missing offset is zero (`Number(null)`), as it always was.
			offset: z
				.string()
				.optional()
				.transform((value) => Number(value === undefined ? null : value)),
		})
		.superRefine((query, ctx) => {
			if (!query.uploadId || !Number.isInteger(query.offset) || query.offset < 0) {
				ctx.addIssue({ code: "custom", message: "Expected uploadId and offset." });
			}
		}),
	raw: true,
	response: z.object({ received: z.number() }),
});
export const filesUploadCommit = endpoint({
	name: "files.upload.commit",
	method: "POST",
	template: `${W}/files/upload/commit`,
	params: idParams,
	// `path` only names the audit row: a value that is not a string is left out, not refused.
	body: z.object({
		uploadId: z.string().min(1).max(MAX_UPLOAD_ID_CHARS),
		path: z.unknown().optional(),
	}),
	bodyError: "Expected { uploadId }.",
	response: z.object({ entry }),
});
export const filesUploadAbort = endpoint({
	name: "files.upload.abort",
	method: "POST",
	template: `${W}/files/upload/abort`,
	params: idParams,
	body: z.object({ uploadId: z.string().min(1).max(MAX_UPLOAD_ID_CHARS) }),
	bodyError: "Expected { uploadId }.",
	response: z.object({}),
});

export const gitStatus = endpoint({
	name: "git.status",
	method: "GET",
	template: `${W}/git/status`,
	params: idParams,
	response: machine<GitStatusResult>(),
});
export const gitDiff = endpoint({
	name: "git.diff",
	method: "GET",
	template: `${W}/git/diff`,
	params: idParams,
	query: z.object({
		device: z.string(),
		path: z
			.string(message("Expected ?path=."))
			.min(1, message("Expected ?path=."))
			.max(GIT_LIMITS.path, message("Expected ?path=.")),
		staged: flag,
	}),
	response: machine<GitDiffResult>(),
});
export const gitBranches = endpoint({
	name: "git.branches",
	method: "GET",
	template: `${W}/git/branches`,
	params: idParams,
	response: machine<GitBranchResult>(),
});
export const gitStage = endpoint({
	name: "git.stage",
	method: "POST",
	template: `${W}/git/stage`,
	params: idParams,
	body: gitPathsBody,
	bodyError: "Expected { paths }.",
	response: noStoreResult,
});
export const gitUnstage = endpoint({
	name: "git.unstage",
	method: "POST",
	template: `${W}/git/unstage`,
	params: idParams,
	body: gitPathsBody,
	bodyError: "Expected { paths }.",
	response: noStoreResult,
});
export const gitCommit = endpoint({
	name: "git.commit",
	method: "POST",
	template: `${W}/git/commit`,
	params: idParams,
	body: z.object({ message: z.string().min(1).max(GIT_LIMITS.message) }),
	bodyError: "Expected { message }.",
	response: machine<GitCommitResult>(),
});
export const gitBranch = endpoint({
	name: "git.branch",
	method: "POST",
	template: `${W}/git/branch`,
	params: idParams,
	body: z.object({
		action: z.enum(["create", "switch"]),
		name: z.string().min(1).max(GIT_LIMITS.name),
	}),
	bodyError: "Expected { action: create|switch, name }.",
	response: machine<GitBranchResult>(),
});

export const terminalsList = endpoint({
	name: "terminals.list",
	method: "GET",
	template: `${W}/terminals`,
	params: idParams,
	response: z.object({ terminals: z.array(machine<Terminal>()) }),
});
export const terminalsOpen = endpoint({
	name: "terminals.open",
	method: "POST",
	template: `${W}/terminals`,
	params: idParams,
	body: z.object({
		cols: z.number().int().min(1).max(2000),
		rows: z.number().int().min(1).max(2000),
		cwd: z.string().trim().max(4096).optional(),
		title: z.string().trim().max(120).optional(),
	}),
	bodyError: "Expected { cols, rows, cwd?, title? }.",
	response: z.object({ terminal: machine<Terminal>() }),
});
export const terminalsRename = endpoint({
	name: "terminals.rename",
	method: "POST",
	template: "v1/terminals/:id/name",
	params: idParams,
	body: z.object({ title: z.string().trim().min(1).max(120) }),
	bodyError: "Expected { title }.",
	response: z.object({ terminal: machine<Terminal>() }),
});
export const terminalsTicket = endpoint({
	name: "terminals.ticket",
	method: "POST",
	template: "v1/terminals/:id/ticket",
	params: idParams,
	body: z.unknown(),
	response: z.object({ ticket: z.string() }),
});
export const terminalsClose = endpoint({
	name: "terminals.close",
	method: "DELETE",
	template: "v1/terminals/:id",
	params: idParams,
	query: z.object({ device: z.string(), force: flag }),
	response: z.object({ ok: z.literal(true) }),
});

export const agentsList = endpoint({
	name: "agents.list",
	method: "GET",
	template: "v1/agents",
	// `complete: false`: the computer could not list all of them.
	response: z.object({
		agents: z.array(codeAgentSessionSchema),
		complete: z.boolean().optional(),
	}),
});
const pluginSpecSchema = z
	.string()
	.trim()
	.min(1)
	.max(MAX_PLUGIN_NAME_LEN)
	.refine(isValidPluginSpec, "Plugin package names cannot start with '-' or contain spaces.");

export const agentsCreate = endpoint({
	name: "agents.create",
	method: "POST",
	template: "v1/agents",
	body: z.object({
		provider: z.string().trim().min(1).max(64).default("opencode"),
		posture: z.enum(["plan", "build"]).default("plan"),
		modeId: z.string().trim().min(1).max(120).optional(),
		modelId: z.string().trim().min(1).max(200).optional(),
		title: z.string().trim().max(120).optional(),
		workspaceId: z.string().trim().min(1).max(120),
		plugins: z.array(pluginSpecSchema).max(MAX_SESSION_PLUGINS).optional(),
	}),
	bodyError: "Expected { workspaceId, provider?, posture?, modeId?, modelId?, title?, plugins? }.",
	response: z.object({ agent: codeAgentSessionSchema }),
});
export const permissionsPending = endpoint({
	name: "permissions.pending",
	method: "GET",
	template: "v1/permissions/pending",
	response: z.object({
		permissions: z.array(machine<PendingPermission>()),
		questions: z.array(machine<PendingQuestion>()),
	}),
});
export const providersList = endpoint({
	name: "providers.list",
	method: "GET",
	template: "v1/providers",
	response: z.object({
		providers: z.array(
			z.object({ id: z.string(), available: z.boolean(), enrollmentExpired: z.boolean() })
		),
	}),
});
export const providersModes = endpoint({
	name: "providers.modes",
	method: "GET",
	template: "v1/providers/*provider/modes",
	params: z.object({ provider: z.string().min(1) }),
	query: z.object({ device: z.string(), workspace: providerWorkspace }),
	response: z.object({ modes: z.array(codeProviderModeSchema) }),
});
export const providersModels = endpoint({
	name: "providers.models",
	method: "GET",
	template: "v1/providers/*provider/models",
	params: z.object({ provider: z.string().min(1) }),
	query: z.object({ device: z.string(), workspace: providerWorkspace }),
	response: z.object({ models: z.array(codeProviderModelSchema), hidden: z.number().optional() }),
});
export const profilesGet = endpoint({
	name: "profiles.get",
	method: "GET",
	template: "v1/profiles",
	response: machine<DelegateProfiles>(),
});
export const profilesSet = endpoint({
	name: "profiles.set",
	method: "POST",
	template: "v1/profiles",
	body: z.object({
		default: z.string().max(64).nullish(),
		profiles: z
			.array(
				z.object({
					name: z.string().max(64),
					model: z.string().min(1).max(256),
					plugins: z.array(pluginSpecSchema).max(MAX_SESSION_PLUGINS).optional(),
				})
			)
			.max(MAX_DELEGATE_PROFILES),
	}),
	bodyError:
		"Expected { default: string | null, profiles: [{ name, model, plugins? }] } with each name once.",
	response: machine<DelegateProfiles>(),
});

export const agentsGet = endpoint({
	name: "agents.get",
	method: "GET",
	template: A,
	params: agentParams,
	response: z.object({
		agent: codeAgentSessionSchema,
		cwd: z.string(),
		enrollmentExpired: z.boolean(),
	}),
});
export const agentsDelete = endpoint({
	name: "agents.delete",
	method: "DELETE",
	template: A,
	params: agentParams,
	response: ok,
});
export const agentsAttachment = endpoint({
	name: "agents.attachment",
	method: "GET",
	template: `${A}/attachments/:sha`,
	params: z.object({ id: codeId("valid"), sha: z.string().regex(SHA256_RE) }),
	bytes: true,
	response: z.unknown(),
});
export const agentsSubagents = endpoint({
	name: "agents.subagents",
	method: "GET",
	template: `${A}/subagents`,
	params: agentParams,
	response: z.object({ subagents: z.array(codeSubagentSchema) }),
});
export const agentsSubagentTimeline = endpoint({
	name: "agents.subagentTimeline",
	method: "GET",
	template: `${A}/subagents/:subId/timeline`,
	params: z.object({ id: codeId("valid"), subId: codeId("valid") }),
	response: z.object({ updates: z.array(machine<AgentStreamUpdate>()) }),
});
export const agentsHistory = endpoint({
	name: "agents.history",
	method: "GET",
	template: `${A}/history`,
	params: agentParams,
	query: z.object({
		device: z.string(),
		before: z
			.string()
			.optional()
			.transform((value) => value ?? "")
			.pipe(
				z
					.string()
					.trim()
					.min(1, message("Expected ?before= with a message id."))
					.max(128, message("Expected ?before= with a message id."))
			),
		limit: z
			.string()
			.optional()
			.transform((value) => Number(value ?? ""))
			.pipe(
				z
					.number(message("Expected ?limit= between 1 and 500."))
					.int(message("Expected ?limit= between 1 and 500."))
					.min(1, message("Expected ?limit= between 1 and 500."))
					.max(500, message("Expected ?limit= between 1 and 500."))
			),
	}),
	response: z.object({
		updates: z.array(machine<AgentStreamUpdate>()),
		hasMore: z.boolean(),
		before: z.string().optional(),
	}),
});
export const agentsMessages = endpoint({
	name: "agents.messages",
	method: "POST",
	template: `${A}/messages`,
	params: agentParams,
	body: z.object({ text: z.string().trim().min(1).max(16_000), messageId, pasted }),
	bodyError: "Expected { text }.",
	response: ok,
});
export const agentsCommands = endpoint({
	name: "agents.commands",
	method: "GET",
	template: `${A}/commands`,
	params: agentParams,
	response: z.object({ commands: z.array(codeCommandSchema) }),
});
export const agentsCommand = endpoint({
	name: "agents.command",
	method: "POST",
	template: `${A}/command`,
	params: agentParams,
	body: z.object({
		name: z.string().regex(/^[A-Za-z0-9][\w.:-]{0,63}$/),
		arguments: z.string().max(16_000),
		messageId,
		templateHash: z.string().trim().min(1).max(128).optional(),
		pasted,
	}),
	bodyError: "Expected { name, arguments, messageId?, templateHash? }.",
	response: ok,
});
export const agentsHandoff = endpoint({
	name: "agents.handoff",
	method: "POST",
	template: `${A}/handoff`,
	params: agentParams,
	body: z.object({
		prompt: z.string().trim().min(1).max(16_000),
		targetDevice: z.string().trim().min(1).max(200).optional(),
		workspaceId: z.string().trim().min(1).max(200).optional(),
		modeId: z.string().trim().min(1).max(120).optional(),
		modelId: z.string().trim().min(1).max(200).optional(),
		carry: z.boolean(),
		uptoMessageId: z.string().trim().min(1).max(128).optional(),
		native: z.boolean().optional(),
		pasted,
	}),
	bodyError:
		"Expected { prompt, carry, targetDevice?, workspaceId?, modeId?, modelId?, uptoMessageId? }.",
	response: z.object({ agent: codeAgentSessionSchema, deviceId: z.string() }),
});
export const agentsPermissionReply = endpoint({
	name: "agents.permissionReply",
	method: "POST",
	template: `${A}/permissions/:requestId`,
	params: z.object({ id: codeId("valid"), requestId: codeId("valid") }),
	body: z.object({
		decision: z.enum(["once", "always", "reject"]),
		childSessionId: z.string().trim().min(1).max(200).optional(),
		/** A relay card's ticket hash (ADR 0121): the answer is for the card the user saw. */
		ticket: z.string().trim().min(1).max(128).optional(),
	}),
	bodyError: "Expected { decision: 'once' | 'always' | 'reject', childSessionId?, ticket? }.",
	response: z.object({ ok: z.boolean(), alreadyResolved: z.boolean().optional() }),
});
export const agentsQuestionReply = endpoint({
	name: "agents.questionReply",
	method: "POST",
	template: `${A}/questions/:requestId`,
	params: z.object({ id: codeId("valid"), requestId: codeId("valid") }),
	body: z.object({
		decision: z.enum(["accept", "decline"]),
		answers: z.array(z.array(z.string())).optional(),
		childSessionId: z.string().trim().min(1).max(200).optional(),
	}),
	bodyError: "Expected { decision: 'accept' | 'decline', answers?: string[][], childSessionId? }.",
	response: ok,
});
export const agentsMode = endpoint({
	name: "agents.mode",
	method: "POST",
	template: `${A}/mode`,
	params: agentParams,
	body: z.object({ modeId: z.string().trim().min(1).max(120) }),
	bodyError: "Expected { modeId }.",
	response: z.object({ ok: z.boolean(), notice: z.string().nullable() }),
});
export const agentsModel = endpoint({
	name: "agents.model",
	method: "POST",
	template: `${A}/model`,
	params: agentParams,
	body: z.object({ modelId: z.string().trim().min(1).max(200).nullable() }),
	bodyError: "Expected { modelId: string | null }.",
	response: ok,
});
export const agentsCancel = endpoint({
	name: "agents.cancel",
	method: "POST",
	template: `${A}/cancel`,
	params: agentParams,
	body: z.unknown(),
	response: ok,
});
export const agentsDequeue = endpoint({
	name: "agents.dequeue",
	method: "POST",
	template: `${A}/dequeue`,
	params: agentParams,
	body: z.object({ id: z.string().trim().min(1).max(128) }),
	bodyError: "Expected { id }.",
	response: ok,
});
export const agentsCompact = endpoint({
	name: "agents.compact",
	method: "POST",
	template: `${A}/compact`,
	params: agentParams,
	body: z.unknown(),
	response: ok,
});
export const agentsRevert = endpoint({
	name: "agents.revert",
	method: "POST",
	template: `${A}/revert`,
	params: agentParams,
	body: z.object({ messageId: z.string().trim().min(1).max(200) }),
	bodyError: "Expected { messageId }.",
	response: ok,
});
export const agentsEffort = endpoint({
	name: "agents.effort",
	method: "POST",
	template: `${A}/effort`,
	params: agentParams,
	body: z.object({ effort: z.string().trim().min(1).max(32).nullable() }),
	bodyError: "Expected { effort: string | null }.",
	response: ok,
});
export const agentsUnrevert = endpoint({
	name: "agents.unrevert",
	method: "POST",
	template: `${A}/unrevert`,
	params: agentParams,
	body: z.unknown(),
	response: ok,
});
export const agentsName = endpoint({
	name: "agents.name",
	method: "POST",
	template: `${A}/name`,
	params: agentParams,
	body: z.object({ name: z.string().trim().min(1).max(120) }),
	bodyError: "Expected { name }.",
	response: z.object({ ok: z.literal(true) }),
});
export const agentsArchive = endpoint({
	name: "agents.archive",
	method: "POST",
	template: `${A}/archive`,
	params: agentParams,
	response: ok,
});
export const agentsDiff = endpoint({
	name: "agents.diff",
	method: "GET",
	template: `${A}/diff`,
	params: agentParams,
	response: z.object({ files: z.array(codeFileChangeSchema) }),
});
export const agentsChanges = endpoint({
	name: "agents.changes",
	method: "GET",
	template: `${A}/changes`,
	params: agentParams,
	query: z.object({
		device: z.string(),
		messageId: z
			.string(message("Expected ?messageId= to be a message id."))
			.trim()
			.min(1, message("Expected ?messageId= to be a message id."))
			.max(256, message("Expected ?messageId= to be a message id."))
			.optional(),
	}),
	response: codeChangesSchema,
});
export const agentsReviewMarks = endpoint({
	name: "agents.reviewMarks",
	method: "GET",
	template: `${A}/review-marks`,
	params: agentParams,
	query: z.object({
		device: z.string(),
		turn: z
			.string(message("Expected ?turn=."))
			.trim()
			.min(1, message("Expected ?turn=."))
			.max(256, message("Expected ?turn=.")),
	}),
	response: z.object({ marks: z.record(z.string(), codeReviewMarkSchema) }),
});
export const agentsSaveReviewMark = endpoint({
	name: "agents.saveReviewMark",
	method: "POST",
	template: `${A}/review-marks`,
	params: agentParams,
	body: reviewMarkSchema,
	bodyError: "Expected { turn, path, pair, kept, keptHunks, reverted }.",
	response: ok,
});
export const agentsPermissionRules = endpoint({
	name: "agents.permissionRules",
	method: "GET",
	template: `${A}/permission-rules`,
	params: agentParams,
	response: machine<PermissionRulesResult>(),
});
export const agentsPermissionMode = endpoint({
	name: "agents.permissionMode",
	method: "POST",
	template: `${A}/permission-mode`,
	params: agentParams,
	body: z.object({
		mode: z.enum(["deny", "ask", "allow"]),
		/** ADR 0109: `ask` with `auto: true` is Auto; `allow` alone is Allow, hands off. */
		auto: z.boolean().optional(),
	}),
	bodyError: "Expected { mode: 'deny' | 'ask' | 'allow', auto?: boolean }.",
	response: ok,
});
export const agentsRemoveApproval = endpoint({
	name: "agents.removeApproval",
	method: "DELETE",
	template: `${A}/permission-approvals/:approvalId`,
	params: z.object({ id: codeId("valid"), approvalId: codeId("valid") }),
	response: ok,
});

/** Every endpoint of the forwarder, for the registry spec (and nothing at runtime). */
export const codeEndpoints = [
	workspacesList,
	workspacesCreate,
	workspacesSuggest,
	workspacesGet,
	workspacesTitle,
	workspacesAgents,
	workspacesArchive,
	filesList,
	filesStat,
	filesContent,
	filesRaw,
	filesStatus,
	filesDownload,
	filesZip,
	filesFind,
	filesGrep,
	filesWrite,
	filesDelete,
	filesUploadBegin,
	filesUploadChunk,
	filesUploadCommit,
	filesUploadAbort,
	gitStatus,
	gitDiff,
	gitBranches,
	gitStage,
	gitUnstage,
	gitCommit,
	gitBranch,
	terminalsList,
	terminalsOpen,
	terminalsRename,
	terminalsTicket,
	terminalsClose,
	agentsList,
	agentsCreate,
	permissionsPending,
	providersList,
	providersModes,
	providersModels,
	profilesGet,
	profilesSet,
	agentsGet,
	agentsDelete,
	agentsAttachment,
	agentsSubagents,
	agentsSubagentTimeline,
	agentsHistory,
	agentsMessages,
	agentsCommands,
	agentsCommand,
	agentsHandoff,
	agentsPermissionReply,
	agentsQuestionReply,
	agentsMode,
	agentsModel,
	agentsCancel,
	agentsDequeue,
	agentsCompact,
	agentsRevert,
	agentsEffort,
	agentsUnrevert,
	agentsName,
	agentsArchive,
	agentsDiff,
	agentsChanges,
	agentsReviewMarks,
	agentsSaveReviewMark,
	agentsPermissionRules,
	agentsPermissionMode,
	agentsRemoveApproval,
] as const;

export type CodeInput<E extends CodeEndpoint> = {
	params: z.input<E["params"]>;
	query: z.input<E["query"]>;
	body: E["body"] extends z.ZodType ? z.input<E["body"]> : never;
};
export type CodeResponse<E extends CodeEndpoint> = z.output<E["response"]>;

/** Compile-time checks that the schemas agree with the panel's own types. */
import type {
	CodeAgentSession,
	CodeChanges,
	CodeCommand,
	CodeDirectory,
	CodeFileChange,
	CodeProviderMode,
	CodeProviderModel,
	CodeSubagent,
	CodeWorkspace,
} from "#lib/types/CodeAgent.ts";
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Expect<T extends true> = T;
export type _SchemasMatchTypes = [
	Expect<Same<z.output<typeof codeWorkspaceSchema>, CodeWorkspace>>,
	Expect<Same<z.output<typeof codeDirectorySchema>, CodeDirectory>>,
	Expect<Same<z.output<typeof codeSubagentSchema>, CodeSubagent>>,
	Expect<Same<z.output<typeof codeCommandSchema>, CodeCommand>>,
	Expect<Same<z.output<typeof codeProviderModeSchema>, CodeProviderMode>>,
	Expect<Same<z.output<typeof codeProviderModelSchema>, CodeProviderModel>>,
	Expect<Same<z.output<typeof codeFileChangeSchema>, CodeFileChange>>,
	Expect<Same<z.output<typeof codeAgentSessionSchema>, CodeAgentSession>>,
	Expect<Same<CodeChanges, z.output<typeof codeChangesSchema>>>,
];
