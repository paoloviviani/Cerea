/**
 * The browser runtime contract (ADR 0116 §2): what the runtime on a user's machine speaks, as
 * TypeScript types and zod schemas.
 *
 * The runtime is an MCP server (`cerea-browser`, see `BROWSER_RUNTIME_SERVER`) that Cerea reaches
 * through the local-connector path. Six tools make the protocol; their arguments and results are
 * JSON, returned as the tool's `structuredContent` or, failing that, as one JSON text block.
 * `screenshot` returns an MCP `image` content block instead.
 *
 * Everything the runtime returns is untrusted: it is parsed with the schemas here before any of
 * it is used, and page text is never trusted whatever the schema says.
 *
 * Nothing in this file knows how the runtime is reached (`runtimeClient.ts`) or what Cerea does
 * with it (`loop.ts`), so the engine behind the protocol can change without touching either.
 */

import { z } from "zod";
import { PLAYWRIGHT_BROWSER_SERVER } from "#lib/types/LocalConnectors.ts";

/**
 * The entry of a runtime retired by ADR 0144. A computer with an old galopin may still list it: it is
 * never mixed into the user's own connector list (`isBrowserRuntimeServer`) and the chat cannot use it.
 */
export const BROWSER_RUNTIME_SERVER = "cerea-browser";

/** The retired runtime's tools: the contract the file-transfer code and its fake still speak. */
export const RUNTIME_TOOLS = [
	"snapshot",
	"diff",
	"act",
	"extract",
	"query",
	"screenshot",
	"download",
	"file_read",
	"file_write",
	"tabs",
	"resume",
	"open",
	"control",
	"end_task",
] as const;
export type RuntimeToolName = (typeof RUNTIME_TOOLS)[number];

/**
 * The browser's well-known name (ADR 0144): Playwright MCP, managed by `galopin browser enable`. The
 * chat model drives it directly through its tools, behind Cerea's gate (`playwrightGate.ts`).
 */
export { PLAYWRIGHT_BROWSER_SERVER };

/** The retired runtime's entry: kept out of every connector list. */
export function isBrowserRuntimeServer(name: string): boolean {
	return name === BROWSER_RUNTIME_SERVER;
}

/** Either managed browser entry (Playwright, or the retired one): neither is listed as a connector. */
export function isBrowserServer(name: string): boolean {
	return name === BROWSER_RUNTIME_SERVER || name === PLAYWRIGHT_BROWSER_SERVER;
}

// ----- elements and snapshots -------------------------------------------------------------

/**
 * One node of the pruned accessibility tree, with the metadata Cerea classifies actions from.
 * Only what the classifier and the approval card need; the text the model reads is `Snapshot.text`.
 */
