/**
 * What /mnt/data holds, run after run, of an attachment the user saved a version of from their own
 * app: the stored files and versions are real, the sandbox manager is in memory.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import { createHash } from "node:crypto";
import { collections, ready } from "#lib/server/database.ts";
import {
	deleteConversationDeliverables,
	storeDeliverable,
	sweepExpiredDeliverables,
	withholdDeliverable,
} from "#lib/server/execution/deliverables.ts";
import { storeUserVersion } from "#lib/server/execution/userVersion.ts";
import { preprocessMessages } from "#lib/server/endpoints/preprocessMessages.ts";
import { APP_EDIT_TOOL, APP_SAVED } from "#lib/utils/appEditTool.ts";
import type { Message } from "#lib/types/Message.ts";
import { listFileVersions } from "#lib/server/textGeneration/builtinTools/conversationFiles.ts";
import { buildOutcome } from "./serverBackend";
import { attachmentsToStage } from "./sandboxStage";
import { SandboxSessions, type SandboxApi } from "./sandboxSessions";

const created: ObjectId[] = [];

beforeAll(async () => {
	await ready;
});
afterEach(async () => {
	await deleteConversationDeliverables(created);
	await collections.conversations.deleteMany({ _id: { $in: created } });
	created.length = 0;
});

const shaOf = (text: string) => createHash("sha256").update(text).digest("hex");
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

/** A manager in memory; `writes` is what the next run leaves in the sandbox. */
function sandbox() {
	const files = new Map<string, Uint8Array>();
	let writes: Array<[string, string]> = [];
	let failingRemovals = 0;
	let leases = 0;
	const done = (stdout: string, code = 0) => ({
		exit_code: code,
		stdout,
		stderr: "",
		truncated: false,
		timed_out: false,
	});
	const api = {
		lease: vi.fn(async () => {
			files.clear(); // a new sandbox is empty
			return { id: `lease-${++leases}`, kind: "exec", owner: "u", state: "ready" };
		}),
		status: async () => ({ id: "lease", kind: "exec", owner: "u", state: "ready" }),
		release: vi.fn(async () => undefined),
		putFile: vi.fn(async (_id: string, path: string, data: Uint8Array) => {
			files.set(path, data);
		}),
		getFile: async (_id: string, path: string) => files.get(path) as Uint8Array,
		exec: vi.fn(async (_id: string, req: { cmd?: string[] }) => {
			if (req.cmd?.[0] === "rm") {
				if (failingRemovals > 0) {
					failingRemovals -= 1;
					return done("", 1);
				}
				files.delete(String(req.cmd.at(-1)).replace("/workspace/", ""));
			}
			if (req.cmd?.[0] !== "python") return done("");
			const outputs = writes.filter(([path]) => path.startsWith("output/"));
			for (const [path, text] of writes) files.set(path, Buffer.from(text));
			writes = [];
			return done(
				JSON.stringify({
					ok: true,
					stdout: "",
					stderr: "",
					files: outputs.map(([path, text]) => ({ path: `/mnt/${path}`, size: text.length })),
				})
			);
		}),
	};
	return {
		api,
		sessions: new SandboxSessions(api as unknown as SandboxApi),
		write: (next: Array<[string, string]>) => (writes = next),
		failRemovals: (times: number) => (failingRemovals = times),
		read: (name: string) => {
			const bytes = files.get(`data/${name}`);
			return bytes && Buffer.from(bytes).toString();
		},
	};
}

