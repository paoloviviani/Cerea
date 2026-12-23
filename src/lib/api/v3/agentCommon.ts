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

/** For the `errors` of every entry served by `agentRoute`. */
export const COMPUTER_ERRORS = [
	"not_found",
	"computer_not_confirmed",
] as const satisfies readonly ErrorCode[];

/** And of one that asks the computer something. */
export const COMPUTER_CALL_ERRORS = [
	...COMPUTER_ERRORS,
	"computer_offline",
	"refused_by_computer",
	"not_supported_by_computer",
	"upstream_error",
] as const satisfies readonly ErrorCode[];