export const snapshotElementSchema = z.object({
	/** Stable across snapshots of the same page: the handle an action names. */
	ref: z.string().min(1).max(64),
	/** ARIA role: button, link, textbox, checkbox, combobox, ... */
	role: z.string().max(64),
	/**
	 * The accessible name, as a user sees it ("Pay €120"). For a non-field element the runtime
	 * joins the accessible name and the visible text when they differ ("Show details / Pay €120");
	 * the digest uses the same string.
	 */
	name: z.string().max(500).default(""),
	/** For an input: its `type` (text, password, email, submit, ...). */
	inputType: z.string().max(32).optional(),
	/** The form this element belongs to, when it is in one. */
	form: z.string().max(64).optional(),
	/**
	 * The method of the form this element belongs to or submits. A `get` form only fetches (a
	 * search box), so submitting it reads; `post` or absent (unknown) commits.
	 */
	formMethod: z.enum(["get", "post"]).optional(),
	/**
	 * The method is `get` because the page says so (the form's `method`, or the submit control's
	 * `formmethod`). Absent: a form with no method, which a script may well post itself. Only
	 * decides whether Enter in a field is also judged by the form's default button.
	 */
	formExplicitGet: z.literal(true).optional(),
	/**
	 * The element belongs to a form (as a control, inside a control, as a label of one, from a
	 * shadow root inside it) and is not a native control that never submits: a click on it may
	 * submit whatever the DOM says it is.
	 */
	mayFormSubmit: z.literal(true).optional(),
	/** The name of the form's default button, which Enter in one of its fields presses. */
	formDefaultName: z.string().max(500).optional(),
	/** The names and types (never values) of the form's fields, in order. */
	formFields: z.string().max(1000).optional(),
	/**
	 * Which action the form carries: the button's own name and value, and the values of the
	 * selects, checked radios and hidden fields named like an action (`action`, `op`, `_method`).
	 */
	formChoices: z.string().max(1100).optional(),
	/** The form (or its submit control) states where it goes: `formActionUrl` is not just the page's address. */
	formActionStated: z.literal(true).optional(),
	/** True for a control that submits its form (`type=submit`, or a form's default button). */
	submits: z.boolean().optional(),
	/**
	 * For a field in a form: whether pressing Enter in it would submit the form (the form has a
	 * submit control, or this is its one text field). `false` means Enter does nothing there; absent
	 * (an older runtime) is read as "it submits".
	 */
	formSubmit: z.boolean().optional(),
	/** A rich-text editor (contenteditable, or a textbox that is not an input or textarea): many send on Enter. */
	editable: z.literal(true).optional(),
	/**
	 * A search box, or its button: a real one (`searchBox`), or a GET form with a single text
	 * field, not a form that posts.
	 */
	search: z.literal(true).optional(),
	/** A real search box: `role=search` or `type=search`. */
	searchBox: z.literal(true).optional(),
	/**
	 * A click on it, by itself, only places the cursor (`field`), opens a list of choices (`list`),
	 * turns to a tab (`tab`) or counts one down (`counter`), whatever its name says.
	 */
	clickOnly: z.enum(["field", "list", "tab", "counter"]).optional(),
	/** The suggestion the page says is highlighted in the field's open list: Enter takes it. */
	picksOption: z.string().max(500).optional(),
	/** For a control with no accessible name: its title, aria-description, icon text or symbol. Only ever shown in a sentence. */
	hint: z.string().max(120).optional(),
	/** The name of the form the element is in (its label, name or legend). Only ever shown in a sentence. */
	formLabel: z.string().max(120).optional(),
	/** A link's target, as written in the page. */
	href: z.string().max(2048).optional(),
	/** `href` as the page itself resolves it (its `<base>` and frame included). */
	hrefUrl: z.string().max(4096).optional(),
	/** The address of the document the element is in (a frame has its own). */
	documentUrl: z.string().max(4096).optional(),
	/** Whether that document is the tab's top one. */
	topFrame: z.boolean().optional(),
	/** The resolved `action` of the form the element is in (or of its submit control). */
	formActionUrl: z.string().max(4096).optional(),
	/**
	 * The host a form submits to (its resolved `action`), for an element that is in a form. A
	 * submit whose action host is on another site asks, with reason "new-domain".
	 */
	formActionHost: z.string().max(255).optional(),
	/** The host of the link's resolved address, however long the address is. */
	linkDomain: z.string().max(255).optional(),
	/** The `data-method` or `data-turbo-method` of the element or one around it, when not "get". */
	dataMethod: z.string().max(20).optional(),
	/** A digest of the link's, form action's or document's address, when too long to carry whole. */
	linkPrint: z.string().max(64).optional(),
	actionPrint: z.string().max(64).optional(),
	documentPrint: z.string().max(64).optional(),
	/** The document's host, when its address is too long for `documentUrl`. */
	documentHost: z.string().max(255).optional(),
	/** The element downloads a file (a `download` attribute, or a file-type target). */
	download: z.boolean().optional(),
	disabled: z.boolean().optional(),
	/** The runtime could not read this element's metadata: Cerea treats any action on it as a commit. */
	metaUnknown: z.literal(true).optional(),
	/** What the assistant called the element (Playwright's `element` argument). Its words, never the page's: only ever shown in a sentence, as quoted. */
	described: z.string().max(120).optional(),
	/** A field's current value; never for a password field. */
	value: z.string().max(500).optional(),
});
export type SnapshotElement = z.infer<typeof snapshotElementSchema>;

/**
 * A bot check the runtime saw on the page (recaptcha, hcaptcha, turnstile, arkose, cloudflare,
 * human-check). The loop pauses for the user to solve it; nothing here is ever solved by a model.
 */
export const challengeSchema = z.object({ kind: z.string().max(32) });
export type Challenge = z.infer<typeof challengeSchema>;

/**
 * A page that refuses or degrades an anonymous automated browser, said as it is (ADR-free, additive:
 * an older reader strips the field). Read-only: the runtime only reports it, and never clicks, solves
 * or works around anything. `kind` is one of `captcha`, `unusual-traffic`, `interstitial`,
 * `http-403`, `http-429` (a string, so a later runtime can add one); `hint` is one short sentence for
 * the model to pass on to the user (accept the site's cookies or sign in to the site in the desktop browser panel, or take over).
 * Unlike `challenge`, it never pauses the task: the model reads it and tells the user.
 */
export const blockedSchema = z.object({ kind: z.string().max(32), hint: z.string().max(400) });
export type Blocked = z.infer<typeof blockedSchema>;

export const snapshotSchema = z.object({
	url: z.string().max(4096),
	title: z.string().max(500).default(""),
	/** The pruned tree as text, one line per node with its ref ("[e12] button "Pay"). */
	text: z.string(),
	elements: z.array(snapshotElementSchema).max(2000),
	/** Rows the runtime folded away ("... and 37 more rows like this; use extract"). */
	collapsed: z.number().int().nonnegative().optional(),
	challenge: challengeSchema.optional(),
	/** The page refuses or degrades an anonymous automated browser (see `blockedSchema`). */
	blocked: blockedSchema.optional(),
	/** The tree was cut to fit one result; `note` says what to do. */
	truncated: z.boolean().optional(),
	note: z.string().max(1000).optional(),
});
export type Snapshot = z.infer<typeof snapshotSchema>;

