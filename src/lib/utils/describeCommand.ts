import { m } from "#lib/paraglide/messages.js";
import type { RiskTag } from "#lib/utils/approvalSummary.ts";

/**
 * A sentence saying what a shell command does, derived from the command text
 * alone (never from anything the agent says about it). The user allows on the
 * strength of this sentence, so the reading fails closed: a program, flag,
 * operator or expansion that is not positively recognised makes the whole
 * command `null`, and the card says it cannot describe it. A wrong or partial
 * sentence is much worse than none.
 *
 * Three steps: a tokenizer for a subset of POSIX sh, one reading per program
 * (with an explicit list of the flags it may carry), and the rendering. Text
 * from the command reaches the sentence only as a name (a file, host, package
 * or script), and only after `show` has checked it.
 */

const MAX_LENGTH = 4000;
/** Wrappers (sh -c, sudo, ssh, …) inside one another. */
const MAX_DEPTH = 4;
/** Distinct things one sentence may say. */
const MAX_ACTIONS = 3;
/** A read may shorten a name in the middle beyond this. */
const MAX_NAME = 48;
/** Anything that changes, sends or runs shows a name whole, or not at all. */
const MAX_WHOLE_NAME = 120;

// ---------------------------------------------------------------------------
// Tokenizer

interface Word {
	text: string;
	/** Any part was quoted or escaped. */
	quoted: boolean;
	/** Has an unquoted `*`, `?` or `[`. */
	glob: boolean;
	/** Had `$HOME` or `$PWD`, which this shell (not a remote one) fills in. */
	expanded: boolean;
	/** Starts with an unquoted `~`. */
	tilde: boolean;
	/** Starts with a `~` that the shell leaves alone. */
	literalTilde: boolean;
	/** Starts with an unquoted glob character: it may turn into a flag. */
	leadingGlob?: boolean;
}

interface Command {
	words: Word[];
	/** Files the output is redirected into. */
	saves: Word[];
	/** A file the input is redirected from. */
	input?: Word;
	/** Carries `&>/dev/null`: nothing may come after it, here or outside. */
	silenced?: boolean;
}

interface Pipeline {
	/** The operator before it; null for the first. */
	op: "&&" | "||" | ";" | null;
	commands: Command[];
}

/** Control and invisible characters have no place in a command we read out. */
// eslint-disable-next-line no-control-regex
const HOSTILE = /(?![\n\t])[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\u2028\u2029]/u;

/** `a/..` could be anywhere, `..` of a link most of all. Only leading ones pass. */
function climbs(text: string): boolean {
	const parts = text.split("/");
	const first = parts.findIndex((part) => part !== "..");
	return first >= 0 && parts.slice(first).includes("..");
}

const plain = (text: string): Word => ({
	text,
	quoted: false,
	glob: false,
	expanded: false,
	tilde: text.startsWith("~"),
	literalTilde: false,
});

