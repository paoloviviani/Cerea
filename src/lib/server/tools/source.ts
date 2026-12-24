/** What the two file tools run on, and what a run answers, for both of their routes. */
import type { OwnerKey } from "#lib/types/OwnerKey.ts";
import type { ToolRun, ToolRunKind } from "#lib/types/ToolRun.ts";
import { getToolRun, readToolRunFile } from "./runs.ts";

export interface ToolSource {
	/** The history entry run again; null for a new file. */
	run: ToolRun | null;
	bytes: Uint8Array;
	name: string;
}

export type RunOutcome =
	| { ok: true; value: Record<string, unknown> }
	| {
			ok: false;
			status: number;
			error: string;
			kind: string;
			withheld?: unknown;
			/** `error` quotes the gateway or provider: only the web's old route may show it. */
			gatewayText?: boolean;
			/** A refusal of what was asked, naming the input. */
			field?: string;
	  };

export const refused = (
	status: number,
	error: string,
	kind: string,
	field: string
): RunOutcome => ({ ok: false, status, error, kind, field });

export const GONE_ENTRY = "That entry no longer exists. Choose the file again.";

/** A history entry of this user with its stored file, or null. */
export async function storedSource(
	userId: OwnerKey,
	runId: string,
	tool: ToolRunKind
): Promise<ToolSource | null> {
	const run = await getToolRun(userId, runId, tool);
	const stored = run ? await readToolRunFile(run) : null;
	// A `Buffer` is bytes already: a copy would hold the file twice.
	return run && stored ? { run, bytes: stored, name: run.name } : null;
}
