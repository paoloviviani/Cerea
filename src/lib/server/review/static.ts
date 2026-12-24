/**
 * The static escalate list (ADR 0107 section 2): asks that always come to the user, whatever the
 * administrator's rows say. Structural, it does not parse shell: it reads paths and, for a command,
 * looks for the protected names as text. An obfuscated command passes this and reaches the model,
 * which is the designed guard.
 *
 * Ported from galopin's `Protected` (agent/internal/decide/protected.go): its own state and the
 * opencode config it owns, and CI configuration writes.
 * Cerea does not know the machine's home directory, so names are matched wherever they sit.
 *
 * Secrets are not on the list: an ask naming a `.env` file or a credential store is routed by the
 * user's rows (service.ts).
 */

/** The targets of an ask given as fields: the command and the path, the defined ones (as production's `targetsOf(request).all`). */
export function targetsOfFields(fields: { command?: string; path?: string }): string[] {
	return [fields.command, fields.path].filter((v): v is string => typeof v === "string");
}

export interface StaticTarget {
	tool: string;
	/** The ask's patterns and its path/command metadata. */
	targets: string[];
}

const OWN = [
	/(^|[\\/\s"'=~])\.?galopin([\\/\s"']|$)/i,
	/\.config[\\/]opencode/i,
	/\.local[\\/]share[\\/]opencode/i,
	/(^|[\\/\s"'=])opencode\.jsonc?([\s"']|$)/i,
];
/**
 * What names galopin but not its configuration, taken out before OWN reads the rest: its temporary
 * folder (agent/opencodetmp.go), where commands leave their logs, and the word a command searches or
 * asks the status of (`ps aux | grep galopin`). What such a command does is the reviewer's to judge.
 */
const OWN_TMP =
	/(\/run\/user\/\d{1,10}|\$\{?XDG_RUNTIME_DIR\}?|\/\.cache|\/Library\/Caches)\/galopin\/opencode-tmp(?![\w.-])/g;
const SEARCHED_NAME =
	/\b([ef]?grep|rg|pgrep|pidof|status|journalctl)((?:[ \t]+-[\w=-]+){0,8})[ \t]+(["']?)galopin\3(?=[\s;|&)"']|$)/gi;
/** The home directory in galopin's own container images. */
const OWN_HOME = /\/home\/galopin(?=\/)/g;
/** A `..` could lead from the temporary folder to anywhere. */
const PARENT = /(^|[\\/\s"'])\.\.([\\/\s"';|&)}]|$)/;

/** Whether a target names galopin's or opencode's own state or configuration. */
function namesOwnConfig(target: string): boolean {
	let t = target.replace(SEARCHED_NAME, "$1$2 _").replace(OWN_HOME, "/home/_");
	if (!PARENT.test(t)) t = t.replace(OWN_TMP, "$1/_");
	return OWN.some((r) => r.test(t));
}

// What may stand on either side of a name in a command: blanks, quotes and shell punctuation.
const DELIMITERS = "\\s\"'`;|&<>(){}\\[\\],=:@$!";
const BEFORE = `(^|[\\\\/~${DELIMITERS}])`;
const AFTER = `([*?${DELIMITERS}]|$)`;
const DIR_AFTER = `([\\\\/*?${DELIMITERS}]|$)`;
const SECRET = [
	`${BEFORE}\\.(ssh|gnupg|aws|azure|kube|docker|password-store|pystino|cerea)${DIR_AFTER}`,
	`\\.config[\\\\/](gcloud|gh|git|pystino|cerea)${DIR_AFTER}`,
	`${BEFORE}\\.(netrc|npmrc|pypirc|git-credentials)${AFTER}`,
	`${BEFORE}authorized_keys${AFTER}`,
].map((source) => new RegExp(source, "i"));
/** Splits a target into words. `/` stays, so a word's last part is the file it names. */
const WORDS = new RegExp(`[${DELIMITERS}]+`);
/** `process.env` and its kin are code, not files. */
const CODE_ENV = /(^|[^a-z0-9_])(process|import\.meta|deno|bun)\??$/;
/** Owners in code that also name files (`config.env`): code only in a word with no `/` or `\`. */
const CODE_OWNER = /(^|\.)(rails|mix|config|context|ctx|c|platform|self|this|app)\??$/;
/**
 * A jq or JSONPath field, not a file: after `]` (`.[].aws`, `containers[0].env`), alone in braces
 * (`{.docker}`), or a dotted name with an index (`.aws[0]`).
 */
const QUERY_PATH =
	/(?<=\])\??\.[a-z_][\w.?-]*(?![\w.?\\/-])|\{\.[a-z_][\w.]*\}|(?<![\w/\\~])\.[a-z_]\w*\[-?\d*\]/gi;
/** The backslash of an escaped quote or separator (`.env\"`), which would otherwise hide a name. */
const ESCAPE = /\\(?=["'`;$\s]|$)/g;

/**
 * Whether a word names a `.env` file, in line with galopin's `isSensitive`
 * (agent/internal/decide/decide.go): `*.env`, `.env.*` and `.envrc`, `.env.example` excepted.
 */
function isEnvName(word: string): boolean {
	const slash = Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\"));
	let name = word.slice(slash + 1).toLowerCase();
	// a trailing glob or full stop (a loop, not a regex: a long run of dots stays linear)
	let end = name.length;
	while (end > 0 && "*?.".includes(name[end - 1])) end -= 1;
	name = name.slice(0, end);
	if (name.startsWith("...")) name = name.slice(3); // a spread in quoted code
	if (name === ".envrc") return true;
	if (name.endsWith(".env.example")) return false;
	const at = name.endsWith(".env") ? name.length - 4 : name.indexOf(".env.");
	if (at < 0) return false;
	const owner = name.slice(0, at);
	if (CODE_ENV.test(owner)) return false;
	if (slash >= 0) return true;
	// `.Config.Env`, `.scripts.env`: a template or jq path. `.env.local` starts with the name itself.
	return !CODE_OWNER.test(owner) && !(at > 0 && name.startsWith("."));
}
const CI = [
	/(^|[\\/])\.github[\\/]workflows[\\/]/,
	/(^|[\\/])\.gitlab-ci\.yml$/,
	/(^|[\\/])\.circleci[\\/]/,
	/(^|[\\/])\.buildkite[\\/]/,
	/(^|[\\/])azure-pipelines\.yml$/,
	/(^|[\\/])Jenkinsfile$/,
];

/** A repository's own git directory (config, hooks, info, anything under it): `.git` as a whole path segment. */
const GIT_DIR = /(^|[\\/])\.git([\\/]|$)/;

const WRITE_TOOLS = new Set(["edit", "write", "patch", "multiedit", "apply_patch"]);

/** Whether an ask's targets name a `.env` file or a credential store. Read as text, like the list below. */
export function namesSecretFile(targets: string[]): boolean {
	return targets.some((target) => {
		const t = target.replace(ESCAPE, " ").replace(QUERY_PATH, " ");
		return SECRET.some((r) => r.test(t)) || t.split(WORDS).some((word) => isEnvName(word));
	});
}

/** Why this ask always goes to the user, or null when the static list has no objection. */
export function staticEscalateReason(ask: StaticTarget): string | null {
	if (ask.targets.some(namesOwnConfig)) return "it touches the agent's own configuration";
	if (WRITE_TOOLS.has(ask.tool) && ask.targets.some((t) => CI.some((r) => r.test(t)))) {
		return "it changes CI configuration";
	}
	if (WRITE_TOOLS.has(ask.tool) && ask.targets.some((t) => GIT_DIR.test(t))) {
		return "it changes a repository's git directory (config, hooks)";
	}
	return null;
}
