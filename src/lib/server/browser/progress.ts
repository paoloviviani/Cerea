/**
 * What the browsing loop knows about progress, kept apart from the loop so it can be tested alone:
 *
 *  - `describeChange`: one short sentence for what a click did to the page, from the runtime's own
 *    before/after diff ("opened: 3 new items (Save, Back, Delete)", "closed", "nothing changed").
 *  - `RepeatGuard`: the same action again and again with the page back where it was (a toggle that
 *    opens and closes, a button that does nothing) is said once, and refused when it goes on.
 *  - `WriteTracker`: a write (a Save or Submit the user approved) counts as done only with evidence
 *    the loop itself saw: a success message after it, or the written value read back from a page that
 *    was loaded again. Otherwise it is reported as clicked, not confirmed. A text copied from one
 *    field to another (a read, a switch of month or tab, a fill) is held to more: a success message is
 *    not proof of where it was saved, so it counts only when the target field was read back whole,
 *    after the switch and after the save. The same tracker says when that proof is in, so the loop can
 *    tell the model to finish instead of checking again.
 *
 * Nothing here runs script in a page or reads anything the runtime did not show the model.
 */

/** What changed on the page since the last look, as the runtime's diff said it (labels are already clean). */
export interface ChangeInfo {
	navigated: boolean;
	url: string;
	/** Names of controls that appeared. */
	added: string[];
	/** Names of controls that went away. */
	removed: string[];
	/** Lines of controls whose state or value changed. */
	changed: string[];
	textAdded: string[];
	textRemoved: string[];
	/** The clicked control now says it is expanded / no longer does (aria-expanded). */
	expandedNow?: boolean;
	expandedBefore?: boolean;
}

export type ChangeKind = "navigated" | "opened" | "closed" | "updated" | "text" | "none";

const list = (names: string[], max = 4): string => {
	const shown = names.slice(0, max).map((n) => n || "unnamed");
	return shown.join(", ") + (names.length > max ? `, +${names.length - max} more` : "");
};
const items = (n: number) => `${n} ${n === 1 ? "item" : "items"}`;

export function changeKind(c: ChangeInfo): ChangeKind {
	if (c.navigated) return "navigated";
	if (c.expandedNow === true && c.expandedBefore !== true) return "opened";
	if (c.expandedNow !== true && c.expandedBefore === true) return "closed";
	if (c.added.length > 0 && c.removed.length === 0) return "opened";
	if (c.removed.length > 0 && c.added.length === 0) return "closed";
	if (c.added.length > 0 || c.removed.length > 0 || c.changed.length > 0) return "updated";
	if (c.textAdded.length > 0 || c.textRemoved.length > 0) return "text";
	return "none";
}

export function describeChange(c: ChangeInfo): string {
	switch (changeKind(c)) {
		case "navigated":
			return `navigated to ${c.url}`;
		case "opened":
			return c.added.length > 0
				? `opened: ${items(c.added.length)} appeared (${list(c.added)})`
				: "opened (it now says it is expanded)";
		case "closed":
			return c.removed.length > 0
				? `closed: ${items(c.removed.length)} went away (${list(c.removed)})`
				: "closed (it no longer says it is expanded)";
		case "updated": {
			const parts: string[] = [];
			if (c.added.length > 0) parts.push(`${items(c.added.length)} appeared (${list(c.added)})`);
			if (c.removed.length > 0)
				parts.push(`${items(c.removed.length)} went away (${list(c.removed)})`);
			if (parts.length === 0) parts.push(`changed: ${list(c.changed, 2)}`);
			return `page updated: ${parts.join("; ")}`;
		}
		case "text": {
			const shown = c.textAdded[0] ? `: ${c.textAdded[0]}` : "";
			return `page text changed (+${c.textAdded.length}/-${c.textRemoved.length} lines${shown})`;
		}
		default:
			return "nothing changed on the page";
	}
}

/** A stable, short fingerprint of what the page showed: equal fingerprints are the same state. */
export function fingerprint(parts: Iterable<string>): string {
	let h = 5381;
	let n = 0;
	for (const p of [...parts].sort()) {
		n += 1;
		for (let i = 0; i < p.length; i += 1) h = ((h * 33) ^ p.charCodeAt(i)) >>> 0;
		h = ((h * 33) ^ 10) >>> 0;
	}
	return `${n}:${h.toString(36)}`;
}

/**
 * Repeats of one action. The loop gives each finished click/press/select its key (what it was
 * aimed at), the state fingerprint before and after, and what the change was.
 */
export class RepeatGuard {
	private key: string | undefined;
	private label = "";
	private states: string[] = [];
	private kinds: ChangeKind[] = [];

