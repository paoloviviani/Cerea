/**
 * The one way a stored update becomes a published one. What leaves is what the contract's schema
 * of that kind names: stored hashes, replay data for the model and the text a final answer repeats
 * are dropped, and marks inside text never go out here (the text is in the message's parts).
 */
import {
	payloadSchemas,
	updateSchema,
	UPDATE_SUBTYPES,
	type Update,
	type UpdateKind,
} from "#lib/api/v3/replyEvents.ts";
import type { z } from "zod";
import { appConfig } from "#lib/server/appConfig.ts";
import { buildMcpAppCsp, sanitizeAppCsp, type McpAppSnapshot } from "#lib/utils/mcpApp.ts";
import { logger } from "#lib/server/logger.ts";
import {
	MessageCodeExecutionUpdateType,
	MessageElicitationUpdateType,
	MessageReasoningUpdateType,
	MessageUpdateStatus,
	MessageUpdateType,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";
import type { PersistedDeliverableRef } from "#lib/types/ParkedCall.ts";
import { thinkTagPattern } from "#lib/utils/thinkTags.ts";
import { cut, lastSteps, withoutBytes, type Leaving } from "./bounded.ts";
import type { FileRefs } from "./files.ts";
import { tolerant } from "./tolerant.ts";
import { webUpdate } from "./web.ts";

/** Holds what a tool was given or answered: passed as it is, nulls included. */
const FREE_FORM = new Set(["parameters", "args", "outputs", "content", "browse", "fields"]);

/** Stored updates hold `null` where a field was `undefined` when written. */
function withoutNulls(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(withoutNulls);
	if (!value || typeof value !== "object" || value instanceof Date) return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([, child]) => child !== null && child !== undefined)
			.map(([key, child]) => [key, FREE_FORM.has(key) ? child : withoutNulls(child)])
	);
}

/** What the update is about. */
export function updateId(update: MessageUpdate): string {
	switch (update.type) {
		case MessageUpdateType.Tool:
		case MessageUpdateType.Plan:
		case MessageUpdateType.SubAgent:
		case MessageUpdateType.Browse:
		case MessageUpdateType.Memory:
			return update.uuid;
		case MessageUpdateType.Elicitation:
			return update.subtype === MessageElicitationUpdateType.Request
				? update.request?.elicitationId
				: update.elicitationId;
		case MessageUpdateType.CodeExecution:
			return update.subtype === MessageCodeExecutionUpdateType.Outputs
				? update.runKey
				: update.executionId;
		case MessageUpdateType.BackgroundTask:
			return update.taskId;
		case MessageUpdateType.AgentSession:
			return update.sessionId;
		case MessageUpdateType.ArtifactDraft:
		case MessageUpdateType.ToolDraft:
			return update.toolCallId;
		case MessageUpdateType.File:
			return update.name;
		default:
			return update.type;
	}
}

async function producedFiles(files: FileRefs, refs: PersistedDeliverableRef[] | undefined) {
	if (!Array.isArray(refs)) return undefined;
	return Promise.all(
		refs.filter(Boolean).map(async (ref) => ({
			...ref,
			...(await files.produced(ref.name, ref.sha256)),
		}))
	);
}

type Payload = Record<string, unknown>;

/** The kinds whose long values are cut, and which say so: `tool-updates` has these whole. */
export const BOUNDED_KINDS: ReadonlySet<string> = new Set<UpdateKind>([
	"tool",
	"codeExecution",
	"elicitation",
	"subAgent",
	"browse",
	"backgroundTask",
]);

interface Given {
	call?: { parameters?: unknown };
	result?: { call?: { parameters?: unknown }; outputs?: unknown; message?: unknown };
	request?: { toolApproval?: { args?: unknown } };
}

/** What a tool is called with, which the user may be asked to approve. */
const argumentsOf = ({ call, result, request }: Given) =>
	new Set(
		[call?.parameters, result?.call?.parameters, request?.toolApproval?.args].filter(
			(value) => value && typeof value === "object"
		)
	);

/** Cuts what is long, and says so; `leftOut` is what was already taken out of a text. */
function bounded(kind: UpdateKind, payload: Payload, leftOut: boolean): Payload {
	if (!BOUNDED_KINDS.has(kind)) return payload;
	let truncated = leftOut;
	const short = <T>(value: T): T => {
		if (value === undefined) return value;
		const result = cut(value);
		truncated ||= result.truncated;
		return result.value;
	};
	const out = { ...payload } as Payload &
		Given & { outcome?: Payload; steps?: object[]; code?: unknown; text?: unknown };
	const call = <C extends { parameters?: unknown }>(value: C): C => ({
		...value,
		parameters: short(value.parameters),
	});
	if (kind === "tool") {
		if (out.call) out.call = call(out.call);
		if (out.result) {
			out.result = {
				...out.result,
				...(out.result.call ? { call: call(out.result.call) } : {}),
				outputs: short(out.result.outputs),
				message: short(out.result.message),
			};
		}
		out.message = short(out.message);
	} else if (kind === "codeExecution") {
		out.code = short(out.code);
		if (out.outcome) {
			const outcome = { ...out.outcome };
			for (const key of ["stdout", "stderr", "result", "error"]) outcome[key] = short(outcome[key]);
			out.outcome = outcome;
		}
	} else if (kind === "elicitation") {
		const approval = out.request?.toolApproval;
		if (approval) {
			out.request = { ...out.request, toolApproval: { ...approval, args: short(approval.args) } };
		}
	} else if (kind === "backgroundTask") {
		out.text = short(out.text);
	} else if (out.steps) {
		const steps = lastSteps(out.steps);
		out.steps = steps.value;
		truncated ||= steps.truncated;
	}
	return truncated ? { ...out, truncated: true } : out;
}