export const diffSchema = z.object({
	url: z.string().max(4096),
	title: z.string().max(500).default(""),
	/** The page was navigated since the last snapshot: `snapshot` then holds a full one. */
	navigated: z.boolean().default(false),
	added: z.array(snapshotElementSchema).max(2000).default([]),
	changed: z.array(snapshotElementSchema).max(2000).default([]),
	removed: z.array(z.string().max(64)).max(2000).default([]),
	/** The diff as text for the model. */
	text: z.string().default(""),
	snapshot: snapshotSchema.optional(),
	challenge: challengeSchema.optional(),
	blocked: blockedSchema.optional(),
	truncated: z.boolean().optional(),
});
export type Diff = z.infer<typeof diffSchema>;

// ----- actions ----------------------------------------------------------------------------

/**
 * How files cross the link (ADR 0133). A file's bytes never travel inside a tool result or inside
 * the `act` call the model's step is built from: they move in chunks, one call each, over the same
 * channel the runtime is already called on (`file_read` for a download, `file_write` for an upload),
 * and the call that names the file carries only its id, name, size and sha256.
 *
 * `FILE_CHUNK_BYTES` is the most raw bytes one chunk carries. As base64 it is 4 MiB, one copy on the
 * wire (a chunk result is sent as a single text block), which fits what every hop takes: the link's
 * 8 MiB message, the desktop window's per-call cap for chunk calls, the 24 MiB window message.
 */
export const FILE_CHUNK_BYTES = 3 * 1024 * 1024;

/** The operator's default for the most bytes of one file in either direction (100 MB; a MB is 1024 * 1024 bytes, as everywhere in Cerea). */
export const DEFAULT_MAX_FILE_BYTES = 100 * 1024 * 1024;

/**
 * The most a runtime accepts whatever it is told: the operator's setting is clamped to this, so a
 * typo or a hostile caller cannot fill a user's disk. It is also the largest `size` the contract
 * allows an attachment to name.
 */
export const HARD_MAX_FILE_BYTES = 1024 * 1024 * 1024;

/** The least an operator's limit can be. */
export const MIN_MAX_FILE_BYTES = 1024 * 1024;

/**
 * Before ADR 0133 a file travelled inside the `act` call as base64, and no more than this many
 * bytes (what one download result could carry). A runtime still accepts that form for a Cerea that
 * has not been updated; this Cerea never sends it.
 */
export const MAX_INLINE_UPLOAD_BYTES = 2_775_000;

/**
 * The file an `upload` action puts into a page's file field, as Cerea resolved it just before the
 * action. The model never writes this: it names a file (`file`), and Cerea fills `attach` in from
 * the conversation's files, replacing anything the model sent. `sha256` and `size` are part of the
 * approval's digest, so the approval is for these bytes; the runtime recomputes both from the
 * bytes it received and refuses a mismatch. `base64` is on the wire only: never in an approval
 * card, a step, a log or a stored message.
 */
export const uploadAttachmentSchema = z.object({
	name: z.string().min(1).max(255),
	mime: z.string().max(128).optional(),
	size: z.number().int().nonnegative().max(HARD_MAX_FILE_BYTES),
	/** Lowercase hex SHA-256 of the file's bytes. */
	sha256: z.string().regex(/^[0-9a-f]{64}$/),
	/** The older way: the bytes inline, up to `MAX_INLINE_UPLOAD_BYTES`. Cerea no longer sends it. */
	base64: z
		.string()
		.max(Math.ceil((MAX_INLINE_UPLOAD_BYTES * 4) / 3) + 8)
		.optional(),
	/**
	 * The file as staged in the runtime by `file_write` (its id). The runtime re-hashes the staged
	 * file against `sha256` before it acts; the approval binds name, size and sha256, never the id.
	 */
	fileId: z
		.string()
		.regex(/^[0-9a-f]{32}$/)
		.optional(),
});
export type UploadAttachment = z.infer<typeof uploadAttachmentSchema>;

/** Everything but the control characters: a line break and a tab are text in a field. */
// eslint-disable-next-line no-control-regex
const FILL_TEXT = /^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]*$/;