function tokenize(source: string): Pipeline[] | null {
	if (source.length > MAX_LENGTH || HOSTILE.test(source)) return null;

	const pipelines: Pipeline[] = [];
	let commands: Command[] = [];
	let command: Command = { words: [], saves: [] };
	let op: Pipeline["op"] = null;
	/** An operator that still needs a command after it. */
	let pending: "&&" | "||" | "|" | null = null;
	/** A redirection waiting for its target. */
	let redirect: { fd: string; kind: ">" | "<" } | null = null;
	let word: Word | null = null;
	let started = false;
	let i = 0;

	const open = (): Word => (word ??= { ...plain(""), tilde: false });

	const endWord = (): boolean => {
		if (!word) return true;
		const done: Word = word;
		word = null;
		if (climbs(done.text)) return false;
		// In some shells `.*` and `.?` match `..`, the folder above.
		if (done.glob && done.text.split("/").some((part) => /^\.[^/]*[*?[]/.test(part))) return false;
		if (redirect) {
			const { fd, kind } = redirect;
			redirect = null;
			if (done.text === "/dev/null") return true;
			// Only plain input and output name a file. Devices (and bash's
			// /dev/tcp network paths) are never that.
			if (done.glob || /(^|\/)(dev|proc)(\/|$)/.test(done.text)) return false;
			if (kind === "<") {
				if (command.input) return false;
				command.input = done;
				return true;
			}
			if (fd !== "" && fd !== "1") return false;
			command.saves.push(done);
			return true;
		}
		command.words.push(done);
		return true;
	};

	const endCommand = (): boolean => {
		if (!endWord() || redirect) return false;
		if (command.words.length === 0) return false;
		commands.push(command);
		command = { words: [], saves: [] };
		started = false;
		return true;
	};

	const endPipeline = (next: Pipeline["op"]): boolean => {
		if (!endCommand()) return false;
		pipelines.push({ op, commands });
		commands = [];
		op = next;
		return true;
	};

	const empty = () => !word && !redirect && !started && command.words.length === 0;

	/** `$HOME` and `$PWD` only; any other expansion is unreadable. */
	const dollar = (inQuotes: boolean): boolean => {
		const rest = source.slice(i);
		const match = /^\$(?:(HOME|PWD)(?![A-Za-z0-9_])|\{(HOME|PWD)\})/.exec(rest);
		const target = open();
		if (match) {
			// `~` and `.` only stand for a whole path segment: `$HOME.old` is not `~.old`.
			// A `:` after it is a modifier in zsh.
			const after = rest.slice(match[0].length).replace(/^["']+/, "");
			if (!/(^|[=:])$/.test(target.text) || !/^($|[/\s;|&<>])/.test(after)) return false;
			target.text += (match[1] ?? match[2]) === "HOME" ? "~" : ".";
			target.expanded = true;
			i += match[0].length;
			return true;
		}
		const next = source[i + 1];
		const literal = inQuotes
			? next === '"' || !/[A-Za-z0-9_{(*@#?$!\-[]/.test(next ?? " ")
			: !/[A-Za-z0-9_{(*@#?$!\-['"\\]/.test(next ?? " ");
		if (!literal) return false;
		target.text += "$";
		i += 1;
		return true;
	};

	while (i < source.length) {
		const c = source[i];
		const next = source[i + 1];

		if (c === " " || c === "\t") {
			if (!endWord()) return null;
			i += 1;
		} else if (c === "\n") {
			if (!endWord() || redirect) return null;
			// A newline after an operator, or on an empty line, ends nothing.
			if (!empty()) {
				if (!endPipeline(";")) return null;
			}
			i += 1;
		} else if (c === "#" && !word) {
			while (i < source.length && source[i] !== "\n") i += 1;
		} else if (c === "\\") {
			if (next === undefined) return null;
			if (next === "\n") {
				i += 2;
				continue;
			}
			// Probably a Windows path: not what a POSIX shell would do with it.
			if (/[\p{L}\p{N}]/u.test(next)) return null;
			const target = open();
			if (target.text === "" && next === "~") target.literalTilde = true;
			target.text += next;
			target.quoted = true;
			started = true;
			i += 2;
		} else if (c === "'") {
			const end = source.indexOf("'", i + 1);
			if (end < 0) return null;
			const body = source.slice(i + 1, end);
			const target = open();
			if (target.text === "" && body.startsWith("~")) target.literalTilde = true;
			target.text += body;
			target.quoted = true;
			started = true;
			i = end + 1;
		} else if (c === '"') {
			const target = open();
			target.quoted = true;
			started = true;
			i += 1;
			if (target.text === "" && source[i] === "~") target.literalTilde = true;
			for (;;) {
				const q = source[i];
				if (q === undefined || q === "`") return null;
				if (q === '"') break;
				if (q === "\\" && '$`"\\\n'.includes(source[i + 1] ?? " ")) {
					if (source[i + 1] !== "\n") target.text += source[i + 1];
					i += 2;
				} else if (q === "$") {
					if (!dollar(true)) return null;
				} else {
					target.text += q;
					i += 1;
				}
			}
			i += 1;
		} else if (c === "$") {
			started = true;
			if (!dollar(false)) return null;
		} else if (c === "`" || c === "(" || c === ")" || c === "{" || c === "}") {
			return null;
		} else if (c === ";") {
			if (next === ";" || pending === "|" || empty()) return null;
			if (!endPipeline(";")) return null;
			pending = null;
			i += 1;
		} else if (c === "|") {
			if (next === "&") return null;
			if (next === "|") {
				if (!endPipeline("||")) return null;
				pending = "||";
				i += 2;
			} else {
				if (!endCommand()) return null;
				pending = "|";
				i += 1;
			}
		} else if (c === "&") {
			if (next === "&") {
				if (!endPipeline("&&")) return null;
				pending = "&&";
				i += 2;
			} else if (next === ">") {
				// dash reads `a &>f` as `a & >f`: only silencing, at the very end.
				const silence = /^&>>?[ \t]*\/dev\/null(?=\s*$)/.exec(source.slice(i));
				if (!silence || !endWord() || redirect) return null;
				command.silenced = true;
				started = true;
				i += silence[0].length;
			} else return null;
		} else if (c === ">" || c === "<") {
			let fd = "";
			const before = word as Word | null;
			if (before && !before.quoted && /^\d+$/.test(before.text)) {
				fd = before.text;
				word = null;
			}
			if (!endWord() || redirect) return null;
			started = true;
			if (c === ">") {
				if (next === "&") {
					if (fd !== "2" || source[i + 2] !== "1") return null;
					if (!/^[\s;|&]?$/.test(source[i + 3] ?? "")) return null;
					i += 3;
					continue;
				}
				if (next === "|" || next === "(") return null;
				redirect = { fd, kind: ">" };
				i += next === ">" ? 2 : 1;
			} else {
				// zsh reads `<1-9>` as a pattern for numbers.
				if (/^<\d*-\d*>/.test(source.slice(i))) return null;
				if (next === "<" || next === ">" || next === "(" || next === "&") return null;
				if (fd !== "" && fd !== "0") return null;
				redirect = { fd, kind: "<" };
				i += 1;
			}
		} else {
			// `!` negates or recalls history; only find takes it, as a word of its own.
			if (
				c === "!" &&
				(word ||
					redirect ||
					!/^[ \t]?$/.test(next ?? "") ||
					!command.words.some((w) => /(^|\/)find$/.test(w.text)))
			)
				return null;
			// Special to zsh (extended globbing) inside a word, but not to sh. A git
			// revision (`HEAD~1`, `HEAD^`) is let through.
			const inWord = word as Word | null;
			if (c === "#" && inWord) return null;
			if (
				(c === "^" || (c === "~" && inWord)) &&
				!(
					/[A-Za-z0-9]$/.test(inWord?.text ?? "") &&
					/^\d*($|[\s;|&]|\.\.)/.test(source.slice(i + 1))
				)
			)
				return null;
			if (c === "*" && next === "*") return null;
			const target = open();
			started = true;
			if (target.text === "" && !target.quoted) {
				if (c === "~") target.tilde = true;
				// zsh replaces `=name` with the program's path.
				if (c === "=") return null;
			}
			if (c === "*" || c === "?" || c === "[") {
				target.glob = true;
				if (target.text === "") target.leadingGlob = true;
			}
			target.text += c;
			i += 1;
		}
		if (word || command.words.length > 0) pending = null;
	}

	if (!endWord() || redirect) return null;
	if (empty()) {
		if (pending) return null;
	} else if (!endPipeline(null)) return null;
	return pipelines.length > 0 ? pipelines : null;
}

// ---------------------------------------------------------------------------
// Names

const currentFolder = () => m["chat.approval.do.current_folder"]();
const homeFolder = () => m["chat.approval.do.home_folder"]();

/** Nothing invisible or reordering, no quotation marks, no unfilled variable. */
function readable(name: string | Word): string | null {
	const word = typeof name === "string" ? null : name;
	let value = typeof name === "string" ? name : name.text;
	if (word?.literalTilde) value = `./${value}`;
	if (!value) return null;
	if (/(?! )[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\p{Quotation_Mark}`$]/u.test(value))
		return null;
	return value;
}

const quote = (name: string) =>
	/^[\p{L}\p{M}\p{N}._~/@:+=,%*?[\]…-]+$/u.test(name) ? name : `"${name}"`;

/**
 * A file, host, package or script name as the sentence shows it, whole, or
 * null when it could mislead or is too long to show.
 */
function show(name: string | Word): string | null {
	const value = readable(name);
	if (value === null || [...value].length > MAX_WHOLE_NAME) return null;
	return value === "." || value === "./" ? currentFolder() : quote(value);
}

/** A path with its middle left out: the first parts and the last one stay. */
function shorten(value: string): string {
	if ([...value].length <= MAX_NAME) return value;
	const parts = value.replace(/\/+$/, "").split("/");
	// With `..` left out, the rest would read as another place.
	if (parts.includes("..")) return value;
	let out = value;
	if (parts.length > 3) out = `${parts.slice(0, 2).join("/")}/…/${parts[parts.length - 1]}`;
	const chars = [...out];
	if (chars.length <= MAX_NAME) return out;
	const half = (MAX_NAME - 2) >> 1;
	return `${chars.slice(0, half + 1).join("")}…${chars.slice(-half).join("")}`;
}

/** A name that is only read may be shortened. */
function showRead(name: string | Word): string | null {
	const value = readable(name);
	if (value === null) return null;
	// Never shortened, so bounded here.
	if (value.split("/").includes("..") && [...value].length > MAX_WHOLE_NAME) return null;
	return value === "." || value === "./" ? currentFolder() : quote(shorten(value));
}

function showAll(words: (Word | string)[], one = show): string[] | null {
	const out: string[] = [];
	for (const word of words) {
		const name = one(word);
		if (name === null) return null;
		out.push(name);
	}
	return out;
}

const MAX_LISTED = 4;

/** Set while rendering a command that also changes, sends or runs something. */
let everyName = false;

/** Two shortened names that look alike may be two files. */
const distinct = (names: string[]) =>
	names.filter((name, i) => name.includes("…") || names.indexOf(name) === i);

/** The first names, then how many more. Only for reading and listing files. */
function list(names: string[]): string {
	const unique = distinct(names);
	if (everyName && unique.length > MAX_LISTED) throw new Unsayable();
	const head = unique.slice(0, MAX_LISTED).join(", ");
	return unique.length > MAX_LISTED
		? head + m["chat.approval.title.and_more"]({ count: unique.length - MAX_LISTED })
		: head;
}

/** Thrown while rendering when a sentence would have to leave something out. */
class Unsayable extends Error {}

/** Every name, for anything that changes, sends or runs them: none may be hidden. */
function listAll(names: string[]): string {
	if (distinct(names).length > MAX_LISTED) throw new Unsayable();
	return list(names);
}

// ---------------------------------------------------------------------------
// Actions

interface Place {
	kind: "folder" | "vm" | "container" | "host" | "admin";
	name: string;
}

interface Action {
	/** Reads, searches and listings in a row are merged into one list of files. */
	kind: "read" | "search" | "list" | "print" | "other";
	text: () => string;
	names: string[];
	tags: RiskTag[];
	places: Place[];
	/** Brings something from the network: what it may be piped into is limited. */
	fetch?: boolean;
}

interface Env {
	places: Place[];
	depth: number;
	/** The command's input is the output of another one. */
	piped: boolean;
	/** Nothing runs or is written after this. */
	last: boolean;
}

function act(env: Env, text: () => string, tags: RiskTag[] = []): Action {
	return { kind: "other", text, names: [], tags, places: env.places };
}

function reading(env: Env, kind: "read" | "search" | "list", names: string[]): Action[] {
	if (names.length === 0) return [];
	const text = () => "";
	return [{ kind, text, names, tags: [], places: env.places }];
}

const printing = (env: Env): Action => ({
	...act(env, () => m["chat.approval.do.print"]()),
	kind: "print",
});

const writing = (env: Env, made: () => string): Action => act(env, made, ["changes"]);

// ---------------------------------------------------------------------------
// Flags

interface FlagSpec {
	/** Short flags without a value, as one string of letters. */
	bool?: string;
	/** Short flags that take a value. */
	val?: string;
	/** Long flags without a value (`--name`). */
	long?: string[];
	/** Long flags with a value (`--name=v` or `--name v`). */
	longVal?: string[];
	/** Long flags whose value is optional and only attached with `=`. */
	longOpt?: string[];
	/** Long flags taking a number, only attached with `=`. */
	longNum?: string[];
	/** Short flags whose optional value is digits, and only attached. */
	optional?: string;
	/** Flags whose value must be a number. */
	numeric?: string[];
	/** Flags whose separate value may start with `-`. */
	dashed?: string[];
	/** `-20` is a count. */
	count?: boolean;
	/** Flags end at the first operand (wrappers). */
	leading?: boolean;
}

interface Parsed {
	flags: { name: string; value?: Word }[];
	args: Word[];
}

function flagsOf(words: Word[], spec: FlagSpec): Parsed | null {
	const flags: Parsed["flags"] = [];
	const args: Word[] = [];
	// A separate value that looks like a flag may be read as one, when the
	// program takes the value as optional.
	const separate = (name: string, value: Word | undefined): Word | null =>
		!value || (/^-./.test(value.text) && !spec.dashed?.includes(name)) ? null : value;
	// A pattern may become the name of a file, which then says something else.
	const fits = (name: string, value: Word) =>
		(!value.glob || /^(include|exclude|exclude-dir|glob)$/.test(name)) &&
		(!spec.numeric?.includes(name) || /^\d+$/.test(value.text));
	for (let i = 0; i < words.length; i += 1) {
		const word = words[i];
		const text = word.text;
		if (text === "--") {
			args.push(...words.slice(i + 1));
			break;
		}
		if (text === "-" || !text.startsWith("-")) {
			if (spec.leading) {
				args.push(...words.slice(i));
				break;
			}
			args.push(word);
		} else if (text.startsWith("--")) {
			const eq = text.indexOf("=");
			const name = eq < 0 ? text.slice(2) : text.slice(2, eq);
			const value = eq < 0 ? undefined : { ...word, text: text.slice(eq + 1), tilde: false };
			if (spec.longVal?.includes(name)) {
				const taken = value ?? separate(name, words[++i]);
				if (!taken || !fits(name, taken)) return null;
				flags.push({ name, value: taken });
			} else if (spec.longNum?.includes(name)) {
				if (!value || !/^\d+$/.test(value.text)) return null;
				flags.push({ name, value });
			} else if (value?.glob) return null;
			else if (spec.longOpt?.includes(name)) flags.push({ name, value });
			else if (spec.long?.includes(name) && !value) flags.push({ name });
			else return null;
		} else if (spec.count && /^-\d+$/.test(text)) {
			flags.push({ name: "count" });
		} else {
			for (let j = 1; j < text.length; j += 1) {
				const letter = text[j];
				if (spec.optional?.includes(letter) && /^\d*$/.test(text.slice(j + 1))) {
					flags.push({ name: letter });
					break;
				}
				if (spec.val?.includes(letter)) {
					const attached = text.slice(j + 1);
					const taken = attached
						? { ...word, text: attached, tilde: false }
						: separate(letter, words[++i]);
					if (!taken || !fits(letter, taken)) return null;
					flags.push({ name: letter, value: taken });
					break;
				}
				if (!spec.bool?.includes(letter)) return null;
				flags.push({ name: letter });
			}
		}
	}
	return { flags, args };
}

const has = (parsed: Parsed, ...names: string[]) =>
	parsed.flags.some((f) => names.includes(f.name));
const valuesOf = (parsed: Parsed, ...names: string[]) =>
	parsed.flags.filter((f) => names.includes(f.name) && f.value).map((f) => f.value as Word);

type Reader = (rest: Word[], env: Env) => Action[] | null;

// ---------------------------------------------------------------------------
// Reading files

/** A program that reads its operands, or its input when it has none. */
function readsFiles(spec: FlagSpec): Reader {
	return (rest, env) => {
		const parsed = flagsOf(rest, spec);
		if (!parsed) return null;
		// `+cmd` is a command to less, and an old count to tail.
		if (parsed.args.some((w) => w.text.startsWith("+"))) return null;
		const names = showAll(
			parsed.args.filter((w) => w.text !== "-"),
			showRead
		);
		return names && reading(env, "read", names);
	};
}

const grep: Reader = (rest, env) => {
	const parsed = flagsOf(rest, {
		bool: "EFGPivnclLowxqshHrRIaz",
		val: "efmABC",
		long: [
			"recursive",
			"line-number",
			"ignore-case",
			"invert-match",
			"word-regexp",
			"line-regexp",
			"count",
			"files-with-matches",
			"files-without-match",
			"only-matching",
			"quiet",
			"silent",
			"no-messages",
			"no-filename",
			"with-filename",
			"fixed-strings",
			"extended-regexp",
			"perl-regexp",
			"basic-regexp",
		],
		longVal: [
			"regexp",
			"file",
			"max-count",
			"after-context",
			"before-context",
			"include",
			"exclude",
			"exclude-dir",
			"binary-files",
		],
		longOpt: ["color", "colour"],
		longNum: ["context"],
		dashed: ["e", "regexp"],
		count: true,
	});
	if (!parsed) return null;
	const given = has(parsed, "e", "regexp", "f", "file");
	if (!given && parsed.args[0]?.glob) return null;
	const operands = given ? parsed.args : parsed.args.slice(1);
	if (!given && parsed.args.length === 0) return null;
	const patternFiles = showAll(
		valuesOf(parsed, "f", "file").filter((w) => w.text !== "-"),
		showRead
	);
	const names = showAll(
		operands.filter((w) => w.text !== "-"),
		showRead
	);
	if (!patternFiles || !names) return null;
	const recursive = has(parsed, "r", "R", "recursive");
	if (recursive && operands.length === 0) names.push(currentFolder());
	const searched =
		recursive || names.some((n) => n === currentFolder() || /^(\.\.|~)$|\/"?$/.test(n));
	return [
		...reading(env, "read", patternFiles),
		...reading(env, searched ? "search" : "read", names),
	];
};

const rg: Reader = (rest, env) => {
	const parsed = flagsOf(rest, {
		bool: "inlcowxFvSsHINuU",
		val: "egtTmABCM",
		long: [
			"hidden",
			"no-ignore",
			"files",
			"ignore-case",
			"smart-case",
			"line-number",
			"no-heading",
			"files-with-matches",
			"count",
			"fixed-strings",
			"word-regexp",
			"invert-match",
		],
		longVal: ["glob", "type", "type-not", "max-count", "context", "max-depth", "color"],
	});
	if (!parsed) return null;
	const listing = has(parsed, "files");
	const given = listing || has(parsed, "e");
	if (!given && (parsed.args.length === 0 || parsed.args[0].glob)) return null;
	const operands = given ? parsed.args : parsed.args.slice(1);
	const names = showAll(
		operands.filter((w) => w.text !== "-"),
		showRead
	);
	if (!names) return null;
	if (operands.length === 0 && (listing || !env.piped)) names.push(currentFolder());
	return reading(env, listing ? "list" : "search", names);
};

const jq: Reader = (rest, env) => {
	// --arg and --argjson take two words; take them out before reading flags.
	const words: Word[] = [];
	for (let i = 0; i < rest.length; i += 1) {
		if (rest[i].text === "--arg" || rest[i].text === "--argjson") {
			if (i + 2 >= rest.length || rest[i + 1].glob || rest[i + 2].glob) return null;
			i += 2;
		} else words.push(rest[i]);
	}
	// After `--`, or with `--args`, operands stop being files.
	if (words.some((w) => w.text === "--")) return null;
	const parsed = flagsOf(words, {
		bool: "rcnesSRMCj",
		long: [
			"raw-output",
			"compact-output",
			"slurp",
			"exit-status",
			"sort-keys",
			"null-input",
			"raw-input",
			"tab",
		],
		longVal: ["indent"],
	});
	if (!parsed || parsed.args.length === 0) return null;
	const [program, ...files] = parsed.args;
	if (program.glob) return null;
	// The environment and other files can be read from inside the program.
	if (/\benv\b|\$ENV|\bimport\b|\binclude\b|modulemeta/.test(program.text)) return null;
	const names = showAll(
		files.filter((w) => w.text !== "-"),
		showRead
	);
	return names && reading(env, "read", names);
};

/** Only sed scripts that print, delete lines or substitute. `w`, `e`, `r` and
 * the like write files or run programs. */
function harmlessSed(script: string): boolean {
	let i = 0;
	/** In a pattern, a `[…]` holds the delimiter as an ordinary character for
	 * some seds: it must close, with no delimiter or backslash inside. */
	const bracket = (delimiter: string): boolean => {
		const match = /^\[\^?\]?(\[:[a-z]+:\]|[^\][\\\n])*\]/.exec(script.slice(i));
		if (!match || match[0].includes(delimiter)) return false;
		i += match[0].length;
		return true;
	};
	const delimited = (delimiter: string, pattern: boolean): boolean => {
		for (; i < script.length; i += 1) {
			if (script[i] === "\n") return false;
			if (pattern && script[i] === "[") {
				if (!bracket(delimiter)) return false;
				i -= 1;
			} else if (script[i] === "\\") i += 1;
			else if (script[i] === delimiter) {
				i += 1;
				return true;
			}
		}
		return false;
	};
	const address = (): boolean => {
		const number = /^(\d+|\$)/.exec(script.slice(i));
		if (number) {
			i += number[0].length;
			return true;
		}
		if (script[i] !== "/") return false;
		i += 1;
		return delimited("/", true);
	};
	while (i < script.length) {
		if (/[\s;]/.test(script[i])) {
			i += 1;
			continue;
		}
		if (script[i] === "s") {
			const delimiter = script[i + 1];
			if (!delimiter || /[A-Za-z0-9\\\s[\]]/.test(delimiter)) return false;
			i += 2;
			if (!delimited(delimiter, true) || !delimited(delimiter, false)) return false;
			i += /^[gIip0-9]*/.exec(script.slice(i))?.[0].length ?? 0;
		} else {
			if (!address()) return false;
			if (script[i] === ",") {
				i += 1;
				if (!address()) return false;
			}
			if (script[i] !== "p" && script[i] !== "d") return false;
			i += 1;
		}
		while (script[i] === " " || script[i] === "\t") i += 1;
		if (i < script.length && script[i] !== ";" && script[i] !== "\n") return false;
	}
	return true;
}

const sed: Reader = (rest, env) => {
	const parsed = flagsOf(rest, {
		bool: "nErszu",
		val: "e",
		long: ["quiet", "silent", "regexp-extended", "null-data", "separate"],
		longVal: ["expression"],
	});
	if (!parsed) return null;
	const scripts = valuesOf(parsed, "e", "expression");
	let files = parsed.args;
	if (scripts.length === 0) {
		if (files.length === 0) return null;
		scripts.push(files[0]);
		files = files.slice(1);
	}
	if (!scripts.every((s) => !s.glob && harmlessSed(s.text))) return null;
	const names = showAll(
		files.filter((w) => w.text !== "-"),
		showRead
	);
	return names && reading(env, "read", names);
};

const awk: Reader = (rest, env) => {
	const parsed = flagsOf(rest, { val: "Fv", leading: true });
	if (!parsed || parsed.args.length === 0) return null;
	const [program, ...files] = parsed.args;
	if (program.glob) return null;
	if (/[|>@]|system|getline|ENVIRON|SYMTAB|close|fflush|ARGV/.test(program.text)) return null;
	// `name=value` operands set variables, and flags after the program are files.
	if (files.some((w) => /^([A-Za-z_]\w*=|-.)/.test(w.text))) return null;
	const names = showAll(
		files.filter((w) => w.text !== "-"),
		showRead
	);
	return names && reading(env, "read", names);
};

const tr: Reader = (rest) => {
	const parsed = flagsOf(rest, { bool: "dscC" });
	return parsed && parsed.args.length <= 2 ? [] : null;
};

const uniq: Reader = (rest, env) => {
	const parsed = flagsOf(rest, { bool: "cdui", val: "fsw" });
	// A second operand is written to, and a pattern can become two.
	if (!parsed || parsed.args.length > 1 || parsed.args.some((w) => w.glob)) return null;
	const names = showAll(
		parsed.args.filter((w) => w.text !== "-"),
		showRead
	);
	return names && reading(env, "read", names);
};

// ---------------------------------------------------------------------------
// Listing and system information

function listing(env: Env, operands: Word[]): Action[] | null {
	const names = showAll(operands, showRead);
	if (!names) return null;
	if (names.length === 0) names.push(currentFolder());
	return reading(env, "list", names);
}

function lists(spec: FlagSpec): Reader {
	return (rest, env) => {
		const parsed = flagsOf(rest, spec);
		return parsed && listing(env, parsed.args);
	};
}

const ls: Reader = (rest, env) => {
	const actions = lists({
		bool: "aAlhRtrS1dFGinosXpcuU",
		long: ["all", "almost-all", "human-readable", "recursive", "group-directories-first"],
		longVal: ["sort", "time"],
		longOpt: ["color"],
	})(rest, env);
	// Its operands may be files, not folders.
	return (
		actions &&
		actions.map((a) =>
			a.names.every((n) => n === currentFolder())
				? a
				: act(env, () => m["chat.approval.do.list_names"]({ names: list(a.names) }))
		)
	);
};

const find: Reader = (rest, env) => {
	let i = 0;
	const paths: Word[] = [];
	while (i < rest.length && !/^(-|!$)/.test(rest[i].text)) paths.push(rest[i++]);
	const valued = /^-(name|iname|path|type|maxdepth|mindepth|newer|mtime|mmin|size)$/;
	for (; i < rest.length; i += 1) {
		const text = rest[i].text;
		if (valued.test(text)) {
			if (++i >= rest.length) return null;
		} else if (!/^(-not|!|-empty|-print|-o)$/.test(text)) return null;
	}
	return listing(env, paths);
};

const system = (env: Env) => [act(env, () => m["chat.approval.do.system"]())];

function informs(spec: FlagSpec, operand?: RegExp): Reader {
	return (rest, env) => {
		const parsed = flagsOf(rest, spec);
		if (!parsed || !parsed.args.every((w) => operand?.test(w.text))) return null;
		return system(env);
	};
}

const environment = (env: Env) => [act(env, () => m["chat.approval.do.environment"]())];

// ---------------------------------------------------------------------------
// Changing files

type Sentence = (names: string) => string;

/** mkdir and touch. */
function creates(spec: FlagSpec, one: Sentence, several: Sentence): Reader {
	return (rest, env) => {
		const parsed = flagsOf(rest, spec);
		const names = parsed && showAll(parsed.args);
		if (!names?.length || names.includes(currentFolder())) return null;
		const text = names.length > 1 ? several : one;
		return [writing(env, () => text(listAll(names)))];
	};
}

function transfers(spec: FlagSpec, text: (from: string, to: string) => string): Reader {
	return (rest, env) => {
		const parsed = flagsOf(rest, spec);
		const names = parsed && showAll(parsed.args);
		if (!names || names.length < 2) return null;
		const to = names[names.length - 1];
		const from = names.slice(0, -1);
		return [writing(env, () => text(listAll(from), to))];
	};
}

function deletes(env: Env, words: Word[], folder: boolean, recursive: boolean): Action[] | null {
	const shown = showAll(words);
	if (!shown?.length) return null;
	const names = shown.map((n) => (n === "~" || n === "~/" ? homeFolder() : n));
	const whole = names.some((n) => n === currentFolder() || n === homeFolder());
	// The folder one is in, or the home folder, only ever as a whole.
	if (whole && (names.length > 1 || !recursive)) return null;
	const several = names.length > 1 || words.some((w) => w.glob);
	const text = () => {
		if (whole) return m["chat.approval.do.delete_all"]({ name: names[0] });
		if (!several)
			return folder
				? m["chat.approval.title.delete_folder"]({ name: names[0] })
				: m["chat.approval.title.delete_file"]({ name: names[0] });
		return folder
			? m["chat.approval.do.delete_folders"]({ names: listAll(names) })
			: m["chat.approval.do.delete_files"]({ names: listAll(names) });
	};
	return [act(env, text, ["deletes"])];
}

const rm: Reader = (rest, env) => {
	const parsed = flagsOf(rest, { bool: "rRfvid", long: ["recursive", "force", "verbose", "dir"] });
	if (!parsed) return null;
	const recursive = has(parsed, "r", "R", "recursive");
	const folder =
		recursive || has(parsed, "d", "dir") || parsed.args.some((w) => w.text.endsWith("/"));
	return deletes(env, parsed.args, folder, recursive);
};

const rmdir: Reader = (rest, env) => {
	const parsed = flagsOf(rest, { bool: "v" });
	return parsed && deletes(env, parsed.args, true, false);
};

const chmod: Reader = (rest, env) => {
	// `-x` is a mode here, not a flag.
	const removing = (w: Word) => /^-[rwxXst]+$/.test(w.text);
	const parsed = flagsOf(
		rest.filter((w) => !removing(w)),
		{ bool: "Rvf", long: ["recursive"] }
	);
	if (!parsed || (!rest.some(removing) && parsed.args[0]?.glob)) return null;
	const operands = rest.some(removing) ? parsed.args : parsed.args.slice(1);
	const names = showAll(operands);
	if (!names?.length) return null;
	const recursive = has(parsed, "R", "recursive");
	if (names.includes(currentFolder())) {
		if (names.length > 1) return null;
		return [
			writing(env, () =>
				recursive
					? m["chat.approval.do.permissions_here_inside"]()
					: m["chat.approval.do.permissions_here"]()
			),
		];
	}
	return [
		writing(env, () =>
			recursive
				? m["chat.approval.do.permissions_inside"]({ names: listAll(names) })
				: m["chat.approval.do.permissions"]({ names: listAll(names) })
		),
	];
};

const tee: Reader = (rest, env) => {
	const parsed = flagsOf(rest, { bool: "ai", long: ["append"] });
	const names = parsed && showAll(parsed.args.filter((w) => w.text !== "-"));
	if (!names) return null;
	return names.length
		? [writing(env, () => m["chat.approval.do.save"]({ name: listAll(names) }))]
		: [];
};

// ---------------------------------------------------------------------------
// Network

const HOST = /^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9][A-Za-z0-9._-]*$/;

const hostOf = (url: string): string | null =>
	/^https?:\/\/([A-Za-z0-9.-]+(?::\d+)?)(?:[/?#]\S*)?$/.exec(url)?.[1] ?? null;

function networkAction(env: Env, text: () => string, extra: RiskTag[] = []): Action {
	return act(env, text, ["network", ...extra]);
}

/** The name a download is saved under: the last part of the address. */
function downloaded(env: Env, url: string): Action | null {
	const path = /^https?:\/\/[^/?#]+\/([^?#]*)$/.exec(url)?.[1];
	const last = path?.split("/").pop() ?? "";
	// Anything else may be decoded or renamed on the way to disk.
	if (!/^[A-Za-z0-9._-]+$/.test(last) || /^\.\.?$/.test(last)) return null;
	const name = show(last);
	return name === null
		? null
		: act(env, () => m["chat.approval.do.save_download"]({ name }), ["changes"]);
}

function saved(env: Env, target: Word): Action | null {
	const name = /^\/dev\//.test(target.text) ? null : show(target);
	return name === null ? null : act(env, () => m["chat.approval.do.save"]({ name }), ["changes"]);
}

const curl: Reader = (rest, env) => {
	const data = ["data", "data-raw", "data-binary", "data-ascii", "data-urlencode", "json"];
	const parsed = flagsOf(rest, {
		bool: "sSfLiIvgO",
		val: "oHAXdFTwm",
		long: [
			"silent",
			"show-error",
			"fail",
			"fail-with-body",
			"location",
			"include",
			"head",
			"verbose",
			"compressed",
			"remote-name",
		],
		longVal: [
			...data,
			"form",
			"form-string",
			"upload-file",
			"output",
			"header",
			"user-agent",
			"request",
			"write-out",
			"max-time",
			"connect-timeout",
			"retry",
		],
	});
	if (!parsed || parsed.args.length !== 1) return null;
	const url = parsed.args[0].text;
	const host = hostOf(url);
	// `{…}` and `[…]` make curl fetch several addresses.
	if (!host || show(host) === null || /[{}[\]]/.test(url)) return null;

	const files: Word[] = [];
	const file = (from: Word, path: string): boolean => {
		// curl expands these into several files.
		if (/[{[,]/.test(path)) return false;
		if (path !== "-" && path !== ".") files.push({ ...from, text: path, tilde: false });
		return path !== "";
	};
	let sends = false;
	const actions: (Action | null)[] = [];
	for (const { name, value } of parsed.flags) {
		if (name === "O" || name === "remote-name") actions.push(downloaded(env, url));
		if (!value) continue;
		const text = value.text;
		if (name === "H" || name === "header") {
			if (text.startsWith("@")) return null;
		} else if (name === "w" || name === "write-out") {
			if (text.startsWith("@") || text.includes("%output")) return null;
		} else if (name === "o" || name === "output") {
			// `#1` is filled in from the address.
			if (text.includes("#")) return null;
			if (text !== "-" && text !== "/dev/null") actions.push(saved(env, value));
		} else if (name === "X" || name === "request") {
			if (text === "POST") sends = true;
			else if (text !== "GET" && text !== "HEAD") return null;
		} else if (name === "T" || name === "upload-file") {
			sends = true;
			if (!file(value, text)) return null;
		} else if (name === "F" || name === "form") {
			sends = true;
			// `;headers=@file` reads a second file.
			if (/headers\s*=/i.test(text)) return null;
			const upload = /^[^=]*=[@<](.*)$/s.exec(text);
			if (upload) {
				const [path, ...options] = upload[1].split(";");
				if (!options.every((o) => /^(type|filename)=[^,@<]*$/.test(o))) return null;
				if (!file(value, path)) return null;
			}
		} else if (name === "data-urlencode") {
			sends = true;
			const at = /^[^=@]*@(.*)$/s.exec(text);
			if (at && !file(value, at[1])) return null;
		} else if (name === "d" || (data.includes(name) && name !== "data-raw")) {
			sends = true;
			if (text.startsWith("@") && !file(value, text.slice(1))) return null;
		} else if (name === "data-raw" || name === "form-string") sends = true;
	}
	const names = showAll(files);
	if (!names || actions.includes(null)) return null;
	const main = networkAction(env, () => {
		if (names.length === 1) return m["chat.approval.do.send_file"]({ name: names[0], host });
		if (names.length > 1) return m["chat.approval.do.send_files"]({ names: listAll(names), host });
		return sends
			? m["chat.approval.do.send_data"]({ host })
			: m["chat.approval.do.fetch"]({ host });
	});
	return [main, ...(actions as Action[])].map((a) => ({ ...a, fetch: true }));
};

const wget: Reader = (rest, env) => {
	const words = rest.filter((w) => w.text !== "-nv");
	const parsed = flagsOf(words, { bool: "q", val: "O", long: ["quiet", "no-verbose"] });
	if (!parsed || parsed.args.length !== 1) return null;
	const url = parsed.args[0].text;
	const host = hostOf(url);
	if (!host || show(host) === null || /[{}[\]]/.test(url)) return null;
	const outputs = valuesOf(parsed, "O");
	if (outputs.length > 1) return null;
	const actions: (Action | null)[] = [
		networkAction(env, () => m["chat.approval.do.fetch"]({ host })),
	];
	const output = outputs[0];
	if (!output) actions.push(downloaded(env, url));
	else if (output.text !== "-" && output.text !== "/dev/null") actions.push(saved(env, output));
	if (actions.includes(null)) return null;
	return (actions as Action[]).map((a) => ({ ...a, fetch: true }));
};

const copied = (from: string, to: string) =>
	to === currentFolder()
		? m["chat.approval.do.copy_here"]({ from })
		: m["chat.approval.do.copy"]({ from, to });

/** scp and rsync: which side is another computer, and what goes where. */
function copies(env: Env, operands: Word[], tags: RiskTag[]): Action | null {
	if (operands.length < 2) return null;
	const sides = operands.map((word) => {
		const colon = word.text.indexOf(":");
		const slash = word.text.indexOf("/");
		if (colon < 0 || (slash >= 0 && slash < colon)) return { word, host: null, path: word.text };
		return { word, host: word.text.slice(0, colon), path: word.text.slice(colon + 1) };
	});
	for (const side of sides) {
		if (side.host === null) continue;
		// The other computer's shell reads this path again.
		if (!HOST.test(side.host) || /^(scp|rsync)$/i.test(side.host)) return null;
		if (side.path.startsWith("//")) return null;
		if (!/^[\p{L}\p{N}._~/@+=,%*?[\]-]*$/u.test(side.path)) return null;
	}
	const target = sides[sides.length - 1];
	const sources = sides.slice(0, -1);
	const hosts = [...new Set(sources.map((s) => s.host))];
	if (hosts.length !== 1) return null;
	// An empty path, or ".", on the other computer is the home folder there.
	const atHome = (path: string) => path === "" || path === ".";
	const from = showAll(
		sources.map((s) => (s.host === null ? s.word : atHome(s.path) ? "~" : s.path))
	);
	const to =
		target.host === null ? show(target.word) : atHome(target.path) ? "" : show(target.path);
	const [fromHost] = hosts;
	const remote = fromHost ?? target.host;
	// "in the folder" would read as being about the other computer too.
	if (remote !== null && env.places.some((p) => p.kind === "folder")) return null;
	if (!from || to === null || (fromHost !== null && target.host !== null)) return null;
	const host = remote === null ? null : show(remote);
	if (remote !== null && host === null) return null;
	const text = () => {
		const names = listAll(from);
		if (host === null) return copied(names, to);
		if (fromHost !== null)
			return to === currentFolder()
				? m["chat.approval.do.copy_from_host_here"]({ from: names, host })
				: m["chat.approval.do.copy_from_host"]({ from: names, host, to });
		return to
			? m["chat.approval.do.copy_to_path"]({ from: names, to, host })
			: m["chat.approval.do.copy_to_host"]({ from: names, host });
	};
	return act(env, text, host === null ? ["changes"] : ["network", ...tags]);
}

const scp: Reader = (rest, env) => {
	const parsed = flagsOf(rest, { bool: "rpqC", val: "Pi" });
	if (!parsed) return null;
	const action = copies(env, parsed.args, ["changes"]);
	// Without another computer on one side this is not what scp is for.
	return action?.tags.includes("network") ? [action] : null;
};

const rsync: Reader = (rest, env) => {
	const parsed = flagsOf(rest, { bool: "avzhPrn" });
	if (!parsed || parsed.args.some((w) => w.text.includes("::"))) return null;
	const action = copies(env, parsed.args, ["changes"]);
	if (!action) return null;
	if (!has(parsed, "n")) return [action];
	const { text } = action;
	return [
		{
			...action,
			text: () => m["chat.approval.do.trial_run"]({ action: text() }),
			tags: action.tags.filter((t) => t !== "changes"),
		},
	];
};

// ---------------------------------------------------------------------------
// Git

const gitLook = (env: Env) => [act(env, () => m["chat.approval.do.git_look"]())];

/** Outside the repository `git diff` reads any file. */
const insideRepo = (words: Word[]) =>
	words.every((w) => !/^[/~]|(^|[/:])\.\.(\/|$)/.test(w.text) && !w.expanded);

function looks(spec: FlagSpec, operands = true): Reader {
	return (rest, env) => {
		const parsed = flagsOf(rest, spec);
		if (!parsed || (!operands && parsed.args.length > 0)) return null;
		return insideRepo(parsed.args) ? gitLook(env) : null;
	};
}

const HISTORY: FlagSpec = {
	bool: "pwq",
	val: "n",
	optional: "U",
	numeric: ["n", "max-count"],
	long: [
		"oneline",
		"stat",
		"graph",
		"all",
		"name-only",
		"name-status",
		"cached",
		"staged",
		"shortstat",
		"numstat",
		"no-color",
		"follow",
		"patch",
		"no-patch",
	],
	longVal: ["max-count", "since", "until", "author", "grep"],
	longOpt: ["color", "decorate", "format", "pretty", "unified", "abbrev-commit"],
	count: true,
};

const REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const BRANCH = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/;

/** `[remote [branch]]` */
function remoteOf(args: Word[]): { remote: string | null; branch: string | null } | null {
	if (args.length > 2) return null;
	if (args[0] && !REMOTE_NAME.test(args[0].text)) return null;
	if (args[1] && !BRANCH.test(args[1].text)) return null;
	const remote = args[0] ? show(args[0]) : null;
	const branch = args[1] ? show(args[1]) : null;
	if ((args[0] && remote === null) || (args[1] && branch === null)) return null;
	return { remote, branch };
}

function cloneSource(url: string): string | null {
	const match =
		/^https?:\/\/([A-Za-z0-9.-]+(?::\d+)?)\/([A-Za-z0-9._~/-]+)$/.exec(url) ??
		/^ssh:\/\/(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+(?::\d+)?)\/([A-Za-z0-9._~/-]+)$/.exec(url) ??
		/^[A-Za-z0-9._-]+@([A-Za-z0-9][A-Za-z0-9.-]*):([A-Za-z0-9._~/-]+)$/.exec(url);
	// The host is always shown whole; only the path is shortened.
	return match ? `${match[1]}/${shorten(match[2].replace(/^\//, ""))}` : null;
}

function branchAction(env: Env, name: Word | undefined, create: boolean): Action[] | null {
	const branch = name && BRANCH.test(name.text) ? show(name) : null;
	if (branch === null) return null;
	return [
		act(
			env,
			() =>
				create
					? m["chat.approval.do.git_new_branch"]({ name: branch })
					: m["chat.approval.do.git_switch"]({ name: branch }),
			["changes"]
		),
	];
}

const GIT: Record<string, Reader> = {
	status: looks({
		bool: "sb",
		long: ["short", "branch", "no-color"],
		longOpt: ["porcelain", "untracked-files"],
	}),
	diff: looks(HISTORY),
	log: looks(HISTORY),
	show: looks(HISTORY),
	blame: looks({ bool: "w", val: "L" }),
	"ls-files": looks({
		bool: "omcd",
		long: ["others", "modified", "cached", "deleted", "exclude-standard"],
	}),
	"rev-parse": looks({
		long: ["show-toplevel", "show-prefix", "git-dir", "is-inside-work-tree", "verify"],
		longOpt: ["abbrev-ref", "short"],
	}),
	branch: looks({ bool: "arv", long: ["list", "all", "remotes", "show-current"] }, false),
	remote: (rest, env) => {
		if (rest[0]?.text !== "get-url")
			return looks({ bool: "v", long: ["verbose"] }, false)(rest, env);
		return rest.length === 2 && REMOTE_NAME.test(rest[1].text) ? gitLook(env) : null;
	},
	tag: looks({ bool: "l", long: ["list"] }, false),
	stash: (rest, env) => (rest.length === 1 && rest[0].text === "list" ? gitLook(env) : null),
	add: (rest, env) => {
		const parsed = flagsOf(rest, { bool: "Au", long: ["all", "update"] });
		// `:/` and `:(…)` are pathspec magic, not names.
		if (!parsed || !insideRepo(parsed.args) || parsed.args.some((w) => w.text.startsWith(":")))
			return null;
		const all =
			parsed.args.some((w) => w.text === "." || w.text === "./") ||
			(parsed.args.length === 0 && parsed.flags.length > 0);
		if (all) return [act(env, () => m["chat.approval.do.git_stage"](), ["changes"])];
		const names = showAll(parsed.args);
		if (!names?.length) return null;
		return [writing(env, () => m["chat.approval.do.git_stage_files"]({ names: listAll(names) }))];
	},
	commit: (rest, env) => {
		const parsed = flagsOf(rest, { bool: "a", val: "m" });
		if (!parsed || parsed.args.length > 0) return null;
		return [act(env, () => m["chat.approval.do.git_commit"](), ["changes"])];
	},
	push: (rest, env) => {
		const parsed = flagsOf(rest, {
			bool: "uqvf",
			long: ["set-upstream", "quiet", "verbose", "force"],
			longOpt: ["force-with-lease"],
		});
		const to = parsed && remoteOf(parsed.args);
		if (!parsed || !to) return null;
		const force = has(parsed, "f", "force", "force-with-lease");
		const { remote, branch } = to;
		const text = () => {
			if (force && remote && branch)
				return m["chat.approval.do.git_force_push_branch"]({ branch, remote });
			if (force)
				return remote
					? m["chat.approval.do.git_force_push"]({ remote })
					: m["chat.approval.do.git_force_push_default"]();
			return remote
				? m["chat.approval.do.git_push"]({ remote })
				: m["chat.approval.do.git_push_default"]();
		};
		return [networkAction(env, text, ["changes"])];
	},
	pull: (rest, env) => {
		const parsed = flagsOf(rest, { bool: "q", long: ["ff-only", "quiet"] });
		const from = parsed && remoteOf(parsed.args);
		if (!from) return null;
		const { remote } = from;
		const text = () =>
			remote
				? m["chat.approval.do.git_pull"]({ remote })
				: m["chat.approval.do.git_pull_default"]();
		return [networkAction(env, text, ["changes"])];
	},
	fetch: (rest, env) => {
		const parsed = flagsOf(rest, { bool: "pq", long: ["all", "prune", "quiet", "tags"] });
		const from = parsed && remoteOf(parsed.args);
		if (!from) return null;
		const { remote } = from;
		const text = () =>
			remote
				? m["chat.approval.do.git_fetch"]({ remote })
				: m["chat.approval.do.git_fetch_default"]();
		return [networkAction(env, text)];
	},
	clone: (rest, env) => {
		const parsed = flagsOf(rest, {
			bool: "q",
			val: "b",
			long: ["quiet", "single-branch"],
			longVal: ["depth", "branch"],
		});
		if (!parsed || parsed.args.length < 1 || parsed.args.length > 2) return null;
		const source = cloneSource(parsed.args[0].text);
		// Quoted as any name; the length is already bounded by the shortening.
		const name = source && source.length <= MAX_WHOLE_NAME && readable(source) && quote(source);
		const into = parsed.args[1] ? show(parsed.args[1]) : "";
		if (!name || into === null) return null;
		const text = () =>
			into && into !== currentFolder()
				? m["chat.approval.do.git_clone_into"]({ name, into })
				: m["chat.approval.do.git_clone"]({ name });
		return [networkAction(env, text, ["changes"])];
	},
	switch: (rest, env) => {
		if (rest.length === 1) return branchAction(env, rest[0], false);
		if (rest.length === 2 && rest[0].text === "-c") return branchAction(env, rest[1], true);
		return null;
	},
	checkout: (rest, env) =>
		rest.length === 2 && rest[0].text === "-b" ? branchAction(env, rest[1], true) : null,
};

const git: Reader = (rest, env) => {
	let inner = env;
	let words = rest;
	while (words[0]?.text === "-C") {
		const folder = words[1] && !words[1].glob ? show(words[1]) : null;
		if (folder === null) return null;
		inner = { ...inner, places: [...inner.places, { kind: "folder", name: folder }] };
		words = words.slice(2);
	}
	// `$PWD` is filled in here, not in the folder git moves to.
	if (inner !== env && words.some((w) => w.expanded)) return null;
	const sub = words[0]?.text;
	return sub && Object.hasOwn(GIT, sub) ? GIT[sub](words.slice(1), inner) : null;
};

// ---------------------------------------------------------------------------
// Packages, scripts and tests

const JS_PACKAGE =
	/^(@[A-Za-z0-9][A-Za-z0-9._~-]*\/)?[A-Za-z0-9][A-Za-z0-9._~-]*(@(?!\.|~(?!\d))[A-Za-z0-9.^~<>=*_-]+)?$/;
const PIP_PACKAGE =
	/^[A-Za-z0-9][A-Za-z0-9._-]*(\[[A-Za-z0-9_,.-]+\])?((==|>=|<=|~=|!=|>|<)[A-Za-z0-9.*+_-]+(,(==|>=|<=|~=|!=|>|<)[A-Za-z0-9.*+_-]+)*)?$/;
const APT_PACKAGE = /^[a-z0-9][a-z0-9.+-]*(=[A-Za-z0-9.+:~-]+)?$/;
const BREW_PACKAGE = /^[a-z0-9][a-z0-9@.+_-]*$/;
/** A file on disk that looks like a name. */
const ARCHIVE = /\.(tgz|txz|tbz2?|tlz|tar|gz|bz2|xz|lz|lzma|zip|whl|deb)$/i;

function installs(env: Env, args: Word[], pattern: RegExp): Action[] | null {
	const ok = args.every(
		(w) => pattern.test(w.text) && !ARCHIVE.test(w.text) && !w.text.endsWith("-")
	);
	const names = ok ? showAll(args) : null;
	if (!names) return null;
	const text = () =>
		names.length
			? m["chat.approval.do.install"]({ names: listAll(names) })
			: m["chat.approval.do.install_project"]();
	return [networkAction(env, text, ["changes"])];
}

/** "Run X", and that it was given more than the name says. */
function runs(env: Env, text: () => string, extra: boolean): Action[] {
	const said = () => (extra ? m["chat.approval.do.with_options"]({ action: text() }) : text());
	return [act(env, said, ["runs"])];
}

function scriptFile(env: Env, file: Word, extra: boolean): Action[] | null {
	const name = file.glob ? null : show(file);
	return name === null ? null : runs(env, () => m["chat.approval.do.run_script"]({ name }), extra);
}

const nodeManager =
	(manager: "npm" | "pnpm" | "yarn"): Reader =>
	(rest, env) => {
		const [sub, ...args] = rest;
		// Elsewhere these are not installs: yarn would run a script of that name.
		if (sub?.text === "ci" && manager !== "npm") return null;
		if (sub?.text === "i" && manager === "yarn") return null;
		// Flags npm itself would take change what runs, so only harmless ones pass.
		const quiet = (words: Word[]) => {
			const end = words.findIndex((w) => w.text === "--");
			return words
				.slice(0, end < 0 ? words.length : end)
				.every((w) => !w.text.startsWith("-") || /^(--silent|-s|--if-present)$/.test(w.text));
		};
		switch (sub?.text) {
			case "i":
			case "install":
			case "add":
			case "ci": {
				const parsed = flagsOf(args, {
					bool: "DSE",
					long: [
						"save-dev",
						"save",
						"save-exact",
						"frozen-lockfile",
						"no-audit",
						"no-fund",
						"silent",
						"dev",
					],
				});
				if (!parsed) return null;
				if (sub.text === "add" && parsed.args.length === 0) return null;
				if (sub.text === "ci" && parsed.args.length > 0) return null;
				return installs(env, parsed.args, JS_PACKAGE);
			}
			case "test":
				if (!quiet(args)) return null;
				return runs(env, () => m["chat.approval.do.tests"](), args.length > 0);
			case "run": {
				const script = args[0];
				if (!script || !/^[A-Za-z0-9][\w:.-]*$/.test(script.text) || !quiet(args)) return null;
				// Without such a script, pnpm and yarn run the program of that name.
				if (script.text !== "test" && KNOWN.has(script.text.toLowerCase())) return null;
				const name = show(script.text);
				if (name === null) return null;
				return runs(env, () => m["chat.approval.do.run_project_script"]({ name }), args.length > 1);
			}
			default:
				return null;
		}
	};

function tests(env: Env, names: string[]): Action[] {
	const text = () =>
		names.length && !(names.length === 1 && names[0] === currentFolder())
			? m["chat.approval.do.tests_in"]({ names: listAll(names) })
			: m["chat.approval.do.tests"]();
	return [act(env, text, ["runs"])];
}

const pytest: Reader = (rest, env) => {
	const parsed = flagsOf(rest, { bool: "vqxs", val: "km", longVal: ["tb"] });
	// `@file` holds more options.
	if (!parsed || parsed.args.some((w) => w.text.startsWith("@"))) return null;
	const names = showAll(parsed.args);
	return names && tests(env, names);
};

const npx: Reader = (rest, env) => {
	if (rest[0]?.text === "tsc") {
		if (rest.length !== 2 || rest[1].text !== "--noEmit") return null;
		return [act(env, () => m["chat.approval.do.typecheck"](), ["runs"])];
	}
	if (rest[0]?.text === "eslint") {
		const paths = rest.slice(1);
		const names = paths.some((w) => w.text.startsWith("-")) ? null : showAll(paths);
		if (!names?.length) return null;
		return [act(env, () => m["chat.approval.do.eslint"]({ names: listAll(names) }), ["runs"])];
	}
	if (rest[0]?.text !== "vitest") return null;
	const run = rest[1]?.text === "run";
	const words = rest.slice(run ? 2 : 1);
	const parsed = flagsOf(words, { val: "t", long: ["run"] });
	// Without `run`, a bare word may be a subcommand of its own.
	if (!run && parsed?.args.some((w) => !/[/.]/.test(w.text))) return null;
	const names = parsed && showAll(parsed.args);
	return names ? tests(env, names) : null;
};

const go: Reader = (rest, env) => {
	if (rest[0]?.text !== "test") return null;
	const packages: Word[] = [];
	for (let i = 1; i < rest.length; i += 1) {
		const text = rest[i].text;
		if (text === "-run" || text === "-count") {
			if (++i >= rest.length) return null;
		} else if (/^-(run|count)=/.test(text) || text === "-v") continue;
		else if (text.startsWith("-")) return null;
		else packages.push(rest[i]);
	}
	const names = showAll(packages);
	return names ? tests(env, names) : null;
};

const cargo: Reader = (rest, env) => {
	if (rest[0]?.text !== "test") return null;
	const parsed = flagsOf(rest.slice(1), { bool: "vq" });
	return parsed && parsed.args.length <= 1 ? tests(env, []) : null;
};

const make: Reader = (rest, env) => {
	if (!rest.every((w) => /^[A-Za-z0-9_./][\w./-]*$/.test(w.text))) return null;
	const names = showAll(rest);
	if (!names) return null;
	const text = () => {
		if (names.length === 0) return m["chat.approval.do.make"]();
		return names.length > 1
			? m["chat.approval.do.make_targets"]({ names: listAll(names) })
			: m["chat.approval.do.make_target"]({ names: listAll(names) });
	};
	return [act(env, text, ["runs"])];
};

const inline = (env: Env) => [act(env, () => m["chat.approval.do.run_inline"](), ["runs"])];

/** A file name, not a word the interpreter might take as a command of its own. */
const scriptName = (word: Word) =>
	!word.text.startsWith("-") && /\/|\.(js|mjs|cjs|ts|py)$/.test(word.text);

function pip(rest: Word[], env: Env): Action[] | null {
	if (rest[0]?.text !== "install") return null;
	const parsed = flagsOf(rest.slice(1), {
		bool: "Uq",
		val: "r",
		long: ["upgrade", "quiet"],
		longVal: ["requirement"],
	});
	if (!parsed) return null;
	const files = showAll(valuesOf(parsed, "r", "requirement"));
	if (!files || (files.length === 0 && parsed.args.length === 0)) return null;
	const listed = files.length
		? [
				networkAction(env, () => m["chat.approval.do.install_from"]({ name: listAll(files) }), [
					"changes",
				]),
			]
		: [];
	if (parsed.args.length === 0) return listed;
	const named = installs(env, parsed.args, PIP_PACKAGE);
	return named && [...listed, ...named];
}

const python: Reader = (rest, env) => {
	const words = rest[0]?.text === "-u" ? rest.slice(1) : rest;
	const [first, ...args] = words;
	if (!first) return null;
	if (first.text === "-c") return args.length > 0 ? inline(env) : null;
	if (first.text === "-m") {
		if (args[0]?.text === "pytest") return pytest(args.slice(1), env);
		if (args[0]?.text === "pip") return pip(args.slice(1), env);
		return null;
	}
	return scriptName(first) ? scriptFile(env, first, args.length > 0) : null;
};

const node: Reader = (rest, env) => {
	const [first, ...args] = rest;
	if (!first) return null;
	if (first.text === "-e" || first.text === "-p") return args.length > 0 ? inline(env) : null;
	return scriptName(first) ? scriptFile(env, first, args.length > 0) : null;
};

function systemPackages(env: Env, rest: Word[], spec: FlagSpec, pattern: RegExp) {
	if (rest[0]?.text !== "install") {
		// `apt-get -y install`
		if (!spec.bool || rest[0]?.text !== "-y" || rest[1]?.text !== "install") return null;
		rest = rest.slice(1);
	}
	const parsed = flagsOf(rest.slice(1), spec);
	return parsed?.args.length ? installs(env, parsed.args, pattern) : null;
}

const apt: Reader = (rest, env) =>
	systemPackages(env, rest, { bool: "yq", long: ["yes", "quiet"] }, APT_PACKAGE);
const brew: Reader = (rest, env) => systemPackages(env, rest, {}, BREW_PACKAGE);

// ---------------------------------------------------------------------------
// Containers and services

const lookContainers = (env: Env) => [act(env, () => m["chat.approval.do.containers_look"]())];

function containers(spec: FlagSpec): Reader {
	return (rest, env) => (flagsOf(rest, spec) ? lookContainers(env) : null);
}

function composes(env: Env, rest: Word[], spec: FlagSpec, text: () => string): Action[] | null {
	const parsed = flagsOf(rest, spec);
	const names = parsed && showAll(parsed.args);
	if (!names) return null;
	return [
		act(
			env,
			() =>
				names.length
					? m["chat.approval.do.named"]({ action: text(), names: listAll(names) })
					: text(),
			["changes"]
		),
	];
}

const docker: Reader = (rest, env) => {
	const [sub, ...args] = rest;
	switch (sub?.text) {
		case "ps":
			return containers({ bool: "aq", val: "f", longVal: ["format", "filter"] })(args, env);
		case "images":
			return containers({ bool: "aq", longVal: ["format"] })(args, env);
		case "logs":
			return containers({ bool: "t", val: "n", longVal: ["tail", "since"] })(args, env);
		case "inspect":
			return containers({ val: "f", longVal: ["format"] })(args, env);
		case "compose": {
			const [verb, ...others] = args;
			switch (verb?.text) {
				case "ps":
					return containers({ bool: "a" })(others, env);
				case "logs":
					return containers({ bool: "t", val: "n", longVal: ["tail", "since"] })(others, env);
				case "up":
					return composes(env, others, { bool: "d", long: ["detach"] }, () =>
						m["chat.approval.do.compose_up"]()
					);
				case "down":
					return others.length === 0
						? composes(env, others, {}, () => m["chat.approval.do.compose_down"]())
						: null;
				case "restart":
					return composes(env, others, {}, () => m["chat.approval.do.compose_restart"]());
				case "stop":
					return composes(env, others, {}, () => m["chat.approval.do.compose_stop"]());
				default:
					return null;
			}
		}
		default:
			return null;
	}
};

const lookServices = (env: Env) => [act(env, () => m["chat.approval.do.services_look"]())];

const systemctl: Reader = (rest, env) => {
	const parsed = flagsOf(rest, { bool: "l", long: ["user", "no-pager"] });
	const [verb, ...units] = parsed?.args ?? [];
	if (verb?.text === "status") return showAll(units) && lookServices(env);
	const names = showAll(units);
	// One at a time: the sentences say "the service".
	if (names?.length !== 1) return null;
	const text =
		verb?.text === "start"
			? () => m["chat.approval.do.service_start"]({ names: listAll(names) })
			: verb?.text === "stop"
				? () => m["chat.approval.do.service_stop"]({ names: listAll(names) })
				: verb?.text === "restart"
					? () => m["chat.approval.do.service_restart"]({ names: listAll(names) })
					: null;
	return text && [act(env, text, ["changes"])];
};

const journalctl: Reader = (rest, env) => {
	const parsed = flagsOf(rest, {
		bool: "rxe",
		val: "un",
		numeric: ["n", "lines"],
		long: ["no-pager", "user"],
		longVal: ["unit", "lines", "since", "until"],
	});
	return parsed && parsed.args.length === 0 ? lookServices(env) : null;
};

// ---------------------------------------------------------------------------
// The programs

const READERS: Record<string, Reader> = {
	cat: readsFiles({
		bool: "AbeEnstTuv",
		long: [
			"number",
			"number-nonblank",
			"squeeze-blank",
			"show-all",
			"show-ends",
			"show-tabs",
			"show-nonprinting",
		],
	}),
	head: readsFiles({
		bool: "qvz",
		val: "nc",
		long: ["quiet", "verbose"],
		longVal: ["lines", "bytes"],
		count: true,
	}),
	tail: readsFiles({
		bool: "qvz",
		val: "nc",
		long: ["quiet", "verbose"],
		longVal: ["lines", "bytes"],
		count: true,
	}),
	less: readsFiles({ bool: "NSRFXiM" }),
	more: readsFiles({ bool: "dfs" }),
	wc: readsFiles({
		bool: "clwmL",
		long: ["lines", "words", "chars", "bytes", "max-line-length"],
	}),
	// Its flags differ too much between GNU and BSD to say what they do.
	stat: readsFiles({}),
	file: readsFiles({ bool: "biLzh", long: ["mime", "mime-type", "brief"] }),
	nl: readsFiles({ bool: "p", val: "bnwsvi" }),
	diff: readsFiles({
		bool: "urNqwbBiyas",
		val: "UWxC",
		long: ["brief", "recursive", "ignore-all-space", "side-by-side"],
		longVal: ["exclude"],
		longOpt: ["unified", "color"],
	}),
	cmp: readsFiles({ bool: "lsb", val: "ni" }),
	md5sum: readsFiles({ bool: "bt", long: ["tag"] }),
	sha256sum: readsFiles({ bool: "bt", long: ["tag"] }),
	strings: readsFiles({ bool: "af", val: "nte" }),
	cut: readsFiles({
		bool: "s",
		val: "dfcb",
		long: ["complement", "only-delimited"],
		longVal: ["delimiter", "fields", "characters", "bytes", "output-delimiter"],
	}),
	sort: readsFiles({
		bool: "nrufhVbdicCszMgm",
		val: "kt",
		long: ["numeric-sort", "reverse", "unique", "human-numeric-sort", "version-sort"],
		longVal: ["key", "field-separator"],
	}),
	uniq,
	grep,
	egrep: grep,
	fgrep: grep,
	rg,
	jq,
	tr,
	sed,
	awk,
	ls,
	tree: lists({ bool: "adfhCn", val: "LI", long: ["gitignore", "prune"] }),
	du: lists({
		bool: "ahsckmx",
		val: "d",
		long: ["summarize", "human-readable", "total"],
		longVal: ["max-depth", "exclude"],
	}),
	find,
	df: (rest, env) => (flagsOf(rest, { bool: "hTikaP", val: "tx" }) ? system(env) : null),
	pwd: informs({ bool: "LP" }),
	whoami: informs({}),
	id: informs({ bool: "ugnG" }, /^[A-Za-z0-9._-]+$/),
	date: informs({ bool: "u" }, /^\+/),
	hostname: informs({ bool: "fsIid" }),
	uname: informs({ bool: "asrmnvop" }),
	uptime: informs({ bool: "ps" }),
	which: informs({ bool: "a" }, /^[A-Za-z0-9._+-]+$/),
	// BSD-style letters without `e`, which prints every process's environment.
	ps: (rest, env) =>
		// `-axe` can be read the BSD way, environment and all.
		rest.some((w) => /^-(?=\w*e)(?=\w*[ax])/.test(w.text))
			? null
			: informs({ bool: "eflaxw", val: "uop", longVal: ["sort"] }, /^[auxfwl]+$/)(rest, env),
	free: informs({ bool: "hmgbkt" }),
	printenv: (rest, env) => {
		const parsed = flagsOf(rest, { bool: "0" });
		return parsed?.args.every((w) => /^\w+$/.test(w.text)) ? environment(env) : null;
	},
	env: (rest, env) => (rest.length === 0 ? environment(env) : null),
	command: (rest, env) =>
		rest.length === 2 && rest[0].text === "-v" && /^[A-Za-z0-9._+-]+$/.test(rest[1].text)
			? system(env)
			: null,
	realpath: informs({}, /^[^-]/),
	basename: informs({}, /^[^-]/),
	dirname: informs({}, /^[^-]/),
	nproc: informs({}),
	echo: (_rest, env) => [printing(env)],
	// `printf -v` sets a variable.
	printf: (rest, env) =>
		rest.length > 0 && !/^-./.test(rest[0].text.replace(/^--$/, "")) ? [printing(env)] : null,
	mkdir: creates(
		{ bool: "pv", val: "m", long: ["parents", "verbose"] },
		(names) => m["chat.approval.do.create_folder"]({ names }),
		(names) => m["chat.approval.do.create_folders"]({ names })
	),
	touch: creates(
		{ bool: "amc" },
		(names) => m["chat.approval.do.create_file"]({ names }),
		(names) => m["chat.approval.do.create_files"]({ names })
	),
	cp: transfers({ bool: "rRfapvniu", long: ["recursive", "force", "verbose", "archive"] }, copied),
	mv: transfers({ bool: "fnviu", long: ["force", "verbose"] }, (from, to) =>
		to === currentFolder()
			? m["chat.approval.do.move_here"]({ from })
			: m["chat.approval.do.move"]({ from, to })
	),
	rm,
	rmdir,
	chmod,
	tee,
	curl,
	wget,
	scp,
	rsync,
	git,
	npm: nodeManager("npm"),
	pnpm: nodeManager("pnpm"),
	yarn: nodeManager("yarn"),
	npx,
	pip,
	pip3: pip,
	apt,
	"apt-get": apt,
	brew,
	python,
	python3: python,
	node,
	pytest,
	go,
	cargo,
	make,
	docker,
	systemctl,
	journalctl,
	set: (rest) => {
		for (let i = 0; i < rest.length; i += 1) {
			const text = rest[i].text;
			if (/^-[eux]*o$/.test(text)) {
				if (rest[++i]?.text !== "pipefail") return null;
			} else if (!/^-[eux]+$/.test(text)) return null;
		}
		return rest.length > 0 ? [] : null;
	},
	true: (rest) => (rest.length === 0 ? [] : null),
	sleep: (rest) => (rest.length === 1 && /^\d+(\.\d+)?[smhd]?$/.test(rest[0].text) ? [] : null),
};

/** Programs that only pass on what they read, so a download may be piped in. */
const FILTERS = new Set(
	"cat head tail less more wc nl cut sort uniq grep egrep fgrep rg jq tr sed awk".split(" ")
);

const SYSTEM_DIRS = new Set([
	"/bin",
	"/usr/bin",
	"/usr/local/bin",
	"/sbin",
	"/usr/sbin",
	"/snap/bin",
	"/opt/homebrew/bin",
]);

/** Programs that run code, or what they are given. */
const INTERPRETERS = new Set(
	"sh bash zsh python python3 node npx npm pnpm yarn pip pip3 make pytest go cargo git apt apt-get brew".split(
		" "
	)
);

/** Names a file elsewhere must not borrow: it would look like the real one. */
const KNOWN = new Set([
	...Object.keys(READERS),
	...INTERPRETERS,
	..."sudo timeout multipass docker podman ssh dash ksh fish csh tcsh perl ruby php deno bun lua pwsh unlink shred srm trash dd xargs env nohup nice busybox doas su eval source exec command test mkfs truncate kill pkill killall chown chgrp ln install shutdown reboot".split(
		" "
	),
]);

/**
 * The program's name; null for a file that is run as a script; false for a
 * file that borrows the name of a known program.
 */
function programName(word: Word): string | null | false {
	const path = word.text.replace(/\/{2,}/g, "/");
	const slash = path.lastIndexOf("/");
	if (slash < 0) return path;
	const base = path.slice(slash + 1);
	if (SYSTEM_DIRS.has(path.slice(0, slash))) return base;
	// A virtual environment of the project's.
	if (/^(\.\/)?\.?venv\/bin\/(python|python3|pip|pytest)$/.test(path)) return base;
	const name = base.toLowerCase();
	return !name || KNOWN.has(name) || /^(python|pip|node|ruby|perl|php)[\d.]*$/.test(name)
		? false
		: null;
}

/** `/dev` and `/proc` hand a program its input, or someone's secrets. */
function reachesDevices(word: Word): boolean {
	const text = word.text.replace(/\/(\.?\/)+/g, "/");
	if (text === "/dev/null") return false;
	return (
		/(^|[=@<]|^-[A-Za-z]+)(\/(\.\.\/)*|(\.\.\/)+)(dev|proc)(\/|$)/.test(text) ||
		/^\/.*\/\.\.\/(dev|proc)(\/|$)/.test(text) ||
		(word.glob && /^\/[^/]*[*?[]/.test(text))
	);
}

// ---------------------------------------------------------------------------
// Wrappers

const SHELLS = new Set(["sh", "bash", "zsh"]);

/** Words that reach another computer or container as they are written here. */
const travels = (words: Word[]) => words.every((w) => !w.glob && !w.expanded && !w.tilde);

/** Inside another computer or container, this one's folder means nothing. */
function enter(env: Env, kind: Place["kind"], name: string): Env {
	const places = env.places.filter((p) => p.kind !== "folder");
	return { ...env, places: [...places, { kind, name }], depth: env.depth + 1, piped: false };
}

function containerExec(env: Env, words: Word[], flags: FlagSpec): Action[] | null {
	const parsed = flagsOf(words, { ...flags, leading: true });
	const [target, ...command] = parsed?.args ?? [];
	if (!target || command.length === 0 || env.piped || !travels(command)) return null;
	const name = HOST.test(target.text) ? show(target) : null;
	return name === null ? null : elsewhere(readWords(command, enter(env, "container", name)));
}

/** Going to another computer only to print nothing of note is not sayable. */
const elsewhere = (actions: Action[] | null) =>
	actions?.some((a) => a.kind !== "print") ? actions : null;

function wrapper(program: string, rest: Word[], env: Env): Action[] | null | undefined {
	if (SHELLS.has(program)) {
		const [flag, script, ...others] = rest;
		// `+x` is an option, and so is what follows `-c` if it starts like one.
		if (flag?.text.startsWith("+")) return null;
		if (flag && /^-(c|lc|ec)$/.test(flag.text)) {
			if (!script || others.length > 0 || env.piped || script.glob) return null;
			if (/^[-+]/.test(script.text)) return null;
			return readScript(script.text, { ...env, depth: env.depth + 1 });
		}
		if (!flag || flag.text.startsWith("-")) return null;
		return scriptFile(env, flag, rest.length > 1);
	}
	switch (program) {
		case "sudo": {
			const command = rest[0]?.text === "-n" ? rest.slice(1) : rest;
			if (command.length === 0 || command[0].text.startsWith("-")) return null;
			return readWords(command, {
				...env,
				places: [...env.places, { kind: "admin", name: "" }],
				depth: env.depth + 1,
			});
		}
		case "timeout": {
			const [limit, ...command] = rest;
			if (!limit || !/^\d+(\.\d+)?[smhd]?$/.test(limit.text) || command.length === 0) return null;
			return readWords(command, { ...env, depth: env.depth + 1 });
		}
		case "multipass": {
			const [verb, target, ...after] = rest;
			const look = () => [act(env, () => m["chat.approval.do.machines_look"]())];
			if (verb?.text === "list" && rest.length === 1) return look();
			if (verb?.text === "info" && rest.length === 2 && HOST.test(target.text)) return look();
			if (verb?.text !== "exec" || !target || env.piped || !HOST.test(target.text)) return null;
			const separated = after[0]?.text === "--";
			const command = separated ? after.slice(1) : after;
			// Without `--`, multipass takes the command's flags for itself.
			if (!separated && command.some((w) => w.text.startsWith("-"))) return null;
			const name = show(target);
			if (name === null || command.length === 0 || !travels(command)) return null;
			return elsewhere(readWords(command, enter(env, "vm", name)));
		}
		case "docker":
		case "podman": {
			if (rest[0]?.text === "exec") return containerExec(env, rest.slice(1), { bool: "it" });
			if (rest[0]?.text === "compose" && rest[1]?.text === "exec")
				return containerExec(env, rest.slice(2), { bool: "T" });
			return undefined;
		}
		case "ssh": {
			const parsed = flagsOf(rest, { bool: "qTt", val: "pi", leading: true });
			const [target, ...after] = parsed?.args ?? [];
			const command = after[0]?.text === "--" ? after.slice(1) : after;
			if (!target || command.length === 0 || env.piped || !travels(command)) return null;
			// Anything with a dash right after the host is still ssh's own flag.
			if (command[0].text.startsWith("-") || !HOST.test(target.text)) return null;
			const name = show(target);
			if (name === null) return null;
			const actions = elsewhere(
				readScript(command.map((w) => w.text).join(" "), enter(env, "host", name))
			);
			return actions && actions.map((a) => ({ ...a, tags: [...a.tags, "network" as const] }));
		}
		default:
			return undefined;
	}
}

const VERSION_FLAGS: Record<string, string[]> = {
	node: ["-v", "--version"],
	npm: ["-v", "--version"],
	// `python3 -v` starts the interpreter.
	python3: ["-V", "--version"],
	git: ["-v", "--version"],
	go: ["--version"],
	cargo: ["-V", "--version"],
	docker: ["-v", "--version"],
};

/** `.`, `./`, `./.` */
const isHere = (word: Word) => /^\.(\/\.?)*$/.test(word.text);

/** A pattern that opens a word can expand to a file name that is a flag. */
function globsIntoFlags(program: string | null, rest: Word[]): boolean {
	// `grep -e -- *`: there `--` is the pattern, and ends no flags.
	const end = rest.findIndex(
		(w, i) => w.text === "--" && !/^(-[A-Za-z]*e|--regexp)$/.test(rest[i - 1]?.text ?? "")
	);
	return rest.some(
		(w, i) =>
			(w.glob && /^-[^-]/.test(w.text)) ||
			(w.leadingGlob && (program === "find" || end < 0 || i < end))
	);
}

/** One program and its arguments. */
function readWords(words: Word[], env: Env): Action[] | null {
	if (env.depth > MAX_DEPTH) return null;
	const [first, ...rest] = words;
	// An assignment before a command changes what the command does.
	if (/^[A-Za-z_]\w*\+?=/.test(first.text) || words.some(reachesDevices)) return null;
	const program = programName(first);
	if (program === false || globsIntoFlags(program, rest)) return null;
	if (program === null) return env.piped ? null : scriptFile(env, first, rest.length > 0);
	if (first.glob) return null;
	if (env.piped && INTERPRETERS.has(program)) return null;
	const version = VERSION_FLAGS[program];
	// Only the real one: a venv's program is a file of the project's.
	const own =
		first.text === program ||
		SYSTEM_DIRS.has(first.text.replace(/\/{2,}/g, "/").replace(/\/[^/]*$/, ""));
	if (own && version && rest.length === 1 && version.includes(rest[0].text))
		return [act(env, () => m["chat.approval.do.version"]({ name: program }))];
	const wrapped = wrapper(program, rest, env);
	const actions =
		wrapped !== undefined
			? wrapped
			: Object.hasOwn(READERS, program)
				? READERS[program](rest, env)
				: null;
	// In a named folder, "." is only ever something to list or search.
	const dots = rest.filter(isHere).length - (program === "jq" && rest.some(isHere) ? 1 : 0);
	const unclear = actions?.some(
		(a) => a.kind !== "list" && a.kind !== "search" && a.places.some((p) => p.kind === "folder")
	);
	return dots > 0 && unclear ? null : actions;
}

function readCommandLine(command: Command, env: Env): Action[] | null {
	const { input } = command;
	if (command.silenced && !env.last) return null;
	// A redirection of this command comes after whatever a script inside it does.
	const inside = { ...env, last: env.last && !input && command.saves.length === 0 };
	const own = readWords(command.words, input ? { ...inside, piped: true } : inside);
	if (!own) return null;
	let actions = own;
	if (input) {
		// `wc -l < f` reads f: only for programs that just look at their input.
		const program = programName(command.words[0]);
		const name = program && FILTERS.has(program) ? showRead(input) : null;
		if (name === null) return null;
		actions = [...reading(env, "read", [name]), ...own];
	}
	if (command.saves.length === 0) return actions;
	const names = showAll(command.saves);
	if (!names) return null;
	// The redirection is this shell's, whatever the command runs in.
	if (actions.every((a) => a.kind === "print") && actions.length > 0) {
		return [writing(env, () => m["chat.approval.do.write"]({ name: listAll(names) }))];
	}
	return [...actions, writing(env, () => m["chat.approval.do.save"]({ name: listAll(names) }))];
}

function readPipeline(pipeline: Pipeline, env: Env): Action[] | null {
	const actions: Action[] = [];
	let fetched = false;
	for (const [index, command] of pipeline.commands.entries()) {
		const piped = env.piped || index > 0;
		const last = env.last && index === pipeline.commands.length - 1;
		const own = readCommandLine(command, { ...env, piped, last });
		if (!own) return null;
		if (fetched) {
			// What was downloaded may only be looked at, or saved by a redirection.
			const program = programName(command.words[0]);
			const extra = own.length - (command.saves.length > 0 ? 1 : 0);
			if (!program || !FILTERS.has(program) || extra > 0) return null;
		}
		fetched ||= own.some((a) => a.fetch);
		actions.push(...own);
	}
	return actions;
}

/** `test -f x` or `[ -f x ]`: it only asks whether a file is there. */
function isCheck({ commands }: Pipeline): boolean {
	const [command] = commands;
	if (commands.length !== 1 || command.saves.length > 0 || command.input) return false;
	const texts = command.words.map((w) => w.text);
	if (texts[0] === "[") {
		if (texts.pop() !== "]") return false;
	} else if (texts[0] !== "test") return false;
	return (
		texts.length === 3 &&
		/^-[fdesr]$/.test(texts[1]) &&
		!texts[2].startsWith("-") &&
		!command.words.some(reachesDevices)
	);
}

function readScript(source: string, env: Env): Action[] | null {
	if (env.depth > MAX_DEPTH) return null;
	let pipelines = tokenize(source);
	if (!pipelines) return null;
	let inner = env;

	// `cd DIR && …` puts everything after it in that folder. Anywhere else, or
	// with anything but `&&`, part of the command could run somewhere else.
	const [head] = pipelines;
	if (head.commands.length === 1 && head.commands[0].words[0].text === "cd") {
		const { words, saves } = head.commands[0];
		const dir = words[1];
		if (
			words.length !== 2 ||
			saves.length > 0 ||
			dir.glob ||
			dir.text.startsWith("-") ||
			isHere(dir) ||
			reachesDevices(dir)
		)
			return null;
		const name = show(dir);
		pipelines = pipelines.slice(1);
		if (name === null || pipelines.length === 0 || pipelines.some((p) => p.op !== "&&"))
			return null;
		inner = { ...env, places: [...env.places, { kind: "folder", name }] };
	}

	const actions: Action[] = [];
	for (const [index, pipeline] of pipelines.entries()) {
		if (isCheck(pipeline) && pipelines[index + 1]?.op === "&&") continue;
		const last = env.last && index === pipelines.length - 1;
		const own = readPipeline(pipeline, { ...inner, last });
		if (!own) return null;
		actions.push(...own);
	}
	return actions;
}

// ---------------------------------------------------------------------------
// Rendering

const placeKey = (places: Place[]) => JSON.stringify(places);

const lower = (sentence: string) => sentence.charAt(0).toLocaleLowerCase() + sentence.slice(1);

/** Innermost place first: "Read x in the folder y on z". */
function placed(sentence: string, places: Place[]): string {
	return [...places].reverse().reduce((action, { kind, name }) => {
		switch (kind) {
			case "folder":
				return m["chat.approval.do.in_folder"]({ action, name });
			case "vm":
				return m["chat.approval.do.in_vm"]({ action, name });
			case "container":
				return m["chat.approval.do.in_container"]({ action, name });
			case "host":
				return m["chat.approval.do.on_host"]({ action, name });
			case "admin":
				// In front: after a list it would read as one more item.
				return m["chat.approval.do.as_admin"]({ action: lower(action) });
		}
	}, sentence);
}

/** The computers and containers among the places: where, not how. */
const machines = (places: Place[]) =>
	placeKey(places.filter((p) => p.kind === "vm" || p.kind === "container" || p.kind === "host"));

/** One action's sentence, and the places still to be said after it. */
function say(action: Action, alone: boolean): [string, Place[]] {
	const { kind, names, places } = action;
	const here = names.length > 0 && names.every((n) => n === currentFolder());
	if (kind === "read") return [m["chat.approval.do.read"]({ names: list(names) }), places];
	if (kind !== "search" && kind !== "list") return [action.text(), places];
	if (!here) {
		const said = list(names);
		return kind === "list"
			? [m["chat.approval.do.list"]({ names: said }), places]
			: [m["chat.approval.do.search"]({ names: said }), places];
	}
	// The folder has a name: say it rather than "the current folder".
	// With more to say, the folder goes in front and "the current folder" stays.
	let at = places.length - 1;
	while (places[at]?.kind === "admin") at -= 1;
	const folder = places[at];
	if (alone && folder?.kind === "folder") {
		const { name } = folder;
		return [
			kind === "list"
				? m["chat.approval.do.list_folder"]({ name })
				: m["chat.approval.do.search_folder"]({ name }),
			places.filter((_, i) => i !== at),
		];
	}
	return [
		kind === "list" ? m["chat.approval.do.list_here"]() : m["chat.approval.do.search_here"](),
		places,
	];
}

function render(all: Action[]): string | null {
	everyName = all.some((a) =>
		a.tags.some((t) => t === "network" || t === "changes" || t === "deletes" || t === "runs")
	);
	const real = all.filter((a) => a.kind !== "print");
	const actions: Action[] = [];
	for (const action of real.length > 0 ? real : all) {
		const last = actions[actions.length - 1];
		if (
			last &&
			action.kind !== "other" &&
			last.kind === action.kind &&
			placeKey(last.places) === placeKey(action.places)
		) {
			actions[actions.length - 1] = { ...last, names: [...last.names, ...action.names] };
		} else actions.push(action);
	}
	if (actions.length === 0) return null;

	const shared = actions.every((a) => placeKey(a.places) === placeKey(actions[0].places));
	// Different places that are not different computers cannot be told apart.
	const apart = new Set(actions.map((a) => machines(a.places))).size > 1;
	if (!shared && !apart) return null;
	const local = machines([]);
	let after: Place[] = [];
	const said = actions.map((a) => {
		const [sentence, places] = say(a, actions.length === 1);
		if (shared) {
			after = places;
			return sentence;
		}
		const whole = placed(sentence, places);
		return machines(a.places) === local ? m["chat.approval.do.on_agent"]({ action: whole }) : whole;
	});
	const sentences = said.filter((x, i) => x.includes("…") || said.indexOf(x) === i);
	if (sentences.length > MAX_ACTIONS) return null;
	const joined = sentences.reduce((first, next) =>
		m["chat.approval.do.then"]({ first, next: lower(next) })
	);
	const folders = after.filter((p) => p.kind === "folder");
	if (sentences.length === 1 || folders.length === 0) return placed(joined, after);
	// After the last of several, a folder would read as that one's only.
	if (folders.length > 1) return null;
	const rest = after.filter((p) => p.kind !== "folder");
	return m["chat.approval.do.in_folder_first"]({
		name: folders[0].name,
		action: lower(placed(joined, rest)),
	});
}

const TOP: Env = { places: [], depth: 0, piped: false, last: true };

/** The sentence, and the warnings its actions add. Null when any part is unread. */
export function readShellCommand(command: string): { title: string; tags: RiskTag[] } | null {
	const actions = readScript(command, TOP);
	if (!actions) return null;
	let title: string | null;
	try {
		title = render(actions);
	} catch (error) {
		if (error instanceof Unsayable) return null;
		throw error;
	} finally {
		everyName = false;
	}
	return title === null ? null : { title, tags: [...new Set(actions.flatMap((a) => a.tags))] };
}

/** What a shell command does, in words; null when that cannot be said of all of it. */
export function describeCommand(command: string): string | null {
	return readShellCommand(command)?.title ?? null;
}

/**
 * Exactly "download from one address and hand it to a shell", with nothing
 * else beside it: the only case the "online script" title may stand for.
 */
export function remoteScript(command: string): { admin: boolean } | null {
	const pipelines = tokenize(command);
	if (pipelines?.length !== 1 || pipelines[0].commands.length !== 2) return null;
	const [source, shell] = pipelines[0].commands;
	if (source.saves.length > 0 || shell.saves.length > 0) return null;
	if (source.input || shell.input || source.words.some(reachesDevices)) return null;
	const program = programName(source.words[0]);
	if (program !== "curl" && program !== "wget") return null;
	const fetched = (program === "curl" ? curl : wget)(source.words.slice(1), TOP);
	// One plain download: no upload, and nothing saved along the way.
	if (fetched?.length !== 1) return null;
	const sends = source.words.some((w) =>
		/^(-[A-Za-z]*[dFTX]|--(data|form|json|upload-file|request))/.test(w.text)
	);
	if (sends) return null;
	const admin = shell.words[0].text === "sudo";
	const rest = admin ? shell.words.slice(1) : shell.words;
	const name = rest.length === 1 ? programName(rest[0]) : null;
	return name && /^(ba|z|da|k)?sh$/.test(name) ? { admin } : null;
}
