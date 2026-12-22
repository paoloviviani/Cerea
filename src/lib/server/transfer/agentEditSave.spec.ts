/* eslint-disable @typescript-eslint/no-non-null-assertion -- specs assert presence first */
/** saveAgentEdit: the registry's failure after a landed write, and files whose line endings mix. */
import { createHash } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

import { collections, ready } from "#lib/server/database.ts";
import { cleanupTestData } from "#lib/server/api/__tests__/testHelpers.ts";
import { putContentBlob } from "#lib/server/blobs/contentAddressed.ts";
import { removeBlobs } from "#lib/server/blobs/testing.ts";

const failing = vi.hoisted(() => ({ after: false, before: false }));
vi.mock("./fileRegistry", async (orig) => {
	const real = await orig<typeof import("./fileRegistry")>();
	return {
		...real,
		registerVersion: async (...args: Parameters<typeof real.registerVersion>) => {
			if (failing.before) throw new Error("registry down");
			const out = await real.registerVersion(...args);
			if (failing.after) throw new Error("connection lost after the write");
			return out;
		},
	};
});

import type { TransferGate } from "./agentFiles";
import { saveAgentEdit } from "./agentArtifacts";
import { registerVersion } from "./fileRegistry";

const gate: TransferGate = {
	fileWriteEnabled: () => true,
	capabilities: () => ({ fileTransfer: true, fileWrite: true }),
};
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const scope = { kind: "agentSession" as const, deviceId: "d1", sessionId: "s1" };

beforeAll(async () => {
	await ready;
	await collections.blobStore.ensureIndexes();
});
afterEach(async () => {
	failing.after = false;
	failing.before = false;
	await removeBlobs();
	await Promise.all([
		collections.fileRegistry.deleteMany({}),
		collections.fileScopeUsage.deleteMany({}),
		collections.transferTickets.deleteMany({}),
	]);
	await cleanupTestData();
});

const machine = () => ({
	filesPull: async (args: { sha256: string; size: number }) => ({
		sha256: args.sha256,
		size: args.size,
		entry: { revision: "r2" } as never,
	}),
});

async function seed(path: string, text: string) {
	const userId = new ObjectId();
	const bytes = Buffer.from(text);
	await putContentBlob(collections.blobStore, userId, bytes);
	const { file } = await registerVersion({
		userId,
		scope,
		path,
		provenance: { kind: "machine", deviceId: "d1", sessionId: "s1", workspaceId: "w1", path },
		version: {
			sha256: sha(bytes),
			size: bytes.length,
			mime: "text/markdown",
			author: "agent",
			at: new Date(),
			revision: "r1",
		},
	});
	return { userId, file, baseSha256: sha(bytes) };
}

describe("saveAgentEdit", () => {
	it("is saved when the registry fails after taking the version", async () => {
		const s = await seed("a.md", "one\ntwo\n");
		failing.after = true;
		const out = await saveAgentEdit(
			machine(),
			{
				userId: s.userId,
				fileId: s.file._id,
				baseSha256: s.baseSha256,
				content: "one\n2\n",
				session: "x",
			},
			gate
		);
		expect(out).toMatchObject({ saved: true });
		// the reservation is kept: the copy exists
		expect(await collections.fileScopeUsage.countDocuments({ userId: s.userId })).toBe(1);
	});

	it("is not_recorded when the registry failed and has no such version", async () => {
		const s = await seed("a.md", "one\ntwo\n");
		failing.before = true;
		const out = await saveAgentEdit(
			machine(),
			{
				userId: s.userId,
				fileId: s.file._id,
				baseSha256: s.baseSha256,
				content: "one\n2\n",
				session: "x",
			},
			gate
		);
		expect(out).toMatchObject({ saved: false, reason: "not_recorded" });
	});

	it("refuses a Markdown file that mixes line endings", async () => {
		const s = await seed("a.md", "one\r\ntwo\nthree\r\n");
		const out = await saveAgentEdit(
			machine(),
			{
				userId: s.userId,
				fileId: s.file._id,
				baseSha256: s.baseSha256,
				content: "x\n",
				session: "x",
			},
			gate
		);
		expect(out).toEqual({ saved: false, reason: "unsupported" });
	});
});