	constructor(
		/** After this many identical actions that left the page where it was, another is refused. */
		readonly limit = 3
	) {}

	/** The number of identical actions in a row so far. */
	get count(): number {
		return this.kinds.length;
	}

	private cycled(): boolean {
		const last = this.states.at(-1);
		return last !== undefined && this.states.slice(0, -1).includes(last);
	}

	/** Said to the model right after the action: it is repeating itself. */
	note(): string | undefined {
		if (this.count < 2 || !this.cycled()) return undefined;
		const n = this.count;
		if (this.kinds.includes("opened") && this.kinds.includes("closed"))
			return `you ${this.label} ${n}× in a row: it opens and closes; after opening it, click an item in it.`;
		if (this.kinds.every((k) => k === "none"))
			return `you ${this.label} ${n}× in a row and nothing changed on the page; try something else.`;
		return `you ${this.label} ${n}× in a row and the page is back where it was; try something else.`;
	}

	/** Before the action runs: a refusal sentence when it would be one more of a loop that goes nowhere. */
	refusal(key: string): string | undefined {
		if (key !== this.key || this.count < this.limit || !this.cycled()) return undefined;
		return `Not run: ${this.note() ?? `you ${this.label} ${this.count}× in a row with no net progress`}. The same action again would change nothing; choose a different one.`;
	}

	record(key: string, label: string, before: string, after: string, kind: ChangeKind): void {
		if (key !== this.key) {
			this.key = key;
			this.label = label;
			this.states = [before];
			this.kinds = [];
		}
		this.states.push(after);
		this.kinds.push(kind);
	}

	/** Another kind of action in between ends the run. */
	reset(): void {
		this.key = undefined;
		this.states = [];
		this.kinds = [];
	}
}

/**
 * Enter (a fill that submits, or the key) that changed nothing on the page but the field it was
 * typed in: the page did not take it. A picker that shows a month is the case that cost a task its
 * steps: typing the month and pressing Enter leaves the form as it was, and the field then reads
 * like the month was switched. `ref` is the field (absent for a bare key press: nothing may have changed).
 */
export function enterChangedNothing(c: ChangeInfo, ref: string | undefined): boolean {
	if (c.navigated || c.added.length > 0 || c.removed.length > 0) return false;
	if (c.textAdded.length > 0 || c.textRemoved.length > 0) return false;
	return c.changed.every((line) => ref !== undefined && line.startsWith(`[${ref}]`));
}

/** What the model is told when Enter changed nothing: say how to tell, and what to try. */
export const ENTER_CHANGED_NOTHING =
	"Enter changed nothing on the page except this field's own text. A picker or list (a month, a date) is not set by typing and Enter: click the field, click the option you want, then check that the page changed (the field's value and what the form below it shows).";

/**
 * A task that goes round in a circle: a short run of actions (click the field, choose a value, copy,
 * go back, paste ...) done again and again with the page in the same state each time round. The
 * single-action `RepeatGuard` cannot see it, because other actions come in between. This one
 * looks at the whole sequence: the last `repeats` rounds are the same actions on the same page
 * states, for a round of 2 to `maxPeriod` actions. Then the task is not getting anywhere and
 * stops, with its reason, instead of using every step it has.
 */
export class CycleGuard {
	private seq: Array<{ key: string; state: string }> = [];

	constructor(
		readonly repeats = 3,
		readonly maxPeriod = 12
	) {}

	/** Records an action about to run on a page in this state; the length of the round when it is a circle. */
	record(key: string, state: string): number | undefined {
		this.seq.push({ key, state });
		const keep = this.repeats * this.maxPeriod;
		if (this.seq.length > keep) this.seq.splice(0, this.seq.length - keep);
		const n = this.seq.length;
		for (let period = 2; period <= this.maxPeriod; period += 1) {
			if (n < this.repeats * period) break;
			let same = true;
			for (let i = n - 1; i >= n - (this.repeats - 1) * period && same; i -= 1) {
				const a = this.seq[i];
				const b = this.seq[i - period];
				same = a.key === b.key && a.state === b.state;
			}
			if (same) return period;
		}
		return undefined;
	}

	/** A write that went through, or a fill that changed a field: the task is making headway. */
	reset(): void {
		this.seq = [];
	}
}

