/**
 * Parameter matchers (`[id=codeId]` in a route's directory name). The code panel's routes take
 * the ids a machine issues: a value of any other shape makes the route not match, so the request
 * falls through to `code/[...path]` and is refused as a path the panel does not offer, as the
 * allowlist's regular expressions always did. The matcher sees the decoded segment.
 */
import { defineParams } from "@sveltejs/kit/params";
import { isCodeId, isSha256 } from "#lib/codeContract.ts";

export const params = defineParams({
	codeId: (value) => (isCodeId(value) ? value : undefined),
	sha256: (value) => (isSha256(value) ? value : undefined),
});