export const browserActionSchema = z.discriminatedUnion("type", [
	z.object({ type: z.literal("click"), ref: z.string().min(1).max(64) }),
	z.object({
		type: z.literal("fill"),
		ref: z.string().min(1).max(64),
		// Line breaks and tabs are text (a textarea's value is many lines), and `fill` sets a value
		// without pressing a key. Any other control character is refused. Enter, as a key, is a
		// separate `press`, which is classified; a field that is typed into key by key (an
		// autocomplete) takes no line break or tab at all.
		text: z.string().max(10000).regex(FILL_TEXT, "text without control characters"),
		/** Press Enter after typing. */
		submit: z.boolean().optional(),
	}),
	z.object({
		type: z.literal("select"),
		ref: z.string().min(1).max(64),
		value: z.string().max(500),
	}),
	z.object({
		type: z.literal("press"),
		// No control characters: a line break is not a way to say Enter.
		key: z
			.string()
			.min(1)
			.max(32)
			// eslint-disable-next-line no-control-regex
			.regex(/^[^\u0000-\u001f\u007f]+$/, "a key name, not a control character"),
		ref: z.string().min(1).max(64).optional(),
	}),
	z.object({
		type: z.literal("scroll"),
		direction: z.enum(["up", "down"]).default("down"),
		amount: z.number().int().positive().max(20).optional(),
	}),
	z.object({
		type: z.literal("wait_for"),
		text: z.string().max(200).optional(),
		ms: z.number().int().positive().max(30_000).optional(),
	}),
	z.object({ type: z.literal("navigate"), url: z.string().min(1).max(4096) }),
	/**
	 * Put one of the conversation's files into a file field of the page (an `<input type=file>`, or
	 * the control that opens the page's own file chooser). Always commit-class, reason `upload`,
	 * and no site list or allowance ever covers it: it is a file leaving the conversation for a
	 * website. `file` is the path the model was shown (`/mnt/data/invoice.pdf`); `attach` is filled
	 * in by Cerea (see `uploadAttachmentSchema`).
	 */
	z.object({
		type: z.literal("upload"),
		ref: z.string().min(1).max(64),
		file: z.string().min(1).max(512),
		attach: uploadAttachmentSchema.optional(),
	}),
	/** Adopt a page the user opened (an id from `tabs()`). Always commit-class, reason `user-tab`. */
	z.object({ type: z.literal("use_tab"), tab: z.string().min(1).max(64) }),
]);
export type BrowserAction = z.infer<typeof browserActionSchema>;

/**
 * Cerea's grant for one action of a batch. The runtime refuses a commit-class action that has no
 * grant that is signed, unexpired and bound to the exact action it is about to run (ADR 0116 §4,
 * defence in depth).
 *
 * - `digest` binds the grant to the action: the first 32 hex characters of SHA-256 over
 *   `JSON.stringify([kind, ref, value, url, name, reason, targetHost, download])`, where
 *   - `kind` is the action's `type`;
 *   - `ref` is the action's element ref, or "";
 *   - `value` is `fill`: the text, plus "\n#submit" when `submit` is set; `select`: the value;
 *     `press`: the normalised key; `navigate`: the address the browser opens (`navigationAddress`); `scroll`: direction, a colon,
 *     amount or ""; `wait_for`: text or the ms as a string; `click`: ""; `upload`: the file's
 *     name, size and sha256 joined by "|" (`attach`), or "file:" and the path when Cerea has not
 *     resolved it;
 *   - `url` is the page's URL when the action runs, **without its fragment** (`#...`);
 *   - `name` is the element's accessible name as the runtime reports it in the snapshot, or "";
 *   - `reason`, `targetHost` and `download` are the facts that decided the action's class:
 *     the classification's `reason` ("submit", "verb", "download", "new-domain",
 *     "unknown-element", "bad-url") or "", its `targetHost` or "", and "1" when the element is
 *     marked `download`, else "0". A page that rewrites an href or a form action after the
 *     approval therefore no longer matches. `press` values use the normalised key
 *     (`normalizeKey`): `\n`, `\r`, Return and NumpadEnter are "enter", and a modified key adds "+mod".
 * - `exp` is the epoch milliseconds after which the grant is void (10 minutes after approval).
 * - `sig` is lowercase hex HMAC-SHA256, keyed by the device's browser key, over the UTF-8 string
 *   `id|digest|exp`. The key is a per-device 32-byte secret Cerea generates and the runtime
 *   fetches over the authenticated link with the machine call `browser.key`
 *   (PROTOCOL.md section 10.7). The runtime recomputes both, compares `sig` in constant time,
 *   and checks `exp` against its own clock.
 * Reference implementations: `actionDigest` in `classifier.ts`, `signGrant` in `grants.ts`.
 */
export const approvalGrantSchema = z.object({
	/** Index of the action in the batch this grant covers. */
	index: z.number().int().nonnegative(),
	/** Opaque id Cerea issued (the approval's elicitation id, or `site:<host>` for an allow-listed site). */
	id: z.string().min(1).max(128),
	digest: z.string().min(8).max(128),
	exp: z.number().int().positive(),
	sig: z.string().regex(/^[0-9a-f]{64}$/),
});
export type ApprovalGrant = z.infer<typeof approvalGrantSchema>;