/** A chat with one attached file, and what a turn's runs and an app's saves do to it. */
async function chat(name = "data.csv", text?: string) {
	const conversationId = new ObjectId();
	created.push(conversationId);
	const put = async (content: string) => {
		const sha256 = shaOf(content);
		await collections.blobStore.put(
			"files",
			{
				filename: `${conversationId}-${sha256}`,
				metadata: { conversation: conversationId.toString(), mime: "text/csv" },
			},
			Buffer.from(content)
		);
		return sha256;
	};
	const file = {
		type: "hash" as const,
		name,
		value: await put("old"),
		mime: "text/csv",
		...(text ? { extracted: { value: await put(text), pages: 1 } } : {}),
	};
	const messages: Message[] = [
		{
			id: "m1",
			from: "user" as const,
			content: "",
			createdAt: new Date(Date.now() - 60_000),
			files: [file],
		},
		// A reply whose writes to one name are one version.
		{ id: "m3", from: "assistant" as const, content: "", oneVersionPerTurn: true },
	];
	await collections.conversations.insertOne({
		_id: conversationId,
		title: "t",
		model: "m",
		messages,
		createdAt: new Date(),
		updatedAt: new Date(),
		sessionId: "s",
	} as never);
	const box = sandbox();
	let saves = 0;
	const save = async (content: string) => {
		await tick();
		const saved = await storeUserVersion({
			conversationId,
			name,
			mime: "text/csv",
			bytes: Buffer.from(content),
			baseSha: "0".repeat(64),
			tool: APP_EDIT_TOOL,
			summary: "saved",
			messageId: "m1",
			rowFields: {},
			appSave: { key: `k${saves++}`, upload: "u" },
		});
		if (!saved.ok) throw new Error("store failed");
	};
	/** One run; `code` is what it writes over the file, stored as the backend stores an output. */
	const run = async (code?: string, messageId = "m2") => {
		if (code) {
			box.write([
				[`output/${name}`, code],
				[`data/${name}`, code],
			]);
		}
		const result = await box.sessions.run({
			conversationId: conversationId.toString(),
			owner: "u",
			code: "1",
			timeoutSeconds: 10,
			figuresSource: "",
			files: await attachmentsToStage(conversationId),
		});
		await tick();
		await buildOutcome(
			{ store: storeDeliverable },
			{ call: { conversationId, messageId } } as never,
			result
		);
	};
	/** The stored version that is current, by its hash. */
	const current = async () => {
		const listing = await listFileVersions(conversationId, name, undefined, true);
		return listing?.versions.find((v) => v.current)?.sha256;
	};
	/** The retention sweep, after every row an app saved has aged past it. */
	const expireSaves = async () => {
		const old = new Date(Date.now() - 40 * 24 * 3600_000);
		await collections.codeExecutionOutputs.updateMany(
			{ conversationId, ...APP_SAVED },
			{ $set: { createdAt: old, latestAt: old } }
		);
		expect(await sweepExpiredDeliverables(Date.now(), 30)).toBeGreaterThan(0);
	};
	return {
		...box,
		conversationId,
		messages,
		save,
		run,
		current,
		expireSaves,
		held: () => box.read(name),
	};
}

describe("an attachment an app saved, over several runs", () => {
	it("keeps what code wrote after the save", async () => {
		const { save, run, held } = await chat();
		await save("second");
		await run("third");

		await run();
		expect(held()).toBe("third");
		// A sandbox that starts over is filled from the store.
		const staged = await attachmentsToStage(created[0]);
		expect(staged.map((f) => f.identity)).toEqual([`output:${shaOf("third")}`]);
	});

	it("takes the app's bytes again when it saves them over what code wrote", async () => {
		const { save, run, held } = await chat();
		await save("second");
		await run("third");
		await save("second");

		await run();
		expect(held()).toBe("second");
	});

	it("does not send again what the run itself wrote", async () => {
		const { save, run, api } = await chat();
		await save("second");
		await run("third");
		const sent = api.putFile.mock.calls.length;

		await run();
		expect(api.putFile.mock.calls.length).toBe(sent);
	});

	it("does not fall back to the attachment when a save is withheld", async () => {
		const { conversationId, save, run, held } = await chat();
		await run();
		expect(held()).toBe("old");

		await save("secret");
		await withholdDeliverable(conversationId, shaOf("secret"), { rule: "r" });
		await run();
		expect(held()).toBeUndefined();
	});

	it("changes nothing in a chat with no app save", async () => {
		const { run, held, api } = await chat();
		await run();
		await run("third");
		const sent = api.putFile.mock.calls.length;

		await run();
		expect(api.putFile.mock.calls.length).toBe(sent);
		expect(sent).toBe(1);
		// The folder is left as the code left it.
		expect(held()).toBe("third");
	});

	it("tells the model the paths of what is staged: no extracted text for a saved version", async () => {
		const { conversationId, messages, save } = await chat("report.csv", "the old text");
		const mount = async () => {
			const [message] = await preprocessMessages(
				messages,
				conversationId,
				false,
				messages,
				undefined,
				{}
			);
			const [file] = message.files ?? [];
			return [file.mountName, file.mountTextName];
		};
		expect(await mount()).toEqual(["report.csv", "report.csv.md"]);

		await save("second");
		expect(await mount()).toEqual(["report.csv", undefined]);
	});
});

const identities = async (conversationId: ObjectId) =>
	(await attachmentsToStage(conversationId)).map((f) => f.identity);

describe("a name an app has saved, once the saved row is gone", () => {
	it("still holds what code wrote after the save", async () => {
		const { conversationId, save, run, expireSaves } = await chat();
		await save("second");
		await run("third");
		await expireSaves();

		expect(await identities(conversationId)).toEqual([`output:${shaOf("third")}`]);
	});

	it("still holds an earlier version that code made current again", async () => {
		const { conversationId, save, run, expireSaves } = await chat();
		await run("first");
		await save("second");
		await run("first");
		await expireSaves();

		expect(await identities(conversationId)).toEqual([`output:${shaOf("first")}`]);
	});
});