const FAILURE =
	/\b(not (been )?(saved|updated|sent|submitted)|fail(ed|ure)?|error|unable|could ?n[o']t|cannot|can't|invalid|denied|unsuccessful)\b/i;
const SUCCESS =
	/\b(success(ful(ly)?)?|(has|have|was|were) been (saved|updated|created|submitted|sent|published|added)|changes (were |have been )?saved|(saved|updated|submitted|sent|published|added|created)[.!]?$|thank you|confirmed)\b/i;

/** Whether a line the page showed reads as the page's own confirmation that something went through. */
export function looksLikeSuccess(line: string): boolean {
	const text = line.trim();
	return text.length > 0 && text.length <= 200 && SUCCESS.test(text) && !FAILURE.test(text);
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();
/** A snapshot line without its role and quotes: `text "Saved."` and `alert "Saved."` both read `Saved.`. */
export const plainLine = (s: string): string => squash(s).replace(/^(?:[a-z]+ )?"(.*)"$/i, "$1");

export type WriteEvidence = "toast" | "reread" | "readback";

export interface WriteRecord {
	n: number;
	/** The action the user approved ("Click Save"). */
	action: string;
	/** What was typed into fields before it (never shown; used only to match a re-read). */
	values: string[];
	/** The page had been loaded again (or the commit itself moved it) since. */
	loadedSince: boolean;
	/** Lines the page showed before the commit: a message that was already there is no confirmation. */
	before: Set<string>;
	confirmed: boolean;
	evidence?: WriteEvidence;
	/** The message seen, for a toast. */
	seen?: string;
	/** Copied texts typed before this commit: while one is unproven, a message or a reload confirms nothing. */
	copies: CopyFill[];
}

/** A text this long that was read earlier in the task and is typed again is a copy, not a new text. */
export const COPY_MIN_LENGTH = 20;

/**
 * A text filled into a field that the task had read before (the copy of a long description to the
 * next month). `epoch` counts the page switches (a click, a choice or an address that changed the page)
 * so "the target state" is known without knowing the page.
 */
export interface CopyFill {
	text: string;
	/** The switch count at the fill, and when the text was first read. */
	epoch: number;
	sourceEpoch: number;
	seq: number;
	/** The commit (Save) that followed the fill, once there is one. */
	commitSeq?: number;
	/** The fill happened in the page state the text was read from: no switch in between. */
	sameState: boolean;
	/** What the page's inputs said at the fill (`stateSignature`): the target month, tab or view. */
	sig: string;
	/** The page was loaded again after the save: its inputs then say what the server kept, not what was typed. */
	reloaded: boolean;
	/** The field was read whole after the fill and after the save, in the state of the fill, and held the text. */
	readBack: boolean;
}

export class WriteTracker {
	readonly records: WriteRecord[] = [];
	readonly copies: CopyFill[] = [];
	private fills: string[] = [];
	private unsaved: CopyFill[] = [];
	private reads: Array<{ epoch: number; text: string }> = [];
	private seq = 0;
	private epoch = 0;

	/** The page was switched (another month, tab or address): what was read before is another state. */
	noteSwitch(): void {
		this.epoch += 1;
	}

	noteFill(text: string, sig = ""): void {
		if (text.trim()) this.fills.push(squash(text));
		if (text.length < COPY_MIN_LENGTH) return;
		const source = this.reads.find((r) => r.text.includes(text));
		if (!source) return;
		const copy: CopyFill = {
			text,
			epoch: this.epoch,
			sourceEpoch: source.epoch,
			seq: (this.seq += 1),
			sameState: source.epoch === this.epoch,
			sig,
			reloaded: false,
			readBack: false,
		};
		this.copies.push(copy);
		this.unsaved.push(copy);
	}

	/**
	 * A field's value as the runtime returned it (extract), not as the model was shown it: it is
	 * compared exactly, line breaks and trailing spaces included.
	 */
	observeField(text: string, sig = ""): void {
		this.seq += 1;
		this.reads.push({ epoch: this.epoch, text });
		for (const c of this.copies) {
			if (c.readBack || !text.includes(c.text)) continue;
			// In the state of the fill: no switch since, or (after the page was loaded again, so the inputs
			// say what the server kept) the same inputs as at the fill.
			const there = c.epoch === this.epoch || (c.reloaded && sig !== "" && sig === c.sig);
			if (there && this.seq > c.seq && this.seq > (c.commitSeq ?? 0)) c.readBack = true;
		}
		// A message seen before the proof was held back: it confirms the write now.
		for (const rec of this.records) {
			if (!rec.confirmed && rec.seen && rec.copies.length > 0 && !this.holdsBack(rec)) {
				rec.confirmed = true;
				rec.evidence = "readback";
			}
		}
	}

	private proven(c: CopyFill): boolean {
		return c.readBack && !c.sameState;
	}

	/** A copy nobody has shown to be in its target: not proven, and not redone and proven since. */
	get unprovenCopies(): CopyFill[] {
		return this.copies.filter(
			(c) =>
				!this.proven(c) &&
				!this.copies.some((d) => d.seq > c.seq && d.text === c.text && this.proven(d))
		);
	}

	private holdsBack(rec: WriteRecord): boolean {
		return rec.copies.some((c) => !this.proven(c));
	}

	/** The newest write is confirmed and what it copied was read back in its target: nothing is left to check. */
	get proofComplete(): boolean {
		const last = this.records.at(-1);
		return (
			last !== undefined &&
			last.confirmed &&
			last.copies.length > 0 &&
			this.unprovenCopies.length === 0
		);
	}

	/** The user approved and the runtime ran a commit (a save, a submit). */
	commit(action: string, pageLines: Iterable<string>, loaded: boolean): WriteRecord {
		const rec: WriteRecord = {
			n: this.records.length + 1,
			action,
			values: this.fills,
			loadedSince: loaded,
			before: new Set([...pageLines].map(plainLine)),
			confirmed: false,
			copies: this.unsaved,
		};
		const at = (this.seq += 1);
		for (const c of this.unsaved) {
			c.commitSeq = at;
			// A read before the save shows what the form held, not what was saved.
			c.readBack = false;
		}
		this.unsaved = [];
		this.fills = [];
		this.records.push(rec);
		return rec;
	}

	/** An address was opened or the page was loaded again after the writes so far. */
	noteLoad(): void {
		for (const r of this.records) r.loadedSince = true;
		for (const c of this.copies) if (c.commitSeq !== undefined) c.reloaded = true;
	}

	private latestOpen(): WriteRecord | undefined {
		return this.records.findLast((r) => !r.confirmed);
	}

	/** Lines the page showed after the commit: a new success message confirms the newest write. */
	observeLines(lines: string[]): string | undefined {
		const rec = this.latestOpen();
		if (!rec) return undefined;
		for (const raw of lines) {
			const line = plainLine(raw);
			if (rec.before.has(line) || !looksLikeSuccess(line)) continue;
			rec.seen = line;
			// A message does not say where the text went: a copy is proven by reading its target.
			if (this.holdsBack(rec)) return undefined;
			rec.confirmed = true;
			rec.evidence = "toast";
			return line;
		}
		return undefined;
	}

	/** Text the model read (snapshot, query, extract): the written value there, after a load, confirms. */
	observeRead(text: string): void {
		const hay = squash(text);
		for (const rec of this.records) {
			if (rec.confirmed || !rec.loadedSince || this.holdsBack(rec)) continue;
			const wanted = rec.values.filter((v) => v.length >= 4);
			if (wanted.length === 0) continue;
			if (wanted.every((v) => hay.includes(v.slice(0, 200)))) {
				rec.confirmed = true;
				rec.evidence = "reread";
			}
		}
	}

	get unconfirmed(): WriteRecord[] {
		return this.records.filter((r) => !r.confirmed);
	}
}

/** The sentence the report carries for the writes the loop could not confirm (and those it could). */
export function writesReport(records: WriteRecord[], unproven: CopyFill[] = []): string {
	const lines: string[] = [];
	const why = (c: CopyFill) =>
		c.sameState
			? "the text was typed in the same page state it was read from (no switch to another month, tab or page in between), so it is not shown to be in the target"
			: "the target field was not read back (extract, whole) after the switch and after the save holding exactly the text that was typed in";
	for (const r of records) {
		if (r.confirmed) {
			lines.push(
				r.evidence === "toast"
					? `Confirmed: ${r.action}: the page showed "${r.seen ?? "a success message"}" after it.`
					: r.evidence === "readback"
						? `Confirmed: ${r.action}: the target field was read back whole after the switch and the save, and held the text.`
						: `Confirmed: ${r.action}: the saved value was read back from the page after loading it again.`
			);
			continue;
		}
		const bad = r.copies.find((c) => unproven.includes(c));
		lines.push(
			bad
				? `Not verified: ${r.action} was clicked${r.seen ? ` and the page showed "${r.seen}"` : ""}, but a message is not proof of where a copied text went: ${why(bad)}. Do not report the copy as done.`
				: `Not confirmed: ${r.action} was clicked, but the page showed no success message afterwards and the value was not read back from a reloaded page. The write may not have happened.`
		);
	}
	// A copy that was typed and never saved by a click the loop saw: the same words.
	for (const c of unproven) {
		if (records.some((r) => r.copies.includes(c))) continue;
		lines.push(
			`Not verified: a text of ${c.text.length} characters was typed in, but ${why(c)}. Do not report the copy as done.`
		);
	}
	return lines.join("\n");
}