/**
 * Machine-readable classes for a runtime failure or refusal. Optional everywhere: an older
 * runtime sends none, and Cerea then falls back to the sentences it used to match (one function,
 * never control flow spread over prose). A new value is a contract change: the runtime and Cerea
 * ship it together.
 *
 * - `busy`: another task holds the desktop app's browser panel.
 * - `window_gone`: the app's window, or its link, went away mid-task.
 * - `too_large`: a result did not fit the link.
 * - `unreachable` / `incompatible` / `runtime_error`: the runtime did not answer, or answered
 *   something this version cannot read.
 * - `refused`: a refusal that never becomes a fresh approval ask (a scheme, a bot check).
 * - `refused_stale`: the approval lapsed, or the page moved since it was given: ONE fresh ask
 *   may succeed.
 * - `refused_user`: the approval cannot be applied at all (no key, bad signature, an id already
 *   spent, a clock too far off): asking again would not help.
 */
export const runtimeCodeSchema = z.enum([
	"busy",
	"window_gone",
	"too_large",
	"unreachable",
	"incompatible",
	"runtime_error",
	"refused",
	"refused_stale",
	"refused_user",
]);
export type RuntimeCode = z.infer<typeof runtimeCodeSchema>;

/**
 * The stable reason a runtime refused an action. `refused` already says the approval class; this
 * says exactly why, so a reader never has to parse the sentence beside it.
 */
export const refusalReasonSchema = z.enum([
	"approval_required",
	"approval_expired",
	"approval_mismatch",
	"no_key",
	"bad_signature",
	"approval_spent",
	"clock_skew",
	"scheme",
	"challenge",
]);
export type RefusalReason = z.infer<typeof refusalReasonSchema>;

export const actionResultSchema = z.object({
	ok: z.boolean(),
	/** What happened, in a few words ("clicked", "typed 12 characters", "navigated"). */
	outcome: z.string().max(300).optional(),
	error: z.string().max(1000).optional(),
	/** The runtime refused it: a commit-class action with no matching approval. */
	refused: z
		.enum([
			"approval_required",
			"approval_mismatch",
			"approval_expired",
			"scheme_refused",
			"challenge",
		])
		.optional(),
	/**
	 * Machine-readable class of a refusal, so Cerea's control flow never reads the sentence in
	 * `error`. Optional: an older runtime sends none and Cerea falls back to `error` (legacy).
	 */
	code: runtimeCodeSchema.optional(),
	/** The exact, stable reason for a refusal. Present with `code` on newer runtimes. */
	reason: refusalReasonSchema.optional(),
});
export type ActionResult = z.infer<typeof actionResultSchema>;

export const actResultSchema = z.object({
	/** One entry per action that was attempted, in order; the batch stops at the first failure. */
	results: z.array(actionResultSchema).max(100),
	url: z.string().max(4096),
	title: z.string().max(500).default(""),
	/**
	 * Files the page offered for download during the batch (fetch them with `download`). Each says
	 * which action of the batch produced it and the id of the grant that action ran under, so Cerea
	 * keeps only files an approved download action made.
	 */
	downloads: z
		.array(
			z.object({
				name: z.string().max(255),
				mime: z.string().max(128).optional(),
				actionIndex: z.number().int().nonnegative(),
				grantId: z.string().max(128).optional(),
			})
		)
		.max(20)
		.optional(),
});
export type ActResult = z.infer<typeof actResultSchema>;

// ----- extract, screenshot, download ------------------------------------------------------

/**
 * `extract` is model-free: the runtime reads tables, lists and text off the page and returns them
 * as they are. Mapping them onto a caller's JSON Schema happens in Cerea's sub-agent, never in
 * the runtime (which has no model).
 */
export const extractRequestSchema = z.object({
	/** Limit it to the region under this element; absent means the whole page. */
	ref: z.string().min(1).max(64).optional(),
	/** What to read. `auto` returns tables and lists, and the region's text when `ref` is set. */
	mode: z.enum(["auto", "tables", "lists", "text"]).default("auto"),
});
export type ExtractRequest = z.input<typeof extractRequestSchema>;

export const extractResultSchema = z.object({
	tables: z
		.array(
			z.object({
				/** Not relied on: a runtime may leave it out, and cell links lose their hrefs. */
				ref: z.string().max(64).optional(),
				caption: z.string().max(300).optional(),
				headers: z.array(z.string().max(300)).max(100),
				rows: z.array(z.array(z.string().max(2000)).max(100)).max(2000),
				/** Rows left out ("... and 37 more rows"). */
				truncated: z.number().int().nonnegative().optional(),
			})
		)
		.max(50)
		.default([]),
	lists: z
		.array(
			z.object({
				ref: z.string().max(64).optional(),
				items: z.array(z.string().max(2000)).max(2000),
				truncated: z.number().int().nonnegative().optional(),
			})
		)
		.max(50)
		.default([]),
	/** The region's visible text (with `ref`, or `mode: "text"`). */
	text: z.string().max(100_000).optional(),
	/** Present when the result was cut to fit one message. */
	note: z.string().max(1000).optional(),
});
export type ExtractResult = z.infer<typeof extractResultSchema>;