describe("bytes an earlier version already has", () => {
	it("make that version current when code writes them", async () => {
		const { run, current } = await chat();
		await run("first");
		await run("second");
		await run("first");

		expect(await current()).toBe(shaOf("first"));
	});

	it("do so when a reply is back at them after writing others", async () => {
		const { save, run, current, held } = await chat();
		await run("first");
		await save("second");
		await run("third", "m3");
		await run("first", "m3");

		expect(await current()).toBe(shaOf("first"));
		await run();
		expect(held()).toBe("first");
	});
});

describe("a staged file whose replacement cannot be had", () => {
	/** The sandbox holds "second"; the files of the next run name a version that is then withheld. */
	async function replaced() {
		const made = await chat();
		await made.save("second");
		await made.run();
		await made.save("third");
		const files = await attachmentsToStage(made.conversationId);
		await withholdDeliverable(made.conversationId, shaOf("third"), { rule: "r" });
		const next = () =>
			made.sessions.run({
				conversationId: made.conversationId.toString(),
				owner: "u",
				code: "1",
				timeoutSeconds: 10,
				figuresSource: "",
				files,
			});
		expect(made.held()).toBe("second");
		return { ...made, next };
	}

	it("is removed", async () => {
		const { next, held, api } = await replaced();
		await next();
		expect(held()).toBeUndefined();
		expect(api.lease).toHaveBeenCalledTimes(1);
	});

	it("is removed at the second try", async () => {
		const { next, held, api, failRemovals } = await replaced();
		failRemovals(1);
		await next();
		expect(held()).toBeUndefined();
		expect(api.lease).toHaveBeenCalledTimes(1);
	});

	it("is left in no sandbox that runs code when it cannot be removed", async () => {
		const { next, held, api, failRemovals } = await replaced();
		const before = api.exec.mock.calls.length;
		failRemovals(2);
		const result = await next();

		expect(api.release).toHaveBeenCalledWith("lease-1", "u");
		expect(held()).toBeUndefined();
		expect(result.notice).toBeDefined();
		const ran = api.exec.mock.calls.slice(before).filter((c) => c[1].cmd?.[0] === "python");
		expect(ran.map((c) => c[0])).toEqual(["lease-2"]);
	});

	it("keeps the entry of an unwanted file until its removal succeeds", async () => {
		const { conversationId, save, run, held, failRemovals, sessions, api } = await chat();
		await save("second");
		await run();
		await withholdDeliverable(conversationId, shaOf("second"), { rule: "r" });
		failRemovals(2);
		await sessions.prepare({
			conversationId: conversationId.toString(),
			owner: "u",
			code: "1",
			timeoutSeconds: 10,
			figuresSource: "",
			files: await attachmentsToStage(conversationId),
		});

		expect(api.release).toHaveBeenCalledWith("lease-1", "u");
		expect(held()).toBeUndefined();
	});

	it("is removed when a run's output could not be put in its place", async () => {
		const { conversationId, save, run, held, api } = await chat();
		await save("second");
		await run();
		api.putFile.mockRejectedValueOnce(new Error("manager busy"));
		await run("third");
		await withholdDeliverable(conversationId, shaOf("third"), { rule: "r" });
		await withholdDeliverable(conversationId, shaOf("second"), { rule: "r" });

		await run();
		expect(held()).toBeUndefined();
	});
});

describe("a version kept beside the file", () => {
	it("never stands in for a withheld current version", async () => {
		const { conversationId, save } = await chat();
		await save("first");
		await tick();
		await storeDeliverable({
			conversationId,
			name: "data.csv",
			mime: "text/csv",
			bytes: Buffer.from("beside"),
			author: "user",
			rowFields: { sideVersion: true },
		});
		await save("secret");
		await withholdDeliverable(conversationId, shaOf("secret"), { rule: "r" });

		expect(await identities(conversationId)).toEqual([`output:${shaOf("first")}`]);
	});
});

describe("a chat with no file", () => {
	it("is not asked what a sandbox holds", async () => {
		const read = vi.spyOn(collections.conversations, "findOne");
		const messages: Message[] = [{ id: "m1", from: "user", content: "q" }];
		await preprocessMessages(messages, new ObjectId(), false, messages, undefined, {});

		expect(read).not.toHaveBeenCalled();
		read.mockRestore();
	});
});
