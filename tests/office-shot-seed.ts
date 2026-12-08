/**
 * Seeding for the docs screenshots of the Office editor (scripts/docs-screenshots/office.spec.ts): a
 * conversation of a signed-in user with one Word file the real editor can open. It lives here, not
 * under scripts/, because it writes the file's bytes to GridFS the way the e2e fixtures do (the
 * blob-store seam spec only allows that under tests/).
 */
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { GridFSBucket, ObjectId, type Db } from "mongodb";

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const NAME = "Spring update.docx";

export async function seedOffice(db: Db, userId: ObjectId, prompt: string, answer: string) {
	await db.collection("codeExecutionOutputs").deleteMany({});
	const id = new ObjectId();
	const now = new Date();
	const mk = (
		from: string,
		content: string,
		extra: Record<string, unknown> = {},
		ancestors: string[] = [],
		children: string[] = []
	) => ({ id: "", from, content, ancestors, children, createdAt: now, updatedAt: now, ...extra });
	const ids = ["a1a1a1a1", "b2b2b2b2", "c3c3c3c3"].map((s) => `${s}-0000-4000-8000-000000000000`);
	const bytes = readFileSync(
		new URL("../scripts/docs-screenshots/sample-update.docx", import.meta.url)
	);
	const sha256 = createHash("sha256").update(bytes).digest("hex");
	const bucket = new GridFSBucket(db, { bucketName: "codeOutputs" });
	const gridFsId = new ObjectId();
	await new Promise<void>((resolve, reject) => {
		const stream = bucket.openUploadStreamWithId(gridFsId, `${id.toString()}-${sha256}`);
		stream.once("finish", () => resolve());
		stream.once("error", reject);
		stream.end(bytes);
	});
	const messages = [
		{ ...mk("system", ""), id: ids[0], children: [ids[1]] },
		{ ...mk("user", prompt), id: ids[1], ancestors: [ids[0]], children: [ids[2]] },
		{
			...mk("assistant", answer),
			id: ids[2],
			ancestors: [ids[0], ids[1]],
			updates: [
				{
					type: "codeExecution",
					subtype: "resolved",
					executionId: "e-1",
					outcome: { ok: true, stdout: "", stderr: "" },
					files: [{ name: NAME, size: bytes.byteLength, sha256 }],
				},
				{ type: "finalAnswer", text: answer, interrupted: false },
			],
		},
	];
	await db.collection("conversations").insertOne({
		_id: id,
		userId,
		model: "test-org/test-model",
		title: "Spring update for the trustees",
		rootMessageId: ids[0],
		messages,
		createdAt: now,
		updatedAt: now,
	} as never);
	await db.collection("codeExecutionOutputs").insertOne({
		_id: new ObjectId(),
		conversationId: id,
		sha256,
		name: NAME,
		mime: DOCX_MIME,
		size: bytes.byteLength,
		gridFsId,
		version: 1,
		tool: "doc_create",
		createdAt: now,
	});
	return id;
}
