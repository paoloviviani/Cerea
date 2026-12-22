/**
 * Downloads of the Playwright engine, into the conversation (ADR 0144 §7).
 *
 * Playwright MCP saves a download in the output folder galopin manages on the computer and says so
 * in the result's `### Events` section (`- Downloaded file report.pdf to "<path>"`). It has no tool
 * that returns bytes. So, when a call the gate allowed reports a finished download, Cerea reads the
 * file through the machine's `cerea-files` connector (`read_download`: that one folder, read only,
 * in pieces of at most 3 MiB, checked against the size and sha256 the machine reports) and hands it
 * to the same path a `browse` download takes (`saveBrowserDownloads`): a conversation attachment
 * where the privacy pipelines read it, the deployment's size limit, a withheld file never stored.
 *
 * Only the file NAME is taken from the result and sent: the machine looks it up in its own download
 * folder and refuses anything that is a path, a dot name, a link out of the folder or not a regular
 * file. Page text cannot add a download: only lines of the Events section count, never the page's
 * snapshot (which sits in its own section, in a code block).
 */

import type { ObjectId } from "mongodb";
import { callMcpTool, type McpServerConfig } from "#lib/server/mcp/httpClient.ts";
import { localServerUrl, parseLocalServerUrl } from "#lib/server/mcp/localUrl.ts";
import type { MessageFileUpdate } from "#lib/types/MessageUpdate.ts";
import { FILE_CHUNK_BYTES, type DownloadResult } from "./contract";
import { saveBrowserDownloads, type BrowseFile } from "./downloads";
import { pullFile } from "./fileTransfer";
import { isPlaywrightConfig } from "./playwrightHints";

const FILES_SERVER = "cerea-files";
const PIECE_TIMEOUT_MS = 60_000;
const MAX_PER_RESULT = 5;