/**
 * `query` is a read-only lookup by CSS selector, a middle ground instead of running script in a
 * page: the runtime evaluates `querySelectorAll` itself (fixed code, never the caller's) and
 * returns each match's text, value (never a password's, never a hidden field's), a few key
 * attributes and its ref when the snapshot lists it, so the agent can act on it through the normal
 * classified actions. Capped in count and size. Additive: an older runtime has no such tool.
 */
export const queryRequestSchema = z.object({
	selector: z.string().min(1).max(300),
	/** The most matches returned (default 20, at most 50). */
	limit: z.number().int().min(1).max(50).optional(),
});
export type QueryRequest = z.input<typeof queryRequestSchema>;

export const queryResultSchema = z.object({
	matches: z
		.array(
			z.object({
				/** The element's ref when the snapshot lists it (a click or fill target); absent otherwise. */
				ref: z.string().max(64).optional(),
				/** The ref of the nearest listed element around it, when it has none of its own. */
				inside: z.string().max(64).optional(),
				tag: z.string().max(32),
				/** Visible text, up to 500 characters. */
				text: z.string().max(600).optional(),
				/** A field's whole value up to 2000 characters; never a password's or a hidden field's. */
				value: z.string().max(2100).optional(),
				/** The full length of the value when it was cut. */
				valueLength: z.number().int().nonnegative().optional(),
				/** Present when the value was cut: how long it is in all and how to read it whole. */
				valueNote: z.string().max(300).optional(),
				/** href, name, type, id, title, placeholder, role, maxlength and aria-* attributes. */
				attrs: z.record(z.string(), z.string().max(300)).default({}),
				visible: z.boolean().optional(),
			})
		)
		.max(50),
	/** How many elements matched in all. */
	total: z.number().int().nonnegative(),
	note: z.string().max(500).optional(),
});
export type QueryResult = z.infer<typeof queryResultSchema>;

export const screenshotResultSchema = z.object({
	mime: z.string().max(64),
	/** Base64, without a data: prefix. */
	base64: z.string(),
});
export type ScreenshotResult = z.infer<typeof screenshotResultSchema>;

/**
 * What the sub-agent asks of a screenshot, additive: `marks` draws each listed control's ref on
 * the image (the runtime puts an overlay on the page for the instant of the capture and removes
 * it), `maxWidth` scales the image down to at most that many pixels wide.
 */
export interface ScreenshotOptions {
	marks?: boolean;
	maxWidth?: number;
}

/**
 * `download` returns, by default, only the files that have provenance (an action of this task
 * and the grant it ran under). `all` asks for every captured file; Cerea never sets it.
 */
export const downloadRequestSchema = z.object({ all: z.boolean().optional() });
export type DownloadRequest = z.infer<typeof downloadRequestSchema>;

/**
 * `tabs()` lists the open pages of the persistent browser. `mine` is true for a page the task
 * owns (opened by it, or adopted with `use_tab`); the others are the user's own.
 */
export const tabSchema = z.object({
	id: z.string().max(64),
	title: z.string().max(500),
	url: z.string().max(4096),
	mine: z.boolean(),
});
export const tabsResultSchema = z.object({
	tabs: z.array(tabSchema).max(100),
	/** True when the browser was (re)started for this task: it was not running before, so it holds no page of the user's. */
	started: z.boolean().optional(),
});
export type Tab = z.infer<typeof tabSchema>;
export type TabsResult = z.infer<typeof tabsResultSchema>;

/**
 * `end_task({keep?})` ends the task and forgets its refs. Cerea calls it whenever a task ends,
 * whatever the reason (result, stop, budget, error), always with `keep: true`: the task's last page
 * stays open for the user, and `kept.token` lets a later task of the same conversation `resume` it.
 */
export const endTaskResultSchema = z.object({
	closed: z.boolean(),
	kept: z
		.object({
			token: z.string().min(1).max(256),
			id: z.string().max(64),
			title: z.string().max(500),
			url: z.string().max(4096),
			/**
			 * The page is a tab the user lent to this conversation (`use_tab`, approved): it is resumed
			 * without asking while it stays on `origin` (scheme, host and port, pinned when the user approved it),
			 * and its token lapses 1 hour after the last use, and 8 hours after the approval at the latest.
			 */
			lent: z.boolean().optional(),
			origin: z.string().max(300).optional(),
		})
		.optional(),
});
export type EndTaskResult = z.infer<typeof endTaskResultSchema>;

