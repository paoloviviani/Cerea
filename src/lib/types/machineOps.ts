/**
 * The request (`args`) and result schema of every machine op (§6, §9, §10), keyed by op
 * name. Together with the frame schemas in `machineProtocol.ts` they are the source of the
 * JSON Schema in `agent/protocol-schema/` (`npm run protocol-schema`), which galopin's
 * conformance test checks its structs against (ADR 0165).
 *
 * A request schema says what Cerea may send; galopin decodes the `args` of each op into an
 * inline struct, so a request is checked by the shared fixtures through the real dispatch,
 * not property by property. A result schema says what galopin sends.
 */
import { z } from "zod";
import {
	COORDINATION_KEYS,
	attachmentSchema,
	autoClassesSchema,
	commandSchema,
	directorySchema,
	fileDiffSchema,
	fileEntrySchema,
	filesFindResultSchema,
	filesGrepResultSchema,
	filesListResultSchema,
	filesReadResultSchema,
	filesStatusResultSchema,
	filesWatchResultSchema,
	gitBranchResultSchema,
	gitCommitResultSchema,
	gitDiffResultSchema,
	gitStatusResultSchema,
	historyPageSchema,
	mcpFrameSchema,
	mcpListResultSchema,
	mcpLoginResultSchema,
	mcpOpenResultSchema,
	modeSchema,
	modelSchema,
	permissionModeSchema,
	permissionRuleSchema,
	permissionsPendingResultSchema,
	protocolRegistry,
	savedApprovalSchema,
	sessionChangesResultSchema,
	sessionSchema,
	syncResultSchema,
	terminalAttachResultSchema,
	terminalSchema,
	workspaceSchema,
	delegateProfilesSchema,
	agentsListResultSchema,
	type OpName,
} from "./machineProtocol";

const str = z.string();
const num = z.number();
const bool = z.boolean();
/** A result with no fields: the machine answers `{}`. */
const empty = z.object({});
/** `confirmed`: the engine said the session is deleted. An older galopin answers `{}` either way. */
const deleteResult = z.object({ confirmed: bool.optional() });

/** An op's two schemas: `req` for `args`, `res` for `result`. */
type OpSchemas = { req: z.ZodType; res: z.ZodType };

const sessionArgs = z.object({ sessionId: str });
const sessionResult = z.object({ session: sessionSchema });
const sessionsResult = z.object({ sessions: z.array(sessionSchema) });
const entryResult = z.object({ entry: fileEntrySchema });
const workspaceResult = z.object({ workspace: workspaceSchema });
const terminalResult = z.object({ terminal: terminalSchema });
const workspaceArgs = z.object({ workspaceId: str });
const gitArgs = workspaceArgs;
const pathArgs = z.object({ workspaceId: str, path: str });

/** Where a relayed coordination request came from (ADR 0121). */
const coordFrom = z.object({
	computerId: str,
	computer: str,
	workspaceId: str,
	workspace: str,
	sessionId: str,
	title: str,
});
const coordHeader = { hop: num, from: coordFrom, relayId: str, computer: str.optional() };

const permissionRulesResultSchema = z.object({
	agent: str.optional(),
	mode: permissionModeSchema.optional(),
	rules: z.array(permissionRuleSchema),
	savedApprovals: z.array(savedApprovalSchema),
	ceiling: z.record(str, z.enum(["ask", "deny"])),
	coordination: z.array(z.enum(COORDINATION_KEYS)).optional(),
	safeDirs: z.array(str).optional(),
});