/** The stored reference to a page, with the rules made from it now, as the web's frame makes them. */
function publishedApp(app: McpAppSnapshot) {
	const ownOrigins = appConfig.PUBLIC_ORIGIN ? [appConfig.PUBLIC_ORIGIN] : [];
	const { csp } = sanitizeAppCsp(app.csp ?? {}, { ownOrigins });
	return {
		id: app.sha256,
		connector: app.connector,
		server: app.server,
		tool: app.tool,
		uri: app.uri,
		size: app.size,
		prefersBorder: app.prefersBorder,
		network: {
			connect: csp.connectDomains ?? [],
			resources: csp.resourceDomains ?? [],
			frames: csp.frameDomains ?? [],
			baseUris: csp.baseUriDomains ?? [],
		},
		permissions: [],
		contentSecurityPolicy: buildMcpAppCsp(csp, { ownOrigins }),
	};
}

async function publish(
	update: MessageUpdate,
	afterPart: number,
	files: FileRefs,
	{ full, web }: { full: boolean; web: boolean }
): Promise<Update | null> {
	let source: object = update;
	if (update.type === MessageUpdateType.Title) {
		// The stored title has the think marks a reasoning model leaves in it removed too.
		source = { ...update, title: update.title?.replace(thinkTagPattern("gi"), "").trim() };
	} else if (update.type === MessageUpdateType.File) {
		source = { ...update, ...(await files.produced(update.name, update.sha)) };
	} else if (
		update.type === MessageUpdateType.CodeExecution &&
		update.subtype !== MessageCodeExecutionUpdateType.Request
	) {
		source = { ...update, files: await producedFiles(files, update.files) };
	}

	const kind = update.type as UpdateKind;
	const { subtype, ...rest } = source as Payload & { subtype?: string };
	delete rest.type;
	const schema = Object.hasOwn(payloadSchemas, kind) ? payloadSchemas[kind] : undefined;
	const subtypes = UPDATE_SUBTYPES[kind];
	const required = subtypes ? subtypes[subtype ?? ""] : [];
	const stored = withoutNulls(rest) as Payload & Given;
	const result = stored.result as { app?: McpAppSnapshot } | undefined;
	if (result?.app) stored.result = { ...result, app: publishedApp(result.app) } as Given["result"];
	const leaving: Leaving = { files, whole: full, keep: argumentsOf(stored) };
	const payload =
		schema && required
			? (tolerant(schema, await withoutBytes(stored, leaving), `update.${kind}`) as
					Payload | undefined)
			: undefined;
	const fits = payload && !required?.some((field) => payload[field] === undefined);
	if (!fits) logger.warn({ type: update.type }, "api: a stored update is off contract");
	const given = fits && (full ? payload : bounded(kind, payload, leaving.leftOut === true));
	// The web interface reads an old record as it was stored, so it still gets one off contract.
	const kept = web
		? webUpdate(
				Object.fromEntries(
					Object.entries(update).filter(([key]) => key !== "type" && key !== "subtype")
				),
				given || undefined,
				// The text a final answer repeats is in the parts.
				update.type === MessageUpdateType.FinalAnswer ? ["text"] : []
			)
		: undefined;
	// A kind with no schema has no event to go out under, stored fields or not.
	if (!fits && (!kept || !schema)) return null;
	const sent =
		given && kept && BOUNDED_KINDS.has(kind) ? withoutRepeated(kind, given, kept) : given;
	return updateSchema.parse({
		type: kind,
		subtype: subtypes ? subtype : undefined,
		id: updateId(update) ?? kind,
		afterPart,
		[kind]: sent || undefined,
		web: kept,
	});
}

/**
 * The web reads `web` over the published fields, so what is there whole is not sent cut beside it.
 * A list the schema requires is sent empty.
 */
function withoutRepeated(kind: UpdateKind, payload: Payload, web: Payload): Payload {
	const shape: Record<string, z.ZodType> = payloadSchemas[kind].shape;
	const out = { ...payload };
	for (const key of Object.keys(web)) {
		if (out[key] === undefined) continue;
		if (shape[key]?.safeParse(undefined).success) delete out[key];
		else if (Array.isArray(out[key])) out[key] = [];
	}
	return out;
}

/**
 * Null for what is not published: keep-alives, text (it is parts), unknown kinds and what cannot
 * be read. `full` leaves long values whole, and bytes that no file of the chat holds. `web` adds
 * what only the web interface's session gets (`web.ts`).
 */
export async function publishUpdate(
	update: MessageUpdate,
	afterPart: number,
	files: FileRefs,
	{ full = false, web = false }: { full?: boolean; web?: boolean } = {}
): Promise<Update | null> {
	if (update.type === MessageUpdateType.Stream) return null;
	if (
		update.type === MessageUpdateType.Reasoning &&
		update.subtype === MessageReasoningUpdateType.Stream
	) {
		return null;
	}
	if (update.type === MessageUpdateType.Status && update.status === MessageUpdateStatus.KeepAlive) {
		return null;
	}
	try {
		return await publish(update, afterPart, files, { full, web });
	} catch (err) {
		logger.warn({ type: update.type, err }, "api: a stored update cannot be published");
		return null;
	}
}
