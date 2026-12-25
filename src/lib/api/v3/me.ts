import { z } from "zod";
import { defineEndpoint } from "./define.ts";
import { openEnum } from "./schema.ts";

export const meEndpoint = defineEndpoint({
	name: "getMe",
	method: "GET",
	path: "/api/v3/me",
	area: "account",
	access: "user",
	recentSignIn: false,
	summary: "The signed-in user, the server's version and limits, and which features are on.",
	errors: [],
	response: z.object({
		user: z
			.object({
				id: z
					.string()
					.describe(
						"Opaque: do not read anything into it. Stable for this user on this server only, and it changes when their account is merged into another."
					),
				username: z.string().nullable(),
				name: z.string(),
				email: z.string().nullable(),
				avatarUrl: z.string().nullable(),
			})
			.nullable()
			.describe("Null for a web session on an instance without sign-in."),
		recentSignInUntil: z.iso
			.datetime()
			.nullable()
			.describe(
				"Until when the sign-in is recent enough for what asks for one (agents, computers, terminals, schedules). Null: it is not; sign in again for those. Always null on a server without sign-in, where what asks for a recent one is not available."
			),
		version: z.string().describe("The Cerea version."),
		client: z.object({
			kind: openEnum(["web", "app"]),
			appName: z.string().nullable(),
			deviceName: z.string().nullable(),
		}),
		limits: z.object({
			maxAttachmentBytes: z.number().int(),
			maxAudioAttachmentBytes: z.number().int(),
			maxMessageAttachmentsBytes: z.number().int(),
			maxDocumentBytes: z.number().int().describe("A file added to a project or knowledge base."),
			messagesPerMinute: z.number().int().nullable().describe("Null when there is no limit."),
			maxTranscriptionBytes: z.number().int().describe("A recording sent for dictation."),
			codeRunTimeoutSeconds: z
				.number()
				.int()
				.describe("How long a run of the model's code may take."),
		}),
		caveat: z
			.string()
			.nullable()
			.describe(
				"The line the operator wants shown under the message field. Null: the app shows its own."
			),
		features: z
			.record(z.string(), z.boolean())
			.describe(
				"What is on for this user, by name. A client hides what is missing or false, and never guesses from the version."
			),
		webPages: z
			.object({
				administration: z
					.string()
					.nullable()
					.describe(
						"Cerea's administration pages, as a full address. Null unless the gateway lists the user as an administrator, and when it cannot be asked."
					),
				console: z
					.string()
					.nullable()
					.describe(
						"The gateway's console, as a full address. Null where the server has none, or the gateway says the user may not use it."
					),
			})
			.describe(
				"Pages to open in the user's browser. For links only: it grants nothing (an app is never an administrator), and the pages check again who is asking."
			),
	}),
});