/** Names of the files the result says finished downloading, in order, without repeats. */
export function parseDownloadEvents(text: string): string[] {
	const names: string[] = [];
	let section = "";
	let fenced = false;
	for (const line of text.split("\n")) {
		if (/^```/.test(line.trim())) {
			fenced = !fenced;
			continue;
		}
		if (fenced) continue;
		const heading = /^###\s+(.*?)\s*$/.exec(line);
		if (heading) {
			section = heading[1];
			continue;
		}
		if (section !== "Events") continue;
		const m = /^- Downloaded file (.+?) to "(.+)"\s*$/.exec(line);
		if (!m) continue;
		// The name on disk is the last part of the printed path, however it is rendered.
		const base = m[2].replace(/\\/g, "/").split("/").pop() ?? "";
		if (base && !names.includes(base)) names.push(base);
	}
	return names;
}

export interface PlaywrightDownloadDeps {
	serverCfg: McpServerConfig;
	conversationId: ObjectId;
	/** The user's gateway token (reading a document is metered to them). */
	token?: string;
	emitFile?: (update: MessageFileUpdate) => void;
	/** The deployment's limit for one file, in bytes. */
	maxBytes?: number;
	signal?: AbortSignal;
	/** Test seams. */
	browserExtension?: boolean;
	call?: typeof callMcpTool;
	save?: typeof saveBrowserDownloads;
}

function filesServerFor(serverCfg: McpServerConfig): McpServerConfig | undefined {
	const ref = parseLocalServerUrl(serverCfg.url);
	if (!ref || !isPlaywrightConfig(serverCfg)) return undefined;
	return { name: FILES_SERVER, url: localServerUrl(ref.userId, ref.deviceId, FILES_SERVER) };
}

/** Brings the named downloads into the conversation. Never throws: a file that fails is reported. */
export async function savePlaywrightDownloads(
	names: string[],
	deps: PlaywrightDownloadDeps
): Promise<BrowseFile[]> {
	const files = filesServerFor(deps.serverCfg);
	const call = deps.call ?? callMcpTool;
	const save = deps.save ?? saveBrowserDownloads;
	const out: BrowseFile[] = [];
	// A browser the Cerea extension serves (ADR 0149) has no files connector to read through.
	const ref = parseLocalServerUrl(deps.serverCfg.url);
	const extension =
		deps.browserExtension ??
		(ref !== null &&
			(await import("#lib/server/code/machines.ts")).deviceMachineCapabilities(ref.deviceId)
				?.browserPipe === true);
	if (extension) {
		return names.slice(0, MAX_PER_RESULT).map((name) => ({
			name,
			saved: false,
			size: 0,
			note: `[${name} was not brought into this chat: a file a page downloads through the Cerea browser extension stays with that browser]`,
		}));
	}
	const wanted = names.slice(0, MAX_PER_RESULT);
	for (const name of names.slice(MAX_PER_RESULT)) {
		out.push({
			name,
			saved: false,
			size: 0,
			note: `[${name} was not saved: too many downloads at once]`,
		});
	}
	const listed: DownloadResult["files"] = [];
	for (const name of wanted) {
		if (!files) {
			out.push({
				name,
				saved: false,
				size: 0,
				note: `[${name} was downloaded on the computer but could not be brought into this chat: the computer's files connector is not reachable]`,
			});
			continue;
		}
		try {
			const info = await readJson(
				await call(
					files,
					"read_download",
					{ name, length: 0 },
					{ signal: deps.signal, timeoutMs: PIECE_TIMEOUT_MS * 5 }
				)
			);
			if (typeof info.size !== "number" || typeof info.sha256 !== "string") {
				throw new Error("the computer did not describe the file");
			}
			listed.push({
				id: name,
				name,
				mime: mimeOf(name),
				size: info.size,
				sha256: info.sha256,
			} as DownloadResult["files"][number]);
		} catch (err) {
			out.push({
				name,
				saved: false,
				size: 0,
				note: `[${name} was downloaded on the computer but could not be brought into this chat: ${errorText(err)}]`,
			});
		}
	}
	if (listed.length === 0 || !files) return out;
	const pull = (file: DownloadResult["files"][number]) =>
		pullFile(
			{
				async fileRead(req, signal) {
					const piece = await readJson(
						await call(
							files,
							"read_download",
							{ name: req.id, offset: req.offset, length: Math.min(req.length, FILE_CHUNK_BYTES) },
							{ signal: signal ?? deps.signal, timeoutMs: PIECE_TIMEOUT_MS }
						)
					);
					return {
						id: req.id,
						offset: typeof piece.offset === "number" ? piece.offset : -1,
						base64: typeof piece.base64 === "string" ? piece.base64 : "",
						eof: piece.eof === true,
					};
				},
			},
			file,
			deps.maxBytes ?? Number.MAX_SAFE_INTEGER,
			deps.signal
		);
	const saved = await save(
		listed,
		{
			conversationId: deps.conversationId,
			...(deps.token ? { token: deps.token } : {}),
			...(deps.emitFile ? { emitFile: deps.emitFile } : {}),
			...(deps.maxBytes !== undefined ? { maxBytes: deps.maxBytes } : {}),
			...(deps.signal ? { signal: deps.signal } : {}),
		},
		pull
	);
	return [...out, ...saved];
}

async function readJson(res: {
	text?: string;
	isError?: boolean;
}): Promise<Record<string, unknown>> {
	if (res.isError) throw new Error((res.text ?? "").slice(0, 300) || "the computer refused");
	try {
		const parsed: unknown = JSON.parse(res.text ?? "");
		if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
	} catch {
		/* falls through */
	}
	throw new Error("the computer answered in a form Cerea cannot read");
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message.slice(0, 300) : "it did not arrive";
}

const MIME_BY_EXT: Record<string, string> = {
	pdf: "application/pdf",
	csv: "text/csv",
	txt: "text/plain",
	json: "application/json",
	zip: "application/zip",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

function mimeOf(name: string): string {
	const ext = /\.([A-Za-z0-9]+)$/.exec(name)?.[1]?.toLowerCase() ?? "";
	return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

/** What the model reads after the result: one line per file. */
export function downloadNotes(files: BrowseFile[]): string {
	return files.map((f) => f.note).join("\n");
}
