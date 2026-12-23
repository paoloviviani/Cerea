/**
 * One refusal, two answers: the old routes' `error()` with the status and sentence they always
 * gave, and the code `/api/v3` gives it.
 */
import { isHttpError } from "@sveltejs/kit";
import { describe, expect, it } from "vitest";
import { toProblem, problemResponse } from "#lib/server/api/v3/problem.ts";
import { OpError, type ErrorCode } from "#lib/types/machineProtocol.ts";
import { callOp } from "./errors.ts";

async function thrownBy(err: unknown): Promise<unknown> {
	return callOp(() => Promise.reject(err)).then(
		() => null,
		(thrown: unknown) => thrown
	);
}

describe("callOp", () => {
	it.each<[ErrorCode, number, string, number]>([
		["not_found", 404, "not_found", 404],
		["invalid", 400, "invalid_request", 400],
		["forbidden", 403, "refused_by_computer", 403],
		["unsupported", 404, "not_supported_by_computer", 409],
		["conflict", 409, "conflict", 409],
		["too_large", 413, "file_too_large", 413],
		["unavailable", 502, "upstream_error", 502],
		["backend", 502, "upstream_error", 502],
	])("%s: %i for the web, %s for an app", async (code, status, apiCode, apiStatus) => {
		const thrown = await thrownBy(new OpError(code, "Said."));
		expect(isHttpError(thrown, status) && thrown.body).toEqual({ message: "Said.", status });
		const problem = toProblem(thrown);
		expect([problem.code, problem.status, problem.message]).toEqual([apiCode, apiStatus, "Said."]);
	});

	it.each<[string, Record<string, unknown>, string, number]>([
		["never sent", { notConnected: true }, "computer_offline", 409],
		["sent, no answer", { linkLost: true }, "computer_did_not_answer", 504],
	])("unavailable, %s: 502 for the web, its own code for an app", async (_, details, code, at) => {
		const thrown = await thrownBy(new OpError("unavailable", "Said.", details));
		expect(isHttpError(thrown, 502) && thrown.body).toEqual({ message: "Said.", status: 502 });
		const problem = toProblem(thrown);
		expect([problem.code, problem.status, problem.details]).toEqual([code, at, undefined]);
	});

	it("says a file that is gone from the computer changed, with no revision", async () => {
		const gone = toProblem(await thrownBy(new OpError("conflict", "Changed.", { revision: null })));
		expect([gone.code, gone.details]).toEqual(["file_changed", { revision: null }]);
		expect(toProblem(await thrownBy(new OpError("conflict", "Busy.", {}))).code).toBe("conflict");
	});

	it("keeps what a client needs of a save conflict and a failed commit hook, and no more", async () => {
		const changed = toProblem(
			await thrownBy(new OpError("conflict", "Changed.", { revision: "r2", other: "x" }))
		);
		expect([changed.code, changed.details]).toEqual(["file_changed", { revision: "r2" }]);
		for (const [reason, sent] of [
			["timeout", "timeout"],
			[undefined, "failed"],
		]) {
			const hook = toProblem(
				await thrownBy(new OpError("backend", "Hook.", { output: "lint", reason }))
			);
			expect([hook.code, hook.status]).toEqual(["commit_failed", 409]);
			const body = await problemResponse(hook).json();
			expect(body.details).toEqual({ output: "lint", reason: sent });
		}
	});

	it("leaves anything else as it was thrown", async () => {
		const other = new Error("boom");
		expect(await thrownBy(other)).toBe(other);
	});
});
