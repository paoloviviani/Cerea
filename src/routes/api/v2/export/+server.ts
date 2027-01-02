import { ownerFilterValue, writeOwnerKey } from "#lib/server/identity/personKey.ts";
import { error, type RequestHandler } from "@sveltejs/kit";
import { collections } from "#lib/server/database.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { Readable } from "node:stream";
import yazl from "yazl";
import type { ObjectId } from "mongodb";
import { downloadFile } from "#lib/server/files/downloadFile.ts";
import mimeTypes from "mime-types";
import { logger } from "#lib/server/logger.ts";
import { stripRedactionValues } from "#lib/server/turnStats.ts";
import { listOwnShares } from "#lib/server/sharing/shares.ts";
import { appConfig } from "#lib/server/appConfig.ts";

/** `sub-agents.json`, piece by piece. A failure is said in the file, which stays valid JSON. */
async function* subAgentTranscripts(locals: App.Locals): AsyncGenerator<Buffer> {
	yield Buffer.from("[");
	let separator = "\n";
	try {
		const chats = await collections.conversations
			.find(ownerCondition(locals))
			.project<{ _id: ObjectId }>({ _id: 1 })
			.toArray();
		const cursor = collections.subAgentTranscripts
			.find({ conversationId: { $in: chats.map((chat) => chat._id) } })
			.project({ _id: 0 })
			.batchSize(10);
		for await (const transcript of cursor) {
			yield Buffer.from(`${separator}${JSON.stringify(transcript, null, 2)}`);
			separator = ",\n";
		}
	} catch (err) {
		logger.warn({ err }, "export_sub_agents_failed");
		const note = "This list is incomplete: the sub-agent transcripts could not all be read.";
		yield Buffer.from(`${separator}${JSON.stringify({ note })}`);
	}
	yield Buffer.from("\n]\n");
}