export const OP_SCHEMAS: Record<OpName, OpSchemas> = {
	"workspace.list": { req: empty, res: z.object({ workspaces: z.array(workspaceSchema) }) },
	"workspace.suggest": {
		req: z.object({ prefix: str }),
		res: z.object({ directories: z.array(directorySchema) }),
	},
	"workspace.create": {
		req: z.object({
			path: str.optional(),
			title: str.optional(),
			/** A new worktree of an existing workspace, in place of `path`. */
			worktree: z.object({ from: str, branch: str, base: str.optional() }).optional(),
		}),
		res: workspaceResult,
	},
	"workspace.rename": { req: z.object({ workspaceId: str, title: str }), res: workspaceResult },
	"workspace.archive": {
		req: z.object({
			workspaceId: str,
			removeWorktree: bool.optional(),
			force: bool.optional(),
		}),
		res: empty,
	},
	"session.list": {
		// `includeArchived`: archived workspaces too (an Auto session there keeps its map).
		req: z.object({ workspaceId: str.optional(), includeArchived: bool.optional() }),
		// `complete: false`: a workspace's listing failed or was cut. `fromMemory`: the engine
		// cannot list, so this is only what galopin has seen since it started. `unlisted`, with
		// `complete: false`: the engines whose sessions are not all there (absent when unknown).
		res: sessionsResult.extend({
			complete: bool.optional(),
			fromMemory: bool.optional(),
			unlisted: z.array(str).optional(),
		}),
	},
	"session.get": { req: sessionArgs, res: sessionResult },
	"session.create": {
		req: z.object({
			workspaceId: str,
			backend: str.optional(),
			title: str.optional(),
			modeId: str.optional(),
			modelId: str.optional(),
		}),
		res: sessionResult,
	},
	"session.prompt": {
		req: z.object({
			sessionId: str,
			text: str,
			clientMessageId: str.optional(),
			attachments: z.array(attachmentSchema).optional(),
			/** Send it although the session may be open in a terminal (`open_elsewhere`). */
			force: bool.optional(),
		}),
		res: empty,
	},
	"session.cancel": {
		// `background: true`: also end the ordinary background commands of the session and of
		// everything below it.
		req: sessionArgs.extend({ background: bool.optional() }),
		res: empty,
	},
	"session.dequeue": { req: z.object({ sessionId: str, id: str }), res: empty },
	"session.fork": {
		req: z.object({ sessionId: str, messageId: str, title: str }),
		res: sessionResult,
	},
	"session.rename": { req: z.object({ sessionId: str, title: str }), res: sessionResult },
	"session.archive": { req: sessionArgs, res: deleteResult },
	"session.delete": { req: sessionArgs, res: deleteResult },
	"session.setMode": { req: z.object({ sessionId: str, modeId: str }), res: sessionResult },
	"session.setModel": { req: z.object({ sessionId: str, modelId: str }), res: sessionResult },
	"session.setPermissionMode": {
		// `plan` is the older spelling of `deny`, still accepted.
		req: z.object({
			sessionId: str,
			mode: z.enum(["deny", "ask", "allow", "plan"]),
			autoClasses: autoClassesSchema.optional(),
			// With `autoClasses`: change the map only if the session is still on Auto.
			onlyIfAuto: bool.optional(),
		}),
		res: empty,
	},
	"session.grantCoordination": {
		req: z.object({ sessionId: str, keys: z.array(z.enum(COORDINATION_KEYS)) }),
		res: z.object({ keys: z.array(str) }),
	},
	"permission.reply": {
		req: z.object({
			sessionId: str,
			requestId: str,
			decision: z.enum(["once", "always", "reject"]),
			message: str.optional(),
			/** Who answered: the user, or the review model (the audit's `by`). */
			actor: z.object({ kind: str, modelId: str.optional(), reason: str.optional() }).optional(),
		}),
		res: z.object({ alreadyResolved: bool.optional() }),
	},
	"permission.rules": { req: sessionArgs, res: permissionRulesResultSchema },
	"permission.saved.remove": { req: z.object({ sessionId: str, id: str }), res: empty },
	"question.reply": {
		req: z.object({
			sessionId: str,
			requestId: str,
			decision: z.enum(["answer", "reject"]),
			answers: z.array(z.array(str)).optional(),
		}),
		res: empty,
	},
	"permissions.pending": { req: empty, res: permissionsPendingResultSchema },
	"session.sync": {
		req: z.object({
			sessionId: str,
			epoch: str.optional(),
			afterSeq: num.optional(),
			limit: num.optional(),
		}),
		res: syncResultSchema,
	},
	"session.history": {
		req: z.object({ sessionId: str, before: str, limit: num }),
		res: historyPageSchema,
	},
	"session.diff": { req: sessionArgs, res: z.object({ files: z.array(fileDiffSchema) }) },
	"session.changes": {
		req: z.object({ sessionId: str, messageId: str.optional() }),
		res: sessionChangesResultSchema,
	},
	"session.children": { req: sessionArgs, res: sessionsResult },
	"session.compact": { req: sessionArgs.extend({ force: bool.optional() }), res: empty },
	"session.attachment": {
		req: z.object({ sessionId: str, sha256: str }),
		res: z.object({ mime: str, data: str }),
	},
	"session.revert": { req: z.object({ sessionId: str, messageId: str }), res: empty },
	"session.revertPreview": {
		req: z.object({ sessionId: str, messageId: str }),
		res: z.object({ files: z.array(str) }),
	},
	"session.unrevert": { req: sessionArgs, res: empty },
	"session.setEffort": {
		req: z.object({ sessionId: str, effort: str.nullable() }),
		res: sessionResult,
	},
	"session.command": {
		req: z.object({
			sessionId: str,
			name: str,
			arguments: str,
			clientMessageId: str.optional(),
			attachments: z.array(attachmentSchema).optional(),
			templateHash: str.optional(),
			force: bool.optional(),
		}),
		res: empty,
	},
	"browser.stage": {
		req: z.object({ id: str, name: str, size: num, sha256: str, offset: num, data: str }),
		res: z.object({ received: num, complete: bool, path: str.optional() }),
	},
	"browser.stageShared": {
		req: z.object({ id: str, path: str }),
		res: z.object({ received: num, complete: bool, path: str.optional() }),
	},
	"browser.unstage": { req: z.object({ id: str }), res: z.object({ removed: bool }) },
	"files.list": {
		req: z.object({ workspaceId: str, path: str, ignored: bool.optional() }),
		res: filesListResultSchema,
	},
	"files.stat": { req: pathArgs, res: entryResult },
	"files.read": {
		req: z.object({
			workspaceId: str,
			path: str,
			offset: num.optional(),
			length: num.optional(),
			as: str.optional(),
		}),
		res: filesReadResultSchema,
	},
	"files.status": { req: workspaceArgs, res: filesStatusResultSchema },
	"files.find": {
		req: z.object({ workspaceId: str, query: str, limit: num.optional() }),
		res: filesFindResultSchema,
	},
	"files.grep": {
		req: z.object({
			workspaceId: str,
			pattern: str,
			regex: bool.optional(),
			caseSensitive: bool.optional(),
			glob: str.optional(),
			limit: num.optional(),
		}),
		res: filesGrepResultSchema,
	},
	"files.watch": {
		req: z.object({ workspaceId: str, watchId: str.optional(), paths: z.array(str) }),
		res: filesWatchResultSchema,
	},
	"files.unwatch": { req: z.object({ watchId: str }), res: empty },
	"git.status": { req: gitArgs, res: gitStatusResultSchema },
	"git.diff": {
		req: z.object({ workspaceId: str, path: str, staged: bool.optional() }),
		res: gitDiffResultSchema,
	},
	"git.stage": { req: z.object({ workspaceId: str, paths: z.array(str) }), res: empty },
	"git.unstage": { req: z.object({ workspaceId: str, paths: z.array(str) }), res: empty },
	"git.commit": { req: z.object({ workspaceId: str, message: str }), res: gitCommitResultSchema },
	"git.branch": {
		req: z.object({
			workspaceId: str,
			action: z.enum(["create", "switch"]).optional(),
			name: str.optional(),
		}),
		res: gitBranchResultSchema,
	},
	"files.write": {
		req: z.object({
			workspaceId: str,
			path: str,
			content: str,
			encoding: z.enum(["utf-8", "base64"]).optional(),
			/** The revision the edit was made against; null creates the file. */
			baseRevision: str.nullable(),
		}),
		res: entryResult,
	},
	"files.delete": {
		req: z.object({ workspaceId: str, path: str, baseRevision: str.nullable() }),
		res: empty,
	},
	"files.upload.begin": {
		req: z.object({
			workspaceId: str,
			dir: str.optional(),
			path: str,
			size: num,
			overwrite: bool.optional(),
			mkdirs: bool.optional(),
		}),
		res: z.object({ uploadId: str }),
	},
	"files.upload.chunk": {
		req: z.object({ uploadId: str, offset: num, content: str }),
		res: z.object({ received: num }),
	},
	"files.upload.commit": { req: z.object({ uploadId: str }), res: entryResult },
	"files.upload.abort": { req: z.object({ uploadId: str }), res: empty },
	"files.zip.begin": {
		req: pathArgs,
		res: z.object({ zipId: str, name: str, files: num, bytes: num, skipped: num }),
	},
	"files.zip.read": {
		req: z.object({ zipId: str, length: num.optional() }),
		res: z.object({ length: num, eof: bool, content: str }),
	},
	"files.zip.abort": { req: z.object({ zipId: str }), res: empty },
	"files.download": {
		req: z.object({
			workspaceId: str,
			path: str,
			offset: num.optional(),
			length: num.optional(),
		}),
		res: filesReadResultSchema,
	},
	"files.push": {
		req: z.object({ workspaceId: str, path: str, ticket: str, maxBytes: num }),
		res: z.object({ sha256: str, size: num, revision: str }),
	},
	"files.pull": {
		req: z.object({
			workspaceId: str,
			path: str,
			ticket: str,
			sha256: str,
			size: num,
			/** The revision the file must still have; null creates it. */
			ifRevision: str.nullable(),
		}),
		res: z.object({ entry: fileEntrySchema, sha256: str, size: num }),
	},
	"backend.modes": {
		req: z.object({ backend: str.optional(), workspaceId: str.optional() }),
		res: z.object({ modes: z.array(modeSchema) }),
	},
	"backend.models": {
		req: z.object({
			backend: str.optional(),
			workspaceId: str.optional(),
			/** Read the list again at its source first (`modelRefresh`). */
			refresh: bool.optional(),
		}),
		res: z.object({ models: z.array(modelSchema), hidden: num }),
	},
	"backend.commands": {
		req: z.object({
			backend: str.optional(),
			workspaceId: str.optional(),
			sessionId: str.optional(),
		}),
		res: z.object({ commands: z.array(commandSchema) }),
	},
	"agents.list": { req: empty, res: agentsListResultSchema },
	"agents.setDefault": { req: z.object({ engine: str }), res: agentsListResultSchema },
	"agents.setSetup": {
		req: z.object({ engine: str, setup: z.enum(["cerea", "own"]) }),
		res: agentsListResultSchema,
	},
	"agents.tools": { req: z.object({ engine: str, install: bool }), res: agentsListResultSchema },
	"profiles.list": { req: empty, res: delegateProfilesSchema },
	"profiles.set": {
		req: z.object({
			default: str.nullable(),
			profiles: z.record(str, z.object({ model: str, engine: str.optional() })),
		}),
		res: delegateProfilesSchema,
	},
	"machine.upgrade": { req: empty, res: z.object({ started: bool }) },
	"terminal.list": {
		req: z.object({ workspaceId: str.optional() }),
		res: z.object({ terminals: z.array(terminalSchema) }),
	},
	"terminal.open": {
		req: z.object({
			workspaceId: str,
			cwd: str.optional(),
			cols: num,
			rows: num,
			title: str.optional(),
		}),
		res: terminalResult,
	},
	"terminal.attach": {
		req: z.object({ terminalId: str, channel: str, from: num.optional() }),
		res: terminalAttachResultSchema,
	},
	"terminal.detach": { req: z.object({ terminalId: str, channel: str }), res: empty },
	"terminal.resize": {
		req: z.object({ terminalId: str, cols: num, rows: num, claim: bool.optional() }),
		res: z.object({ applied: bool }),
	},
	"terminal.rename": { req: z.object({ terminalId: str, title: str }), res: terminalResult },
	"terminal.close": { req: z.object({ terminalId: str, force: bool.optional() }), res: empty },
	"mcp.list": { req: empty, res: mcpListResultSchema },
	"mcp.open": { req: z.object({ server: str }), res: mcpOpenResultSchema },
	"mcp.close": { req: z.object({ channelId: str }), res: empty },
	"mcp.login": {
		req: z.object({ server: str, redirectUri: str }),
		res: mcpLoginResultSchema,
	},
	"mcp.loginComplete": { req: z.object({ server: str, code: str, state: str }), res: empty },
	"coord.list": {
		req: z.object({ workspaces: bool.optional(), ...partialHeader() }),
		res: z.object({
			sessions: z.array(
				z.object({
					sessionId: str,
					title: str,
					workspaceId: str,
					workspace: str,
					mode: str,
					permissionMode: str,
					status: str,
					lastActivity: str.optional(),
				})
			),
			workspaces: z.array(z.object({ id: str, name: str })).optional(),
		}),
	},
	"coord.read": {
		req: z.object({ sessionId: str, last: num.optional(), ...coordHeader }),
		res: z.object({ text: str, truncated: bool }),
	},
	"coord.send": { req: z.object({ sessionId: str, text: str, ...coordHeader }), res: empty },
	"coord.spawn": {
		req: z.object({
			workspaceId: str,
			prompt: str,
			title: str.optional(),
			mode: str.optional(),
			...coordHeader,
		}),
		res: z.object({ sessionId: str, title: str, workspace: str }),
	},
};

function partialHeader() {
	return {
		hop: num.optional(),
		from: coordFrom.optional(),
		relayId: str.optional(),
		computer: str.optional(),
	};
}

// Schemas that predate this module and are lenient on purpose (`parsePermissionRules`,
// `parseMcpList`, `parseDelegateProfiles` read them): named here so the emitted file carries them.
protocolRegistry.add(permissionRuleSchema, { id: "PermissionRule" });
protocolRegistry.add(savedApprovalSchema, { id: "SavedApproval" });
protocolRegistry.add(mcpFrameSchema, { id: "McpFrame" });
protocolRegistry.add(sessionChangesResultSchema, { id: "SessionChangesResult" });
