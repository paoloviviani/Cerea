/// <reference types="@sveltejs/kit" />
/// <reference types="unplugin-icons/types/svelte" />

import type { User } from "#lib/types/User.ts";
import type { McpLocals } from "#lib/server/mcp/selection.ts";

// See https://kit.svelte.dev/docs/types#app
// for information about these interfaces
declare global {
	namespace App {
		// interface Error {}
		interface Locals {
			sessionId: string;
			user?: User;
			isAdmin: boolean;
			token?: string;
			/** The session's OIDC `auth_time` (set once at login). Missing means
			 * the sign-in is treated as stale by the /code guard. */
			authTime?: Date;
			/**
			 * Set only when the request carries an app's token (ADR 0169): which app sign-in it is. Then
			 * `sessionId` is `app:<id>`, which never names a session row, `authTime` is that sign-in's own,
			 * and `isAdmin` is false. Code that needs a web session must refuse when this is set, never
			 * look for another sign-in of the same user.
			 */
			appSignIn?: { id: string; appName: string; deviceName: string };
			/** The request is the web interface's: its cookie's session, or a visitor's where there is
			 * no sign-in. Set by the hook alone. */
			webSession?: boolean;
			/** Organization to bill inference requests to (from settings) */
			billingOrganization?: string;
			/** The browser's IANA timezone for this request (conversation route). */
			timezone?: string;
			/** Rounded device coordinates for this turn; used only if the setting is "device". */
			location?: { lat: number; lon: number; accuracy?: number };
			/**
			 * Set only on a turn the scheduler runs (`schedules/chatScheduleExecutor.ts`):
			 * nobody is watching, so no browser sandbox, no approval cards, no questions.
			 */
			scheduledRun?: {
				/**
				 * The schedule this turn is a run of: what `this_schedule` acts on. Absent on a woken
				 * turn, which is no schedule's run.
				 */
				scheduleId?: string;
				permissionMode: "ask" | "allow";
				/**
				 * A chat picking up after a coding-agent session it started ended (ADR 0106): a tool that needs
				 * approval is parked as a card, as in any turn, instead of refused, and it resumes on the click.
				 */
				parkApprovals?: true;
				/**
				 * What kind of headless turn this is, set by the caller of `driveTurn` and stamped on the user
				 * message as its `origin` (ADR 0156). `schedule` only when a person wrote the schedule's
				 * prompt; absent when nothing vouches for the text, which leaves the message unlabelled.
				 * `chat`: a sub-chat's task, written by its parent's model.
				 */
				turnKind?: "schedule" | "wake" | "chat";
				/**
				 * Set by the schedule executor when a schedule's prompt was written by the chat assistant or by
				 * a coding agent, not a person (ADR 0156 part 2): the reviewer then reads the turn's prompt
				 * as a model's, labelled with this writer, and not as the user's words.
				 */
				promptWriter?: "chat" | "agent";
			};
			/**
			 * Set on a resumed scheduled or woken turn: it deletes no helper or agent session. Approvals follow `scheduledRun`, which a
			 * resume does not set, except that proposing a schedule always asks.
			 */
			forSchedule?: true;
			/** The MCP servers this turn runs with (`mcpLocalsFor`). */
			mcp?: McpLocals;
			/** The language this request is rendered in (`#lib/i18n/resolve.ts`); set for page requests. */
			locale?: import("#lib/i18n/resolve.ts").Locale;
		}

		interface Error {
			message: string;
			errorId?: ReturnType<typeof crypto.randomUUID>;
		}
		// interface PageData {}
		// interface Platform {}
		interface PageState {
			/** First message text carried from the home/model page to a new conversation. */
			pendingMessage?: string;
			/** Nonce for looking up File[] in the client-side pendingFiles Map. */
			pendingFilesNonce?: string;
			/** Some of the first message was spoken: it is stored marked as dictated. */
			pendingDictated?: boolean;
			/** The history entry an item opened inside a settings screen holds (topicItem). */
			settingsItem?: boolean;
			/**
			 * Set on the history entries the phone's full-screen side pane holds: how many
			 * (1 = open, more = steps inside it). See `#lib/utils/paneHistory.svelte.ts`.
			 */
			paneStep?: number;
		}
	}
}

export {};
