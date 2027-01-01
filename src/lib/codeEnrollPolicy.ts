/**
 * The machine-policy half of the Pair-a-machine dialog: what a person can
 * choose, which `galopin enroll` flags that turns into, and the `policy.json`
 * the machine will then hold.
 *
 * Pure, so it has its own specs independent of rendering. Three rules it
 * keeps, each pinned in `codeEnrollPolicy.spec.ts`:
 *
 * - a default emits **nothing**: the printed command carries a flag only for
 *   a choice that differs from what `enroll` does on its own — with two
 *   exceptions: billing, always named (`--default-group` or `--group`, since
 *   `enroll` requires one to be chosen), and the engine, always named: a computer paired before keeps its recorded engine
 *   when the command does not say one, so a silent default would be ignored;
 * - there are no machine limits (ADR 0109): the dialog prints no `--limit`, and galopin ignores
 *   one if an old command is pasted;
 * - every value a person types is shell-quoted (`quoteShellArg`), so a path
 *   with spaces or a glob with `*` reaches `enroll` as one argument.
 *
 * `FLAG_CONTROLS` names the dialog control behind each exposed flag, which
 * `enrollFlags.spec.ts` checks against the flag table.
 */
import { ENROLL_FLAGS } from "#lib/enrollFlags.ts";

/** The coding engines a machine can run (ADR 0110); opencode is `enroll`'s default. `auto` is
 * whichever are on the computer, opencode installed if none is. */
export type EnrollEngine = "auto" | "opencode" | "goose" | "vibe";

/** A group this person can bill, as `GET /api/v3/billing-accounts` lists them. */
export interface BillingGroup {
	/** The group's name: what `--group` takes. */
	id: string;
	isDefault: boolean;
}

/** Several groups and no default: `--default-group` would be refused, so a group must be chosen. */
export function groupMustBeChosen(groups: BillingGroup[], group: string): boolean {
	return groups.length > 1 && !groups.some((g) => g.isDefault) && !group;
}

/** Everything the dialog lets a person choose about the machine's policy (ADR 0180). What
 * pairing always turns on (terminals, the command shell, agent tools, background subagents,
 * a project's own setup) has no choice here. */
export interface EnrollPolicyChoices {
	/** `--engine`, printed for opencode too (see the rules above). */
	engine: EnrollEngine;
	/** The inverse of the dialog's "Force Pystino models". */
	allowOpencodeProvider: boolean;
	workspaceRoots: string[];
	fileDeny: string[];
	/** The billing group to pin with `--group` (its name). Empty: the person's default group,
	 * `--default-group`, which the computer then follows. The two never print together
	 * (enroll refuses the pair). */
	group: string;
}

export function defaultPolicyChoices(): EnrollPolicyChoices {
	return {
		engine: "auto",
		allowOpencodeProvider: false,
		workspaceRoots: [],
		fileDeny: [],
		group: "",
	};
}

/** The dialog control behind each exposed flag: its `data-testid`. */
export const FLAG_CONTROLS: Readonly<Record<string, string>> = {
	"allow-opencode-provider": "enroll-force-pystino",
	"workspace-root": "enroll-workspace-roots",
	"file-deny": "enroll-file-deny",
	"default-group": "enroll-group",
	group: "enroll-group",
	engine: "enroll-install",
};

/** The flags the dialog has a control for, in the file's own terms. */
export function exposedFlags(): string[] {
	return ENROLL_FLAGS.filter((flag) => flag.exposed).map((flag) => flag.flag);
}

/** POSIX single-quoting: closes the quote, appends a literal single quote via
 * `'"'"'`, reopens it. Every value a person types goes through it. */
export function quoteShellArg(value: string): string {
	return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/** Trimmed, non-empty values of a repeatable list. */
function listed(values: string[]): string[] {
	return values.map((value) => value.trim()).filter((value) => value !== "");
}

/** Whether `--allow-opencode-provider` applies: goose has no providers of its own. */
export function keepsOwnProviders(
	choices: Pick<EnrollPolicyChoices, "allowOpencodeProvider"> & { engine?: EnrollEngine }
): boolean {
	return choices.engine !== "goose" && choices.allowOpencodeProvider;
}

/** The enroll flags the choices turn into, already shell-quoted, in a fixed
 * order. Defaults contribute nothing, except billing and the engine. Without an
 * engine none is named, and a computer paired before keeps its own; with
 * `keepBilling`, the same goes for who pays. */
export function policyFlagArgs(
	choices: Omit<EnrollPolicyChoices, "engine"> & { engine?: EnrollEngine },
	{ keepBilling = false }: { keepBilling?: boolean } = {}
): string[] {
	const args: string[] = [];
	if (choices.engine) args.push("--engine", choices.engine);
	if (choices.group) args.push("--group", quoteShellArg(choices.group));
	else if (!keepBilling) args.push("--default-group");
	if (keepsOwnProviders(choices)) args.push("--allow-opencode-provider");
	for (const root of listed(choices.workspaceRoots)) {
		args.push("--workspace-root", quoteShellArg(root));
	}
	for (const glob of listed(choices.fileDeny)) args.push("--file-deny", quoteShellArg(glob));
	return args;
}

/** How many Advanced controls differ from the dialog's own opening state, for
 * the Advanced summary's count (the preview carries the values themselves). */
export function advancedChangedCount(choices: EnrollPolicyChoices): number {
	return [
		choices.group !== "",
		keepsOwnProviders(choices),
		listed(choices.workspaceRoots).length > 0,
		listed(choices.fileDeny).length > 0,
	].filter(Boolean).length;
}

/** The `policy.json` fields `enroll` writes from these flags: what the dialog
 * promises. Compared (in `codeEnrollParity.spec.ts`) with the file a real
 * `galopin enroll` writes for the printed command. `opencodeProviders` is the
 * one promise that lands in `opencode.json` instead: whether its provider
 * allowlist is left out. */
export interface PromisedPolicy {
	workspaceRoots: string[];
	allowFreeModels: false;
	fileDeny: string[];
	terminal: "allowed";
	maxTerminals: 8;
	commandShell: "allowed";
	agentTools: "allowed";
	backgroundSubagents: "allowed";
	/** Marks a pairing under ADR 0180's rules. */
	pairingRules: 2;
	opencodeBuiltinProviders: boolean;
}

export function promisedPolicy(choices: EnrollPolicyChoices): PromisedPolicy {
	return {
		workspaceRoots: listed(choices.workspaceRoots),
		// Never set by an enroll any more; only an older pairing has it.
		allowFreeModels: false,
		fileDeny: listed(choices.fileDeny),
		terminal: "allowed",
		maxTerminals: 8,
		commandShell: "allowed",
		agentTools: "allowed",
		backgroundSubagents: "allowed",
		pairingRules: 2,
		opencodeBuiltinProviders: keepsOwnProviders(choices),
	};
}
