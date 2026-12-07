/**
 * The operations the service accepts, and their checks. The plugin (src/plugin/ops.js) holds the
 * code that runs in the editor; this is the gate in front of it: a fixed list, each argument typed
 * and bounded, nothing evaluated. Pure, so every rule has a test.
 */

const MAX_TEXT = 20_000;
const MAX_FIND = 2_000;

const text =
	(max, min = 0) =>
	(v) =>
		typeof v === "string" && v.length >= min && v.length <= max ? v : undefined;
const int = (max) => (v) => (Number.isInteger(v) && v >= 0 && v <= max ? v : undefined);
const bool = (v) => (typeof v === "boolean" ? v : undefined);
const cell = (v) =>
	typeof v === "string" && /^[A-Z]{1,3}[1-9][0-9]{0,6}(:[A-Z]{1,3}[1-9][0-9]{0,6})?$/.test(v)
		? v
		: undefined;
const value = (v) =>
	typeof v === "number" && Number.isFinite(v)
		? v
		: typeof v === "string" && v.length <= 2_000
			? v
			: undefined;
const sheetName = (v) => (typeof v === "string" && v.length >= 1 && v.length <= 31 ? v : undefined);

/** name -> { editors, args: { name: [check, required] } }; the plugin function has the same name. */
export const OPERATIONS = {
	replace: {
		editors: ["word"],
		plugin: "replace",
		args: {
			find: [text(MAX_FIND, 1), true],
			replace: [text(MAX_TEXT), true],
			track: [bool, false],
			first: [bool, false],
			match_case: [bool, false],
		},
	},
	insert_after: {
		editors: ["word"],
		plugin: "insert_after",
		// The paragraph to insert after: by its text (`anchor`) or by its place (`paragraph`, 0-based among
		// the document's top-level paragraphs); one of the two.
		args: {
			anchor: [text(MAX_FIND, 1), false],
			paragraph: [int(100_000), false],
			text: [text(MAX_TEXT), true],
			track: [bool, false],
		},
		oneOf: ["anchor", "paragraph"],
	},
	set_paragraph: {
		editors: ["word"],
		plugin: "set_paragraph",
		args: {
			paragraph: [int(100_000), true],
			text: [text(MAX_TEXT), true],
			track: [bool, false],
		},
	},
	table_cell: {
		editors: ["word"],
		plugin: "table_cell",
		args: {
			table: [int(10_000), true],
			row: [int(10_000), true],
			col: [int(1_000), true],
			text: [text(MAX_TEXT), true],
			track: [bool, false],
		},
	},
	comment: {
		editors: ["word"],
		plugin: "comment",
		args: { find: [text(MAX_FIND, 1), true], text: [text(MAX_TEXT, 1), true] },
	},
	set_cell: {
		editors: ["cell"],
		plugin: "set_cell",
		args: { cell: [cell, true], value: [value, true], sheet: [sheetName, false] },
	},
	set_slide_text: {
		editors: ["slide"],
		plugin: "set_slide_text",
		args: { slide: [int(10_000), true], shape: [int(1_000), true], text: [text(MAX_TEXT), true] },
	},
};

/** The plugin function that reads the live content of each editor. */
export const READERS = { word: "read_word", cell: "read_cell", slide: "read_slide" };

/**
 * Check one operation. Returns `{ ok: true, op, args }` with only the known arguments, or
 * `{ ok: false, error }` (the error names the operation and the argument, never the content).
 */
export function checkOperation(input, editor) {
	if (!input || typeof input !== "object" || Array.isArray(input))
		return { ok: false, error: "an operation is an object" };
	const name = input.op;
	const spec =
		typeof name === "string" && Object.hasOwn(OPERATIONS, name) ? OPERATIONS[name] : null;
	if (!spec) return { ok: false, error: "unknown operation" };
	if (!spec.editors.includes(editor))
		return { ok: false, error: `${name} is not for this kind of document` };
	const args = {};
	for (const [key, [check, required]] of Object.entries(spec.args)) {
		const raw = input[key];
		if (raw === undefined || raw === null) {
			if (required) return { ok: false, error: `${name}: ${key} is required` };
			continue;
		}
		const checked = check(raw);
		if (checked === undefined) return { ok: false, error: `${name}: ${key} is not valid` };
		args[key] = checked;
	}
	if (spec.oneOf && !spec.oneOf.some((key) => args[key] !== undefined))
		return { ok: false, error: `${name}: one of ${spec.oneOf.join(", ")} is required` };
	return { ok: true, op: name, plugin: spec.plugin, args };
}

export const MAX_OPERATIONS_PER_CALL = 50;
