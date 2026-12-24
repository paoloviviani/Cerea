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
	withholdDeliverable,
} from "#lib/server/execution/deliverables.ts";
import { storeUserVersion } from "#lib/server/execution/userVersion.ts";
import { preprocessMessages } from "#lib/server/endpoints/preprocessMessages.ts";
import { APP_EDIT_TOOL } from "#lib/utils/appEditTool.ts";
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
	const done = (stdout: string) => ({
		exit_code: 0,
		stdout,
		stderr: "",
		truncated: false,
		timed_out: false,
	});
	const api = {
		lease: async () => ({ id: "lease", kind: "exec", owner: "u", state: "ready" }),
		status: async () => ({ id: "lease", kind: "exec", owner: "u", state: "ready" }),
		release: async () => undefined,
		putFile: vi.fn(async (_id: string, path: string, data: Uint8Array) => {
			files.set(path, data);
		}),
		getFile: async (_id: string, path: string) => files.get(path) as Uint8Array,
		exec: async (_id: string, req: { cmd?: string[] }) => {
			if (req.cmd?.[0] === "rm") files.delete(String(req.cmd.at(-1)).replace("/workspace/", ""));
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
		},
	};
	return {
		api,
		sessions: new SandboxSessions(api as unknown as SandboxApi),
		write: (next: Array<[string, string]>) => (writes = next),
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
	const messages = [
		{
			id: "m1",
			from: "user" as const,
			content: "",
			createdAt: new Date(Date.now() - 60_000),
			files: [file],
		},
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
	const run = async (code?: string) => {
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
		for (const output of result.outputs) {
			await tick();
			await storeDeliverable({
				conversationId,
				name: output.name,
				mime: "text/csv",
				bytes: Buffer.from(output.bytes),
				tool: "execute_code",
				messageId: "m2",
			});
		}
	};
	return { ...box, conversationId, messages, save, run, held: () => box.read(name) };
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
