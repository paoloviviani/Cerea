/** What a computer says of its files, as `/api/v3` sends it. */
import type {
	FileEntry,
	FilesFindResult,
	FilesGrepResult,
	FilesListResult,
	FilesReadResult,
	FilesStatusResult,
	GrepMatch,
} from "#lib/types/machineProtocol.ts";
import type {
	getWorkspaceFileContentEndpoint,
	getWorkspaceFileEndpoint,
	getWorkspaceFileStatusEndpoint,
	listWorkspaceFilesEndpoint,
	searchWorkspaceFilesEndpoint,
} from "#lib/api/v3/workspaceFiles.ts";
import type { z } from "zod";

type Entry = z.output<typeof getWorkspaceFileEndpoint.response>["entry"];
type Folder = z.output<typeof listWorkspaceFilesEndpoint.response>;
type Status = z.output<typeof getWorkspaceFileStatusEndpoint.response>;
type Content = z.output<typeof getWorkspaceFileContentEndpoint.response>;
type Search = z.output<typeof searchWorkspaceFilesEndpoint.response>;

/* Every wire field is sent, so that a new one fails `npm run check` until it is sent or named. */
type AssertNever<T extends never> = T;
type Unmapped<Wire, Sent> = Exclude<keyof Wire, keyof Sent>;
export type FileEntryIsMapped = AssertNever<Unmapped<FileEntry, Entry>>;
export type SymlinkIsMapped = AssertNever<
	Unmapped<NonNullable<FileEntry["symlink"]>, NonNullable<Entry["symlink"]>>
>;
export type FolderIsMapped = AssertNever<Unmapped<FilesListResult, Folder>>;
export type StatusIsMapped = AssertNever<Unmapped<FilesStatusResult, Status>>;
export type StatusEntryIsMapped = AssertNever<
	Unmapped<FilesStatusResult["entries"][number], Status["entries"][number]>
>;
export type ContentIsMapped = AssertNever<Unmapped<FilesReadResult, Content>>;
export type NamesAreMapped = AssertNever<Unmapped<FilesFindResult, Search>>;
export type LinesAreMapped = AssertNever<Unmapped<FilesGrepResult, Search>>;
export type LineIsMapped = AssertNever<Unmapped<GrepMatch, NonNullable<Search["matches"]>[number]>>;

export function toEntry(e: FileEntry): Entry {
	return {
		name: e.name,
		path: e.path,
		type: e.type,
		size: e.size,
		mtime: e.mtime,
		revision: e.revision,
		hidden: e.hidden,
		ignored: e.ignored,
		redacted: e.redacted,
		symlink: e.symlink && {
			target: e.symlink.target,
			escapes: e.symlink.escapes,
			dangling: e.symlink.dangling,
		},
	};
}

export const toFolder = (r: FilesListResult): Folder => ({
	path: r.path,
	entries: r.entries.map(toEntry),
	truncated: r.truncated,
});

export const toStatus = (r: FilesStatusResult): Status => ({
	isGitRepo: r.isGitRepo,
	branch: r.branch,
	head: r.head,
	entries: r.entries.map(({ path, x, y, origPath }) => ({ path, x, y, origPath })),
	truncated: r.truncated,
});

export const toContent = (r: FilesReadResult): Content => ({
	path: r.path,
	revision: r.revision,
	size: r.size,
	offset: r.offset,
	length: r.length,
	eof: r.eof,
	kind: r.kind,
	mime: r.mime,
	encoding: r.encoding,
	content: r.content,
});

export const namesFound = (r: FilesFindResult): Search => ({
	paths: r.paths,
	truncated: r.truncated,
});

export const linesFound = (r: FilesGrepResult): Search => ({
	matches: r.matches.map(({ path, line, column, text }) => ({ path, line, column, text })),
	truncated: r.truncated,
	engine: r.engine,
});
