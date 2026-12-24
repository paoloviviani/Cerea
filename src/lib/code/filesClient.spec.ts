import { afterEach, describe, expect, it, vi } from "vitest";
import {
	FileConflictError,
	deleteWorkspaceFile,
	findWorkspaceFiles,
	grepWorkspaceFiles,
	readWorkspaceFile,
	uploadWorkspaceFile,
	workspaceFileDownloadUrl,
	workspaceFileRawUrl,
	workspaceFileZipUrl,
	workspaceFilesEventsUrl,
	writeWorkspaceFile,
} from "#lib/code/files.ts";
import { CodeApiError } from "#lib/code/client.ts";
import { UPLOAD_CHUNK_BYTES } from "#lib/constants/transfer.ts";
import { answers, problem, stubFetch } from "#lib/code/__tests__/fetch.ts";

afterEach(() => vi.unstubAllGlobals());

const entry = { name: "a", path: "a", type: "file", size: 1 };
const failure = async (promise: Promise<unknown>) =>
	(await promise.catch((e: unknown) => e)) as CodeApiError & { revision?: string | null };
const none = () => new Response(null, { status: 204 });

describe("files over /api/v3", () => {
	it("saves against the revision read, and a conflict carries the one on disk", async () => {
		const calls = stubFetch(
			answers({ entry }),
			problem(409, "file_changed", "changed", { details: { revision: "r2" } }),
			problem(409, "file_changed", "gone", { details: { revision: null } }),
			problem(409, "conflict", "the file exists")
		);
		await writeWorkspaceFile("d", "w", "a", "x", "r1");
		expect(calls[0]).toMatchObject({
			method: "PUT",
			url: "/api/v3/workspaces/files/content",
			body: { computerId: "d", workspaceId: "w", path: "a", content: "x", baseRevision: "r1" },
		});
		for (const [message, revision] of [
			["changed", "r2"],
			["gone", null],
			["the file exists", null],
		]) {
			const err = await failure(writeWorkspaceFile("d", "w", "a", "x", "r1"));
			expect(err).toBeInstanceOf(FileConflictError);
			expect([err.message, err.revision]).toEqual([message, revision]);
		}
	});

	it("keeps the statuses the panel reads, and the computer's sentence", async () => {
		stubFetch(
			problem(413, "file_too_large", "too large: 8 MB"),
			problem(404, "not_found", "no such file"),
			problem(409, "computer_offline", "the computer is offline"),
			problem(504, "computer_did_not_answer", "the computer did not answer")
		);
		expect((await failure(readWorkspaceFile("d", "w", "a"))).status).toBe(413);
		expect((await failure(readWorkspaceFile("d", "w", "a"))).status).toBe(404);
		// Neither is a conflict, so neither offers to overwrite.
		for (const message of ["the computer is offline", "the computer did not answer"]) {
			const err = await failure(writeWorkspaceFile("d", "w", "a", "x", "r1"));
			expect(err).not.toBeInstanceOf(FileConflictError);
			expect(err.message).toBe(message);
		}
	});

	it("deletes against the revision read", async () => {
		const calls = stubFetch(none(), problem(409, "file_changed", "changed"));
		await deleteWorkspaceFile("d", "w", "a", "r1");
		expect(calls[0]).toMatchObject({
			method: "DELETE",
			url: "/api/v3/workspaces/files/content?computerId=d&workspaceId=w&path=a&baseRevision=r1",
		});
		const err = await failure(deleteWorkspaceFile("d", "w", "a", "r1"));
		expect(err).toBeInstanceOf(FileConflictError);
		expect(err.message).toBe("The file changed on disk.");
	});

	it("searches names and contents, and words an input off the contract as before", async () => {
		const calls = stubFetch(
			answers({ paths: ["a"], truncated: false }),
			answers({ matches: [], truncated: false, engine: "rg" }),
			problem(400, "invalid_request", "The request does not match.", { fields: ["query.glob"] })
		);
		expect(await findWorkspaceFiles("d", "w", "a")).toEqual({ paths: ["a"], truncated: false });
		await grepWorkspaceFiles("d", "w", "a", { regex: true, caseSensitive: true, glob: "*.ts" });
		expect(calls[1].url).toBe(
			"/api/v3/workspaces/files/search?computerId=d&workspaceId=w&in=contents&q=a&regex=true&caseSensitive=true&glob=*.ts"
		);
		const err = await failure(grepWorkspaceFiles("d", "w", "a", { glob: "x".repeat(2000) }));
		expect(err.message).toBe("That glob is too long.");
	});

	it("builds the addresses used by links, pictures and the file stream", () => {
		const at = "/api/v3/workspaces/files/download?computerId=d&workspaceId=w&path=a+b.png";
		expect(workspaceFileDownloadUrl("d", "w", "a b.png")).toBe(`${at}&as=file`);
		expect(workspaceFileRawUrl("d", "w", "a b.png")).toBe(`${at}&as=image`);
		expect(workspaceFileZipUrl("d", "w", "a b.png")).toBe(`${at}&as=zip`);
		expect(workspaceFilesEventsUrl("d", "w", [".", "src"])).toBe(
			"/api/v3/workspaces/files/events?computerId=d&workspaceId=w&path=.&path=src"
		);
	});
});

