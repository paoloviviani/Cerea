/**
 * What the real-Euro-Office specs share (tests/office-editor-real.spec.ts, office-editor-live-real.spec.ts):
 * a conversation holding the small Word file of coeditor/test/fixtures.mjs as its own output.
 */
import { createHash } from "node:crypto";
import { GridFSBucket, ObjectId, type Db } from "mongodb";
import type { SeedConversationInput } from "./fixtures.ts";
import { docx } from "../coeditor/test/fixtures.mjs";

export const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const NAME = "report.docx";

export async function seedWordConversation(
	db: Db,
	seedConversation: (input?: SeedConversationInput) => Promise<ObjectId>
) {
	await db.collection("codeExecutionOutputs").deleteMany({});
	const conversationId = await seedConversation({
		title: "Quarterly report",
		messages: [
			{ from: "system", content: "" },
			{ from: "user", content: "make me a Word file" },
			{ from: "assistant", content: "Here is your file." },
		],
	});
	const bytes = docx();
	const sha256 = createHash("sha256").update(bytes).digest("hex");
	const bucket = new GridFSBucket(db, { bucketName: "codeOutputs" });
	const gridFsId = new ObjectId();
	await new Promise<void>((resolve, reject) => {
		const stream = bucket.openUploadStreamWithId(
			gridFsId,
			`${conversationId.toString()}-${sha256}`
		);
		stream.once("finish", () => resolve());
		stream.once("error", reject);
		stream.end(bytes);
	});
	await db.collection("codeExecutionOutputs").insertOne({
		_id: new ObjectId(),
		conversationId,
		sha256,
		name: NAME,
		mime: DOCX_MIME,
		size: bytes.byteLength,
		gridFsId,
		version: 1,
		tool: "doc_create",
		createdAt: new Date(),
	});
	await db.collection("conversations").updateOne(
		{ _id: conversationId },
		{
			$set: {
				"messages.2.updates": [
					{
						type: "codeExecution",
						subtype: "resolved",
						executionId: "e-1",
						outcome: { ok: true, stdout: "", stderr: "" },
						files: [{ name: NAME, size: bytes.byteLength, sha256 }],
					},
					{ type: "finalAnswer", text: "Here is your file.", interrupted: false },
				],
			},
		}
	);
	return conversationId;
}