/**
 * `resume({token})`: a kept page becomes the active task page, with no grant. A page that is no
 * longer what was kept is refused with `page_changed` (its address without query or fragment):
 * the task starts fresh. A lent tab is refused only when its site changed (a path or query change
 * on the same site is the user filling a multi-step form). `changed` on a resumed page is the older spelling of the same thing.
 */
export const resumeResultSchema = z.union([
	z.object({
		id: z.string().max(64),
		title: z.string().max(500),
		url: z.string().max(4096),
		/** The page is not what it was when it was kept. Never true for a lent tab. */
		changed: z.boolean(),
		/** The resumed page is a tab the user lent: the task stays on its site. */
		lent: z.boolean().optional(),
		was: z.object({ title: z.string().max(500), url: z.string().max(4096) }).optional(),
	}),
	z.object({
		refused: z.literal("page_changed"),
		title: z.string().max(500),
		url: z.string().max(4096),
	}),
]);
export type ResumeResult = z.infer<typeof resumeResultSchema>;

/**
 * `open({url?, deny?})` opens a page of its own in the browser, at an http(s) address or blank
 * (about:blank), with no task: the page is the user's, exactly like one they opened, and `token`
 * is what a task can `resume` it with (the "Open browser" button ties it to a conversation that
 * way). Refused when the scheme is not http(s) or about:blank, or when the site (or the site it
 * ends up on) is in `deny`; a refused page is closed.
 */
export const openRequestSchema = z.object({
	url: z.string().max(4096).optional(),
	deny: z.array(z.string().max(300)).max(200).optional(),
});
export type OpenRequest = z.infer<typeof openRequestSchema>;
export const openResultSchema = z.object({
	token: z.string().min(1).max(256),
	id: z.string().max(64),
	title: z.string().max(500),
	url: z.string().max(4096),
});
export type OpenResult = z.infer<typeof openResultSchema>;

/**
 * `control({wait?})` says who is driving the browser. `agent` is the normal state. `user` means
 * the person took the browser over (the desktop app's panel: Take over) and is using it
 * themselves: the runtime holds every other call (it does not fail them), and the loop shows
 * "You are driving" and goes on when the state is `agent` again. With `wait`, the call
 * returns when the state changes to `agent`, or after `waitedMs` (at most 25 s) with the state
 * as it is, so a long take-over is a series of short calls, each inside the call timeout.
 * A runtime with no way to be taken over (a headless browser) always answers `agent`.
 */
export const controlRequestSchema = z.object({ wait: z.boolean().optional() });
export type ControlRequest = z.infer<typeof controlRequestSchema>;
export const controlResultSchema = z.object({
	state: z.enum(["agent", "user"]),
});
export type ControlResult = z.infer<typeof controlResultSchema>;
/** The longest one `control({wait:true})` call may take. */
export const CONTROL_WAIT_MS = 25_000;

/** An id the runtime gives a file it holds (a completed download, or a staged upload): 128 random bits. */
export const fileIdSchema = z.string().regex(/^[0-9a-f]{32}$/);

export const downloadResultSchema = z.object({
	files: z
		.array(
			z.object({
				name: z.string().min(1).max(255),
				mime: z.string().max(128).default("application/octet-stream"),
				size: z.number().int().nonnegative(),
				/**
				 * The file stays in the runtime's private folder under this id until Cerea has pulled it
				 * with `file_read` (or the task ends). Absent when the runtime left the file out.
				 */
				id: fileIdSchema.optional(),
				/** Lowercase hex SHA-256 of the file, computed by the runtime as it was saved. */
				sha256: z
					.string()
					.regex(/^[0-9a-f]{64}$/)
					.optional(),
				/** An older runtime sent the bytes here, base64, for a file of up to 2.7 MB. Never sent now. */
				base64: z
					.string()
					.max(Math.ceil((MAX_INLINE_UPLOAD_BYTES * 4) / 3) + 8)
					.optional(),
				/** The action that produced it and the grant it ran under; absent for a file with no approved source. */
				actionIndex: z.number().int().nonnegative().optional(),
				grantId: z.string().max(128).optional(),
				/** Why it has no bytes. */
				skipped: z.string().max(300).optional(),
			})
		)
		.max(20),
});
export type DownloadResult = z.infer<typeof downloadResultSchema>;

/** `file_read {id, offset, length}`: up to `FILE_CHUNK_BYTES` of a held file, from `offset`. */
export const fileReadRequestSchema = z.object({
	id: fileIdSchema,
	offset: z.number().int().nonnegative(),
	length: z.number().int().positive().max(FILE_CHUNK_BYTES),
});
export type FileReadRequest = z.infer<typeof fileReadRequestSchema>;
export const fileChunkSchema = z.object({
	id: fileIdSchema,
	offset: z.number().int().nonnegative(),
	/** The chunk, base64. Shorter than asked only at the end of the file. */
	base64: z.string().max(Math.ceil((FILE_CHUNK_BYTES * 4) / 3) + 8),
	/** The chunk ends the file. */
	eof: z.boolean(),
});
export type FileChunk = z.infer<typeof fileChunkSchema>;

