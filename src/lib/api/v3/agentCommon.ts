/**
 * What the endpoints that act on one of the user's computers share: how they name it, and what
 * `agentRoute` (server) and a call to the computer can answer.
 */
import { z } from "zod";
import { CODE_ID_RE } from "#lib/codeContract.ts";
import type { ErrorCode } from "./problem.ts";

/** In the query of a GET or a DELETE (and of raw bytes), in the body otherwise. */
export const computerId = z
	.string()
	.min(1)
	.max(64)
	.describe("The computer, from `GET /computers`.");

/** A session, workspace or terminal of a computer's, in the pattern the old routes hold it to. */
export const codeId = z.string().regex(CODE_ID_RE);

/**
 * For the `errors` of every entry served by `agentRoute`. `conflict`: the computer must be
 * enrolled again, or the request does not fit what is on it now.
 */
export const COMPUTER_ERRORS = [
	"not_found",
	"computer_not_confirmed",
	"conflict",
] as const satisfies readonly ErrorCode[];

/**
 * And of one that asks the computer something. `computer_offline`: nothing was done.
 * `computer_did_not_answer`: it may have been done: look before trying again. A save or a commit
 * adds `file_changed` or `commit_failed`.
 */
export const COMPUTER_CALL_ERRORS = [
	...COMPUTER_ERRORS,
	"computer_offline",
	"computer_did_not_answer",
	"file_too_large",
	"refused_by_computer",
	"not_supported_by_computer",
	"upstream_error",
] as const satisfies readonly ErrorCode[];
