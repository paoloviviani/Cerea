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
const MAX_NAME = 48;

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
}

interface Command {
	words: Word[];
	/** Files the output is redirected into. */
	saves: Word[];
}

interface Pipeline {
	/** The operator before it; null for the first. */
	op: "&&" | "||" | ";" | null;
	commands: Command[];
}

/** Control and invisible characters have no place in a command we read out. */
// eslint-disable-next-line no-control-regex
const HOSTILE = /(?![\n\t])[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\u2028\u2029]/u;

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
	let redirect: { fd: string; kind: ">" | "<" | "&>" } | null = null;
	let word: Word | null = null;
	let started = false;
	let i = 0;

	const open = (): Word => (word ??= { ...plain(""), tilde: false });

	const endWord = (): boolean => {
		if (!word) return true;
		const done: Word = word;
		word = null;
		if (redirect) {
			const { fd, kind } = redirect;
			redirect = null;
			if (done.text === "/dev/null") return true;
			// Only plain output goes into a file we can name. Devices (and bash's
			// /dev/tcp network paths) are never that.
			if (kind !== ">" || (fd !== "" && fd !== "1")) return false;
			if (done.glob || /(^|\/)dev(\/|$)/.test(done.text)) return false;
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
			const after = rest.slice(match[0].length).replace(/^["']/, "");
			if (!/(^|[=:])$/.test(target.text) || !/^($|[/\s;|&<>:"'])/.test(after)) return false;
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
				if (!endWord() || redirect) return null;
				redirect = { fd: "", kind: "&>" };
				i += source[i + 2] === ">" ? 3 : 2;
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
				if (next === "<" || next === ">" || next === "(" || next === "&") return null;
				if (fd !== "" && fd !== "0") return null;
				redirect = { fd, kind: "<" };
				i += 1;
			}
		} else {
			// `!` negates or recalls history; find takes it as a word of its own.
			if (c === "!" && (word || !/^[ \t]?$/.test(next ?? "") || command.words.length === 0))
				return null;
			const target = open();
			started = true;
			if (target.text === "" && !target.quoted) {
				if (c === "~") target.tilde = true;
				// zsh replaces `=name` with the program's path.
				if (c === "=") return null;
			}
			if (c === "*" || c === "?" || c === "[") target.glob = true;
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

/**
 * A file, host, package or script name as the sentence shows it, or null when
 * it could mislead: invisible or reordering characters, quotation marks, or a
 * variable that stays unfilled.
 */
function show(name: string | Word): string | null {
	const word = typeof name === "string" ? null : name;
	let value = typeof name === "string" ? name : name.text;
	if (word?.literalTilde) value = `./${value}`;
	if (!value) return null;
	if (/(?! )[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\p{Quotation_Mark}`$]/u.test(value))
		return null;
	const chars = [...value];
	const short = chars.length > MAX_NAME ? `…${chars.slice(1 - MAX_NAME).join("")}` : value;
	return /^[\p{L}\p{M}\p{N}._~/@:+=,%*?[\]…-]+$/u.test(short) ? short : `"${short}"`;
}

function showAll(words: (Word | string)[]): string[] | null {
	const out: string[] = [];
	for (const word of words) {
		const name = show(word);
		if (name === null) return null;
		out.push(name);
	}
	return out;
}

const MAX_LISTED = 4;

/** The first names, then how many more. Only for reading and listing files. */
function list(names: string[]): string {
	const unique = [...new Set(names)];
	const head = unique.slice(0, MAX_LISTED).join(", ");
	return unique.length > MAX_LISTED
		? head + m["chat.approval.title.and_more"]({ count: unique.length - MAX_LISTED })
		: head;
}

/** Thrown while rendering when a sentence would have to leave something out. */
class Unsayable extends Error {}

/** Every name, for anything that changes, sends or runs them: none may be hidden. */
function listAll(names: string[]): string {
	if (new Set(names).size > MAX_LISTED) throw new Unsayable();
	return list(names);
}

/** A folder, with "." said in words. */
const folders = (names: string[]) =>
	list(names.map((n) => (n === "." ? m["chat.approval.do.current_folder"]() : n)));

// ---------------------------------------------------------------------------
// Actions

interface Place {
	kind: "folder" | "vm" | "container" | "host" | "admin";
	name: string;
}

interface Action {
	/** Reads and searches in a row are merged into one list of files. */
	kind: "read" | "search" | "print" | "other";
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
}

function act(env: Env, text: () => string, tags: RiskTag[] = []): Action {
	return { kind: "other", text, names: [], tags, places: env.places };
}

function reading(env: Env, kind: "read" | "search", names: string[]): Action[] {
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
				const taken = value ?? words[++i];
				if (!taken) return null;
				flags.push({ name, value: taken });
			} else if (spec.longOpt?.includes(name)) flags.push({ name, value });
			else if (spec.long?.includes(name) && !value) flags.push({ name });
			else return null;
		} else if (spec.count && /^-\d+$/.test(text)) {
			flags.push({ name: "count" });
		} else {
			for (let j = 1; j < text.length; j += 1) {
				const letter = text[j];
				if (spec.val?.includes(letter)) {
					const attached = text.slice(j + 1);
					const taken = attached ? { ...word, text: attached, tilde: false } : words[++i];
					if (!taken) return null;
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
		const names = showAll(parsed.args.filter((w) => w.text !== "-"));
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
			"context",
			"include",
			"exclude",
			"exclude-dir",
			"binary-files",
		],
		longOpt: ["color", "colour"],
		count: true,
	});
	if (!parsed) return null;
	const given = has(parsed, "e", "regexp", "f", "file");
	const operands = given ? parsed.args : parsed.args.slice(1);
	if (!given && parsed.args.length === 0) return null;
	const patternFiles = showAll(valuesOf(parsed, "f", "file").filter((w) => w.text !== "-"));
	const names = showAll(operands.filter((w) => w.text !== "-"));
	if (!patternFiles || !names) return null;
	const recursive = has(parsed, "r", "R", "recursive");
	if (recursive && operands.length === 0) names.push(".");
	const searched = recursive || names.some((n) => /^(\.\.?|~)$|\/"?$/.test(n));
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
		longVal: ["glob", "type", "type-not", "max-count", "context", "max-depth"],
		longOpt: ["color"],
	});
	if (!parsed) return null;
	const listing = has(parsed, "files");
	const given = listing || has(parsed, "e");
	if (!given && parsed.args.length === 0) return null;
	const operands = given ? parsed.args : parsed.args.slice(1);
	const names = showAll(operands.filter((w) => w.text !== "-"));
	if (!names) return null;
	if (operands.length === 0 && (listing || !env.piped)) names.push(".");
	if (listing) return [act(env, () => m["chat.approval.do.list"]({ names: folders(names) }))];
	return reading(env, "search", names);
};

const jq: Reader = (rest, env) => {
	// --arg and --argjson take two words; take them out before reading flags.
	const words: Word[] = [];
	for (let i = 0; i < rest.length; i += 1) {
		if (rest[i].text === "--arg" || rest[i].text === "--argjson") {
			if (i + 2 >= rest.length) return null;
			i += 2;
		} else words.push(rest[i]);
	}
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
	// The environment and other files can be read from inside the program.
	if (/\benv\b|\$ENV|\bimport\b|\binclude\b|modulemeta/.test(program.text)) return null;
	const names = showAll(files.filter((w) => w.text !== "-"));
	return names && reading(env, "read", names);
};

/** Only sed scripts that print, delete lines or substitute. `w`, `e`, `r` and
 * the like write files or run programs. */
function harmlessSed(script: string): boolean {
	let i = 0;
	const delimited = (delimiter: string): boolean => {
		for (; i < script.length; i += 1) {
			if (script[i] === "\n") return false;
			if (script[i] === "\\") i += 1;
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
		return delimited("/");
	};
	while (i < script.length) {
		if (/[\s;]/.test(script[i])) {
			i += 1;
			continue;
		}
		if (script[i] === "s") {
			const delimiter = script[i + 1];
			if (!delimiter || /[A-Za-z0-9\\\s]/.test(delimiter)) return false;
			i += 2;
			if (!delimited(delimiter) || !delimited(delimiter)) return false;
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
	if (!scripts.every((s) => harmlessSed(s.text))) return null;
	const names = showAll(files.filter((w) => w.text !== "-"));
	return names && reading(env, "read", names);
};

const awk: Reader = (rest, env) => {
	const parsed = flagsOf(rest, { val: "Fv", leading: true });
	if (!parsed || parsed.args.length === 0) return null;
	const [program, ...files] = parsed.args;
	if (/[|>@]|system|getline|ENVIRON|SYMTAB|close|fflush|ARGV/.test(program.text)) return null;
	// `name=value` operands set variables, and flags after the program are files.
	if (files.some((w) => /^([A-Za-z_]\w*=|-.)/.test(w.text))) return null;
	const names = showAll(files.filter((w) => w.text !== "-"));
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
	const names = showAll(parsed.args.filter((w) => w.text !== "-"));
	return names && reading(env, "read", names);
};

// ---------------------------------------------------------------------------
// Listing and system information

function lists(spec: FlagSpec): Reader {
	return (rest, env) => {
		const parsed = flagsOf(rest, spec);
		const names = parsed && showAll(parsed.args);
		if (!names) return null;
		if (names.length === 0) names.push(".");
		return [act(env, () => m["chat.approval.do.list"]({ names: folders(names) }))];
	};
}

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
	const names = showAll(paths);
	if (!names) return null;
	if (names.length === 0) names.push(".");
	return [act(env, () => m["chat.approval.do.list"]({ names: folders(names) }))];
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

/** mkdir and touch. */
function creates(spec: FlagSpec, text: (names: string) => string): Reader {
	return (rest, env) => {
		const parsed = flagsOf(rest, spec);
		const names = parsed && showAll(parsed.args);
		if (!names?.length) return null;
		return [writing(env, () => text(listAll(names)))];
	};
}

function transfers(spec: FlagSpec, text: (from: string, to: string) => string): Reader {
	return (rest, env) => {
		const parsed = flagsOf(rest, spec);
		const names = parsed && showAll(parsed.args);
		if (!names || names.length < 2) return null;
		const to = names[names.length - 1];
		return [writing(env, () => text(listAll(names.slice(0, -1)), to))];
	};
}

function deletes(env: Env, names: string[], folder: boolean): Action[] {
	const text = () => {
		if (names.length === 1)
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
	const names = parsed && showAll(parsed.args);
	if (!parsed || !names?.length) return null;
	const folder =
		has(parsed, "r", "R", "d", "recursive", "dir") || parsed.args.some((w) => w.text.endsWith("/"));
	return deletes(env, names, folder);
};

const rmdir: Reader = (rest, env) => {
	const parsed = flagsOf(rest, { bool: "v" });
	const names = parsed && showAll(parsed.args);
	return names?.length ? deletes(env, names, true) : null;
};

const chmod: Reader = (rest, env) => {
	// `-x` is a mode here, not a flag.
	const removing = (w: Word) => /^-[rwxXst]+$/.test(w.text);
	const parsed = flagsOf(
		rest.filter((w) => !removing(w)),
		{ bool: "Rvf", long: ["recursive"] }
	);
	if (!parsed) return null;
	const operands = rest.some(removing) ? parsed.args : parsed.args.slice(1);
	const names = showAll(operands);
	if (!names?.length) return null;
	const recursive = has(parsed, "R", "recursive");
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

function saved(env: Env, target: Word | "download"): Action | null {
	if (target === "download")
		return act(env, () => m["chat.approval.do.save_download"](), ["changes"]);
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
	const host = hostOf(parsed.args[0].text);
	if (!host || show(host) === null) return null;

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
		if (name === "O" || name === "remote-name") actions.push(saved(env, "download"));
		if (!value) continue;
		const text = value.text;
		if (name === "H" || name === "header") {
			if (text.startsWith("@")) return null;
		} else if (name === "w" || name === "write-out") {
			if (text.startsWith("@") || text.includes("%output")) return null;
		} else if (name === "o" || name === "output") {
			if (text !== "-" && text !== "/dev/null") actions.push(saved(env, value));
		} else if (name === "X" || name === "request") {
			if (text !== "GET" && text !== "HEAD") sends = true;
		} else if (name === "T" || name === "upload-file") {
			sends = true;
			if (!file(value, text)) return null;
		} else if (name === "F" || name === "form") {
			sends = true;
			// `;headers=@file` reads a second file.
			if (text.includes("headers=")) return null;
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
	const host = hostOf(parsed.args[0].text);
	if (!host) return null;
	const outputs = valuesOf(parsed, "O");
	if (outputs.length > 1) return null;
	const actions: (Action | null)[] = [
		networkAction(env, () => m["chat.approval.do.fetch"]({ host })),
	];
	const output = outputs[0];
	if (!output) actions.push(saved(env, "download"));
	else if (output.text !== "-" && output.text !== "/dev/null") actions.push(saved(env, output));
	if (actions.includes(null)) return null;
	return (actions as Action[]).map((a) => ({ ...a, fetch: true }));
};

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
		if (!HOST.test(side.host) || side.host === "scp" || side.host === "rsync") return null;
		if (!/^[\p{L}\p{N}._~/@+=,%*?[\]-]*$/u.test(side.path)) return null;
	}
	const target = sides[sides.length - 1];
	const sources = sides.slice(0, -1);
	const hosts = [...new Set(sources.map((s) => s.host))];
	if (hosts.length !== 1) return null;
	const from = showAll(sources.map((s) => (s.host === null ? s.word : s.path || ".")));
	const to = target.host === null ? show(target.word) : target.path ? show(target.path) : "";
	const [fromHost] = hosts;
	const remote = fromHost ?? target.host;
	if (!from || to === null || (fromHost !== null && target.host !== null)) return null;
	const host = remote === null ? null : show(remote);
	if (remote !== null && host === null) return null;
	const names = listAll(from);
	const text = () => {
		if (host === null) return m["chat.approval.do.copy"]({ from: names, to });
		if (fromHost !== null) return m["chat.approval.do.copy_from_host"]({ from: names, host, to });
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
	val: "nU",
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
function remoteOf(args: Word[]): { remote: string | null } | null {
	if (args.length > 2) return null;
	if (args[0] && !REMOTE_NAME.test(args[0].text)) return null;
	if (args[1] && !BRANCH.test(args[1].text)) return null;
	const remote = args[0] ? show(args[0]) : null;
	return args[0] && remote === null ? null : { remote };
}

function cloneSource(url: string): string | null {
	const match =
		/^https?:\/\/([A-Za-z0-9.-]+(?::\d+)?)\/([A-Za-z0-9._~/-]+)$/.exec(url) ??
		/^ssh:\/\/(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+(?::\d+)?)\/([A-Za-z0-9._~/-]+)$/.exec(url) ??
		/^[A-Za-z0-9._-]+@([A-Za-z0-9][A-Za-z0-9.-]*):([A-Za-z0-9._~/-]+)$/.exec(url);
	return match ? `${match[1]}/${match[2].replace(/^\//, "")}` : null;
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
	remote: looks({ bool: "v", long: ["verbose"] }, false),
	add: (rest, env) => {
		const parsed = flagsOf(rest, { bool: "Au", long: ["all", "update"] });
		if (!parsed || !insideRepo(parsed.args)) return null;
		return [act(env, () => m["chat.approval.do.git_stage"](), ["changes"])];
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
		const { remote } = to;
		const text = () => {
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
		const name = source && show(source);
		const into = parsed.args[1] ? show(parsed.args[1]) : "";
		if (!name || into === null) return null;
		const text = () =>
			into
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
	const sub = words[0]?.text;
	return sub && Object.hasOwn(GIT, sub) ? GIT[sub](words.slice(1), inner) : null;
};

// ---------------------------------------------------------------------------
// Packages, scripts and tests

const JS_PACKAGE =
	/^(@[A-Za-z0-9][A-Za-z0-9._~-]*\/)?[A-Za-z0-9][A-Za-z0-9._~-]*(@[A-Za-z0-9.^~<>=*_-]+)?$/;
const PIP_PACKAGE =
	/^[A-Za-z0-9][A-Za-z0-9._-]*(\[[A-Za-z0-9_,.-]+\])?((==|>=|<=|~=|!=|>|<)[A-Za-z0-9.*+_-]+(,(==|>=|<=|~=|!=|>|<)[A-Za-z0-9.*+_-]+)*)?$/;
const APT_PACKAGE = /^[a-z0-9][a-z0-9.+-]*(=[A-Za-z0-9.+:~-]+)?$/;
const BREW_PACKAGE = /^[a-z0-9][a-z0-9@.+_-]*$/;
/** A file on disk that looks like a name. */
const ARCHIVE = /\.(tgz|tar|gz|bz2|xz|zip|whl|deb)$/i;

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
	return [
		act(env, () => (extra ? m["chat.approval.do.with_options"]({ action: text() }) : text())),
	];
}

function scriptFile(env: Env, file: Word, extra: boolean): Action[] | null {
	const name = file.glob ? null : show(file);
	return name === null ? null : runs(env, () => m["chat.approval.do.run_script"]({ name }), extra);
}

const nodeManager: Reader = (rest, env) => {
	const [sub, ...args] = rest;
	switch (sub?.text) {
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
			return runs(env, () => m["chat.approval.do.tests"](), args.length > 0);
		case "run": {
			const script = args[0];
			if (!script || !/^[A-Za-z0-9][\w:.-]*$/.test(script.text)) return null;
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
		names.length
			? m["chat.approval.do.tests_in"]({ names: listAll(names) })
			: m["chat.approval.do.tests"]();
	return [act(env, text)];
}

const pytest: Reader = (rest, env) => {
	const parsed = flagsOf(rest, { bool: "vqxs", val: "km", longVal: ["tb"] });
	const names = parsed && showAll(parsed.args);
	return names ? tests(env, names) : null;
};

const npx: Reader = (rest, env) => {
	if (rest[0]?.text !== "vitest") return null;
	const words = rest.slice(rest[1]?.text === "run" ? 2 : 1);
	const parsed = flagsOf(words, { val: "t", long: ["run"] });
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
	const text = () =>
		names.length
			? m["chat.approval.do.make_target"]({ names: listAll(names) })
			: m["chat.approval.do.make"]();
	return [act(env, text)];
};

const inline = (env: Env) => [act(env, () => m["chat.approval.do.run_inline"]())];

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
	return first.text.startsWith("-") ? null : scriptFile(env, first, args.length > 0);
};

const node: Reader = (rest, env) => {
	const [first, ...args] = rest;
	if (!first) return null;
	if (first.text === "-e" || first.text === "-p") return args.length > 0 ? inline(env) : null;
	return first.text.startsWith("-") ? null : scriptFile(env, first, args.length > 0);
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
	if (!names?.length) return null;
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
	stat: readsFiles({
		bool: "Lft",
		val: "c",
		long: ["dereference", "terse"],
		longVal: ["format", "printf"],
	}),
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
	ls: lists({
		bool: "aAlhRtrS1dFGinosXpcuU",
		long: ["all", "almost-all", "human-readable", "recursive", "group-directories-first"],
		longVal: ["sort", "time"],
		longOpt: ["color"],
	}),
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
	echo: (_rest, env) => [printing(env)],
	// `printf -v` sets a variable.
	printf: (rest, env) =>
		rest.length > 0 && !/^-./.test(rest[0].text.replace(/^--$/, "")) ? [printing(env)] : null,
	mkdir: creates({ bool: "pv", val: "m", long: ["parents", "verbose"] }, (names) =>
		m["chat.approval.do.create_folder"]({ names })
	),
	touch: creates({ bool: "amc" }, (names) => m["chat.approval.do.create_file"]({ names })),
	cp: transfers(
		{ bool: "rRfapvniu", long: ["recursive", "force", "verbose", "archive"] },
		(from, to) => m["chat.approval.do.copy"]({ from, to })
	),
	mv: transfers({ bool: "fnviu", long: ["force", "verbose"] }, (from, to) =>
		m["chat.approval.do.move"]({ from, to })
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
	npm: nodeManager,
	pnpm: nodeManager,
	yarn: nodeManager,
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

/** The program's name, or null for a file that is run as a script. */
function programName(word: Word): string | null {
	const slash = word.text.lastIndexOf("/");
	if (slash < 0) return word.text;
	return SYSTEM_DIRS.has(word.text.slice(0, slash)) ? word.text.slice(slash + 1) : null;
}

// ---------------------------------------------------------------------------
// Wrappers

const SHELLS = new Set(["sh", "bash", "zsh"]);

/** Words that reach another computer or container as they are written here. */
const travels = (words: Word[]) => words.every((w) => !w.glob && !w.expanded && !w.tilde);

/** Inside another computer or container, this one's folder means nothing. */
function enter(env: Env, kind: Place["kind"], name: string): Env {
	const places = env.places.filter((p) => p.kind !== "folder");
	return { places: [...places, { kind, name }], depth: env.depth + 1, piped: false };
}

function containerExec(env: Env, words: Word[], flags: FlagSpec): Action[] | null {
	const parsed = flagsOf(words, { ...flags, leading: true });
	const [target, ...command] = parsed?.args ?? [];
	if (!target || command.length === 0 || env.piped || !travels(command)) return null;
	const name = HOST.test(target.text) ? show(target) : null;
	return name === null ? null : readWords(command, enter(env, "container", name));
}

function wrapper(program: string, rest: Word[], env: Env): Action[] | null | undefined {
	if (SHELLS.has(program)) {
		const [flag, script, ...others] = rest;
		if (flag && /^-(c|lc|ec)$/.test(flag.text)) {
			if (!script || others.length > 0 || env.piped || script.glob) return null;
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
				places: [...env.places, { kind: "admin", name: "" }],
				depth: env.depth + 1,
				piped: env.piped,
			});
		}
		case "timeout": {
			const [limit, ...command] = rest;
			if (!limit || !/^\d+(\.\d+)?[smhd]?$/.test(limit.text) || command.length === 0) return null;
			return readWords(command, { ...env, depth: env.depth + 1 });
		}
		case "multipass": {
			const [verb, target, ...after] = rest;
			if (verb?.text !== "exec" || !target || env.piped || !HOST.test(target.text)) return null;
			const separated = after[0]?.text === "--";
			const command = separated ? after.slice(1) : after;
			// Without `--`, multipass takes the command's flags for itself.
			if (!separated && command.some((w) => w.text.startsWith("-"))) return null;
			const name = show(target);
			if (name === null || command.length === 0 || !travels(command)) return null;
			return readWords(command, enter(env, "vm", name));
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
			const actions = readScript(command.map((w) => w.text).join(" "), enter(env, "host", name));
			return actions && actions.map((a) => ({ ...a, tags: [...a.tags, "network" as const] }));
		}
		default:
			return undefined;
	}
}

/** One program and its arguments. */
function readWords(words: Word[], env: Env): Action[] | null {
	if (env.depth > MAX_DEPTH) return null;
	const [first, ...rest] = words;
	// An assignment before a command changes what the command does.
	if (/^[A-Za-z_]\w*\+?=/.test(first.text)) return null;
	const program = programName(first);
	if (program === null) return scriptFile(env, first, rest.length > 0);
	if (first.glob) return null;
	const wrapped = wrapper(program, rest, env);
	if (wrapped !== undefined) return wrapped;
	return Object.hasOwn(READERS, program) ? READERS[program](rest, env) : null;
}

function readCommandLine(command: Command, env: Env): Action[] | null {
	const actions = readWords(command.words, env);
	if (!actions) return null;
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
		const own = readCommandLine(command, { ...env, piped });
		if (!own) return null;
		if (fetched) {
			// What was downloaded may only be looked at, or saved by a redirection.
			const program = programName(command.words[0]);
			const extra = own.length - (command.saves.length > 0 ? 1 : 0);
			if (program === null || !FILTERS.has(program) || extra > 0) return null;
		}
		fetched ||= own.some((a) => a.fetch);
		actions.push(...own);
	}
	return actions;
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
		if (words.length !== 2 || saves.length > 0 || dir.glob || dir.text.startsWith("-")) return null;
		const name = show(dir);
		pipelines = pipelines.slice(1);
		if (name === null || pipelines.length === 0 || pipelines.some((p) => p.op !== "&&"))
			return null;
		inner = { ...env, places: [...env.places, { kind: "folder", name }] };
	}

	const actions: Action[] = [];
	for (const pipeline of pipelines) {
		const own = readPipeline(pipeline, inner);
		if (!own) return null;
		actions.push(...own);
	}
	return actions;
}

// ---------------------------------------------------------------------------
// Rendering

const placeKey = (places: Place[]) => JSON.stringify(places);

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
				return m["chat.approval.do.as_admin"]({ action });
		}
	}, sentence);
}

function render(all: Action[]): string | null {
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
	const sentences = [
		...new Set(
			actions.map((a) => {
				const sentence =
					a.kind === "read"
						? m["chat.approval.do.read"]({ names: list(a.names) })
						: a.kind === "search"
							? m["chat.approval.do.search"]({ names: folders(a.names) })
							: a.text();
				return shared ? sentence : placed(sentence, a.places);
			})
		),
	];
	if (sentences.length > MAX_ACTIONS) return null;
	const joined = sentences.reduce((first, next) =>
		m["chat.approval.do.then"]({
			first,
			next: next.charAt(0).toLocaleLowerCase() + next.slice(1),
		})
	);
	return shared ? placed(joined, actions[0].places) : joined;
}

const TOP: Env = { places: [], depth: 0, piped: false };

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