/**
 * `file_write`: one chunk of a file Cerea stages for an upload. Every chunk names the file (id,
 * name, size, sha256) so the runtime keeps no negotiation: the first chunk (offset 0) opens the
 * staged file, later ones must continue exactly where the last stopped, and the chunk that reaches
 * `size` closes it only if the bytes hash to `sha256`; otherwise the staged file is deleted.
 * `maxFileBytes` is the operator's limit; the runtime clamps it to `HARD_MAX_FILE_BYTES`.
 */
export const fileWriteRequestSchema = z.object({
	id: fileIdSchema,
	name: z.string().min(1).max(255),
	size: z.number().int().nonnegative().max(HARD_MAX_FILE_BYTES),
	sha256: z.string().regex(/^[0-9a-f]{64}$/),
	offset: z.number().int().nonnegative(),
	data: z.string().max(Math.ceil((FILE_CHUNK_BYTES * 4) / 3) + 8),
	maxFileBytes: z.number().int().positive().optional(),
});
export type FileWriteRequest = z.infer<typeof fileWriteRequestSchema>;
export const fileWriteResultSchema = z.object({
	id: fileIdSchema,
	/** Bytes held so far. */
	received: z.number().int().nonnegative(),
	/** The file is whole and its sha256 matched: it can be named by an `upload`. */
	complete: z.boolean(),
});
export type FileWriteResult = z.infer<typeof fileWriteResultSchema>;

// ----- the runtime, as Cerea calls it -----------------------------------------------------

/**
 * What the loop needs from a runtime. Two implementations: `McpBrowserRuntime` (the machine, over
 * MCP) and `FakeBrowserRuntime` (tests).
 */
export interface BrowserRuntime {
	snapshot(signal?: AbortSignal): Promise<Snapshot>;
	diff(signal?: AbortSignal): Promise<Diff>;
	act(
		actions: BrowserAction[],
		approvals: ApprovalGrant[] | undefined,
		signal?: AbortSignal
	): Promise<ActResult>;
	extract(request: ExtractRequest, signal?: AbortSignal): Promise<ExtractResult>;
	screenshot(
		ref?: string,
		signal?: AbortSignal,
		options?: ScreenshotOptions
	): Promise<ScreenshotResult>;
	/** Read elements by CSS selector. An older runtime has no such tool and throws. */
	query(request: QueryRequest, signal?: AbortSignal): Promise<QueryResult>;
	download(signal?: AbortSignal): Promise<DownloadResult>;
	/**
	 * One chunk of a file the runtime holds (a completed download): ADR 0133. An older runtime has
	 * no such tool and throws.
	 */
	fileRead(request: FileReadRequest, signal?: AbortSignal): Promise<FileChunk>;
	/** One chunk of a file staged for an upload (ADR 0133). An older runtime throws. */
	fileWrite(request: FileWriteRequest, signal?: AbortSignal): Promise<FileWriteResult>;
	/** The open pages, the user's own included. */
	tabs(options?: { deny?: string[]; computer?: string }, signal?: AbortSignal): Promise<TabsResult>;
	/** Make a kept page the active task page. Throws when it is gone or the token expired. */
	resume(token: string, signal?: AbortSignal): Promise<ResumeResult>;
	/** Open a page of its own (no task); its token resumes it. Throws on a refused address or site. */
	open(request?: OpenRequest, signal?: AbortSignal): Promise<OpenResult>;
	/**
	 * Who is driving. An older runtime has no such tool and its error is read as `agent`
	 * by the loop, never as a failure.
	 */
	control(request?: ControlRequest, signal?: AbortSignal): Promise<ControlResult>;
	/** End the task (ends of every kind); with `keep` its last page stays open. */
	endTask(options?: { keep?: boolean }, signal?: AbortSignal): Promise<EndTaskResult>;
	/**
	 * Keep the connection to the runtime alive while the task waits (an approval can take an
	 * hour): the machine closes a channel with no traffic after 10 minutes, and the pages with it.
	 */
	keepAlive?(): Promise<void>;
}

/** The runtime could not be reached, or answered something that is not the protocol. */
export class BrowserRuntimeError extends Error {
	constructor(
		message: string,
		readonly kind: "unavailable" | "protocol" | "tool" = "tool",
		/**
		 * Machine-readable class, when the source knows it (the window's own errors, a refusal it
		 * relayed). Absent from an older source: the loop then falls back to `message`.
		 */
		readonly code?: RuntimeCode,
		/** The exact, stable reason for a failure or refusal, when known. */
		readonly reason?: RefusalReason
	) {
		super(message);
		this.name = "BrowserRuntimeError";
	}
}