describe("an upload over /api/v3", () => {
	const file = new File([new Uint8Array(UPLOAD_CHUNK_BYTES + 2)], "big");

	it("sends the pieces in order, with progress, and finishes", async () => {
		const calls = stubFetch(answers({ uploadId: "u" }, 201), none(), none(), answers({ entry }));
		const progress: number[] = [];
		await uploadWorkspaceFile("d", "w", ".", "big", file, {
			onProgress: (sent) => progress.push(sent),
		});
		expect(progress).toEqual([0, UPLOAD_CHUNK_BYTES, file.size]);
		expect(calls.map((c) => [c.method, c.url])).toEqual([
			["POST", "/api/v3/workspaces/uploads"],
			["PATCH", "/api/v3/workspaces/uploads?computerId=d&workspaceId=w&uploadId=u&offset=0"],
			[
				"PATCH",
				`/api/v3/workspaces/uploads?computerId=d&workspaceId=w&uploadId=u&offset=${UPLOAD_CHUNK_BYTES}`,
			],
			["POST", "/api/v3/workspaces/uploads/finish"],
		]);
		expect((calls[2].body as Blob).size).toBe(2);
	});

	it("reports an existing file as a conflict, at the start or at the finish", async () => {
		const exists = () => problem(409, "file_changed", "exists", { details: { revision: "r" } });
		stubFetch(exists(), answers({ uploadId: "u" }, 201), none(), none(), exists(), none());
		for (let i = 0; i < 2; i++) {
			const err = await failure(uploadWorkspaceFile("d", "w", ".", "big", file));
			expect(err).toBeInstanceOf(FileConflictError);
			expect(err.message).toBe("The file already exists.");
		}
	});

	it("does not call a refused piece an existing file", async () => {
		stubFetch(
			answers({ uploadId: "u" }, 201),
			problem(409, "conflict", "The upload is being finished."),
			none()
		);
		const err = await failure(uploadWorkspaceFile("d", "w", ".", "big", file));
		expect(err).not.toBeInstanceOf(FileConflictError);
		expect(err.message).toBe("The upload is being finished.");
	});

	it("drops the partial file when a piece is refused", async () => {
		const calls = stubFetch(
			answers({ uploadId: "u" }, 201),
			problem(409, "computer_offline", "the computer is offline"),
			none()
		);
		const err = await failure(uploadWorkspaceFile("d", "w", ".", "big", file));
		expect(err.message).toBe("the computer is offline");
		expect(calls[2]).toMatchObject({
			method: "DELETE",
			url: "/api/v3/workspaces/uploads?computerId=d&workspaceId=w&uploadId=u",
		});
	});
});