export const GET: RequestHandler = async ({ locals }) => {
	if (!locals.user) {
		error(401, "Not logged in");
	}

	if (!locals.isAdmin) {
		error(403, "Not admin");
	}

	if (!appConfig.ENABLE_DATA_EXPORT) {
		error(403, "Data export is not enabled");
	}

	const nExports = await collections.messageEvents.countDocuments({
		userId: await ownerFilterValue(locals.user._id),
		type: "export",
		expiresAt: { $gt: new Date() },
	});

	if (nExports >= 1) {
		error(
			429,
			"You have already exported your data recently. Please wait 1 hour before exporting again."
		);
	}

	const stats: {
		nConversations: number;
		nMessages: number;
		nFiles: number;
	} = {
		nConversations: 0,
		nMessages: 0,
		nFiles: 0,
	};

	const zipfile = new yazl.ZipFile();

	// What each sub-agent of the user's chats did: its transcript. Streamed from a cursor as the
	// zip reaches it, since each one can hold a megabyte.
	const transcripts = Readable.from(subAgentTranscripts(locals), { objectMode: false });
	zipfile.addReadStream(transcripts, "sub-agents.json");
	// A cancelled download closes the zip's output but leaves its sources paused: destroying this
	// one ends the generator, and with it the cursor.
	zipfile.outputStream.once("close", () => {
		if (!transcripts.readableEnded) transcripts.destroy();
	});

	const promises = [
		collections.conversations
			.find({ ...ownerCondition(locals) })
			.toArray()
			.then(async (conversations) => {
				const formattedConversations = await Promise.all(
					conversations.map(async (conversation) => {
						stats.nConversations++;
						const hashes: string[] = [];
						conversation.messages.forEach(async (message) => {
							stats.nMessages++;
							if (message.files) {
								message.files.forEach((file) => {
									// A privacy-withheld file is listed, never exported.
									if (file.withheld) return;
									hashes.push(file.value);
								});
							}
						});
						const files = await Promise.all(
							hashes.map(async (hash) => {
								try {
									const fileData = await downloadFile(hash, conversation._id);
									return fileData;
								} catch {
									return null;
								}
							})
						);

						const filenames: string[] = [];
						files.forEach((file) => {
							if (!file) return;

							const extension = mimeTypes.extension(file.mime) || null;
							const convId = conversation._id.toString();
							const fileId = file.name.split("-")[1].slice(0, 8);
							const fileName = `file-${convId}-${fileId}` + (extension ? `.${extension}` : "");
							filenames.push(fileName);
							zipfile.addBuffer(Buffer.from(file.value, "base64"), fileName);
							stats.nFiles++;
						});

						return {
							...conversation,
							// Bookkeeping about the files of the user's computers, not part of the chat.
							folderFiles: undefined,
							folderUndos: undefined,
							// The hidden values the gateway reported stay out of the file.
							messages: stripRedactionValues(conversation.messages).map((message) => {
								return {
									...message,
									files: filenames,
									...(message.files?.some((file) => file.withheld)
										? {
												withheldFiles: message.files
													.filter((file) => file.withheld)
													.map((file) => ({
														name: file.name,
														note: `withheld by privacy rule '${file.withheld?.rule}'${
															file.withheld?.pipeline
																? ` (pipeline '${file.withheld.pipeline}')`
																: ""
														}`,
													})),
											}
										: {}),
									updates: undefined,
									timezone: undefined,
								};
							}),
						};
					})
				);

				zipfile.addBuffer(
					Buffer.from(JSON.stringify(formattedConversations, null, 2)),
					"conversations.json"
				);
			}),
		// The chat's background tasks (ADR 0143), each with its thread.
		collections.backgroundTasks
			.find({ userId: await ownerFilterValue(locals.user._id) })
			.toArray()
			.then((tasks) => {
				zipfile.addBuffer(
					Buffer.from(
						JSON.stringify(
							tasks.map(({ userId: _owner, runId: _run, ...task }) => task),
							null,
							2
						)
					),
					"background-tasks.json"
				);
			})
			// An extra: never let it fail the rest of the export.
			.catch((err) => logger.warn({ err }, "export_background_tasks_failed")),
		// The work chats handed to sub-chats (ADR 0174).
		collections.subChatRuns
			.find({ userId: await ownerFilterValue(locals.user._id) })
			.toArray()
			.then((rows) => {
				zipfile.addBuffer(
					Buffer.from(
						JSON.stringify(
							rows.map(
								({ userId: _owner, sessionId: _session, leaseOwner: _holder, ...row }) => row
							),
							null,
							2
						)
					),
					"sub-chat-runs.json"
				);
			})
			.catch((err) => logger.warn({ err }, "export_sub_chat_runs_failed")),
		// The public artifact links (ADR 0120): what each shows and who may open it. The
		// token is never stored, so it cannot be exported; the frozen content stays with
		// the conversation's own artifact.
		listOwnShares(locals.user._id)
			.then((links) => {
				zipfile.addBuffer(Buffer.from(JSON.stringify(links, null, 2)), "shared-links.json");
			})
			// The links are an extra: never let them fail the rest of the export.
			.catch((err) => logger.warn({ err }, "export_shared_links_failed")),
	];

	Promise.all(promises).then(async () => {
		logger.info(
			{
				userId: locals.user?._id,
				...stats,
			},
			"Exported user data"
		);
		zipfile.end();
		if (locals.user?._id) {
			await collections.messageEvents.insertOne({
				userId: await writeOwnerKey(locals.user._id),
				type: "export",
				createdAt: new Date(),
				expiresAt: new Date(Date.now() + 1000 * 60 * 60), // 1 hour
			});
		}
	});

	// @ts-expect-error - zipfile.outputStream is not typed correctly
	return new Response(zipfile.outputStream, {
		headers: {
			"Content-Type": "application/zip",
			"Content-Disposition": 'attachment; filename="export.zip"',
		},
	});
};
