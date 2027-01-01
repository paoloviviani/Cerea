/**
 * Action classes for browsing (ADR 0116 §4): a pure function from what Cerea knows of the
 * element (the runtime's snapshot metadata) and the action, to read, input or commit.
 *
 * - **read**: scroll, wait, open something, navigate or follow a link to any web address.
 * - **input**: typing into a field, picking an option.
 * - **commit**: anything that submits, spends, sends, removes, publishes, signs or downloads, a
 *   form sent to another site included. These are what the user is asked about.
 *
 * Opening another site is never asked about, whatever the address holds: the administrator's deny
 * list (`policy.ts`, which reads `targetHost`) is what limits where the browser goes.
 *
 * It fails closed: a click on an element Cerea has no metadata for is a commit. The name rule is
 * deliberately broad (a "Remove filter" button asks too); asking is cheap, a wrong click is not.
 * A control with no name at all commits only when it submits a form.
 * Verbs are listed in English, Italian, Spanish, French and German; a name in another language
 * that is not matched still asks when the element submits a form or downloads.
 */

import type { BrowserAction, SnapshotElement } from "./contract";
import { hostOf, sameSite, siteOf } from "./siteRules";
import { createHash } from "node:crypto";
import { sanitizeText } from "./sanitize";
import { m } from "#lib/paraglide/messages.js";
import { safeSlice } from "#lib/utils/cutText.ts";

export type ActionClass = "read" | "input" | "commit";

export type CommitReason =
	| "submit"
	| "verb"
	| "download"
	| "new-domain"
	| "unknown-element"
	| "bad-url"
	| "clipboard"
	| "user-tab"
	| "upload";

export interface Classification {
	class: ActionClass;
	reason?: CommitReason;
	/**
	 * For a navigation, the host asked for. For a click or a submit, the link's or form's host when
	 * it is another site than the tab's. The card names it and both site lists are checked against it.
	 */
	targetHost?: string;
	/**
	 * Every other host than the tab's that the action involves, within the same site too: the
	 * link's, the form's, and a frame's own. Only the deny list reads these.
	 */
	reaches?: string[];
}

/** The words of a control that spends money: never allowed again for a task (`siteScope.ts`). */
const SPENDING_WORDS: ReadonlySet<string> = new Set([
	"pay",
	"buy",
	"purchase",
	"order",
	"checkout",
	"donate",
	"transfer",
	"book",
	"reserve",
	"subscribe",
	"paga",
	"pagare",
	"paghi",
	"acquista",
	"acquistare",
	"compra",
	"comprare",
	"ordina",
	"ordinare",
	"prenota",
	"prenotare",
	"iscriviti",
	"dona",
	"trasferisci",
	"bonifico",
	"pagar",
	"comprar",
	"reservar",
	"pedir",
	"payer",
	"acheter",
	"commander",
	"reserver",
	"bezahlen",
	"kaufen",
	"bestellen",
	"buchen",
]);

/**
 * The names of controls that mean pay, buy, order, send, delete, remove, confirm, publish, post,
 * share, reply, accept or sign.
 * The words of `SUBMIT_ONLY_WORDS` are not here: they ask when they submit a form, and "Cancel"
 * also when it ends something the user has (below).
 */
const COMMIT_WORDS: ReadonlySet<string> = new Set([
	...SPENDING_WORDS,
	"send",
	"submit",
	"delete",
	"remove",
	"confirm",
	"publish",
	"sign",
	"post",
	"save",
	"accept",
	"approve",
	"share",
	"reply",
	"upload",
	"unsubscribe",
	"deactivate",
	"invia",
	"inviare",
	"elimina",
	"eliminare",
	"cancella",
	"cancellare",
	"rimuovi",
	"rimuovere",
	"conferma",
	"confermare",
	"pubblica",
	"pubblicare",
	"firma",
	"firmare",
	"salva",
	"salvare",
	"accetta",
	"accettare",
	"approva",
	"approvare",
	"condividi",
	"condividere",
	"rispondi",
	"rispondere",
	"carica",
	"caricare",
	"disiscriviti",
	"disattiva",
	"disattivare",
	"enviar",
	"eliminar",
	"borrar",
	"confirmar",
	"publicar",
	"firmar",
	"envoyer",
	"supprimer",
	"confirmer",
	"publier",
	"signer",
	"senden",
	"absenden",
	"loschen",
	"entfernen",
	"bestatigen",
	"veroffentlichen",
	"unterschreiben",
]);

/**
 * "Cancel" and "Apply", with their Italian forms: a commit only
 * when they submit a form, whatever its method (a GET form can act: WordPress's bulk "Apply").
 */
export const SUBMIT_ONLY_WORDS: ReadonlySet<string> = new Set([
	"cancel",
	"apply",
	"annulla",
	"annullare",
	"applica",
	"applicare",
]);

/** "Cancel subscription" ends something the user has, like "Unsubscribe"; a bare "Cancel" does not. */
const CANCEL_WORDS: ReadonlySet<string> = new Set(["cancel", "annulla", "annullare"]);
const HELD_THINGS: ReadonlySet<string> = new Set([
	"subscription",
	"subscriptions",
	"membership",
	"memberships",
	"account",
	"accounts",
	"plan",
	"plans",
	"order",
	"orders",
	"booking",
	"bookings",
	"reservation",
	"reservations",
	"appointment",
	"appointments",
	"abbonamento",
	"abbonamenti",
	"iscrizione",
	"iscrizioni",
	"piano",
	"piani",
	"ordine",
	"ordini",
	"prenotazione",
	"prenotazioni",
	"appuntamento",
	"appuntamenti",
	"contract",
	"contracts",
	"policy",
	"policies",
	"service",
	"services",
	"flight",
	"flights",
	"trip",
	"trips",
	"ticket",
	"tickets",
	"meeting",
	"meetings",
	"event",
	"events",
	"contratto",
	"contratti",
	"polizza",
	"polizze",
	"servizio",
	"servizi",
	"volo",
	"voli",
	"viaggio",
	"viaggi",
	"biglietto",
	"biglietti",
	"riunione",
	"riunioni",
	"evento",
	"eventi",
	"payment",
	"payments",
	"delivery",
	"deliveries",
	"shipment",
	"shipments",
	"return",
	"returns",
	"trial",
	"trials",
	"registration",
	"registrations",
	"rental",
	"rentals",
	"insurance",
	"request",
	"requests",
	"invitation",
	"invitations",
	"visit",
	"visits",
	"class",
	"classes",
	"lesson",
	"lessons",
	"pagamento",
	"pagamenti",
	"spedizione",
	"spedizioni",
	"consegna",
	"consegne",
	"reso",
	"resi",
	"prova",
	"prove",
	"registrazione",
	"registrazioni",
	"noleggio",
	"noleggi",
	"assicurazione",
	"assicurazioni",
	"richiesta",
	"richieste",
	"invito",
	"inviti",
	"visita",
	"visite",
	"lezione",
	"lezioni",
]);

/**
 * Italian phrases built on a commit word that means something else in them: "Carica altri" loads
 * more, "Attiva/disattiva la sottosezione" folds, "Ordina per prezzo" sorts. Only with these nouns:
 * "Carica altri 50 €" tops up, "Attiva/disattiva carta" blocks a card, "Ordina per domani" orders.
 */
const HARMLESS_PHRASES = [
	/\bcarica\s+(?:altr[oiae]|(?:di\s+)?piu|ancora)(?:\s+(?:risultati|commenti|recensioni|articoli|notizie|prodotti|offerte|voli|elementi|contenuti))?(?=\s*(?:$|\/))/g,
	/\battiva\s*\/\s*disattiva\s+(?:(?:il|la|l'|lo)\s*)?(?:sottosezione|sezione|menu|sommario|indice|barra laterale)\b/g,
	/\bordina\s+per\s*:?\s*(?:prezzo|rilevanza|data|nome|popolarita|valutazion[ei]|recensioni|novita|distanza|durata|consigliati)(?:\s+(?:de)?crescente)?(?=\s*(?:$|\/))/g,
];

/** The name without the phrases above: any other commit word in it still counts. */
const withoutHarmlessPhrases = (name: string): string =>
	HARMLESS_PHRASES.reduce((text, phrase) => text.replace(phrase, " "), normalizeName(name));

/** "Sign in", "sign up" and "sign out" are not signing a document. */
const NOT_A_SIGNATURE = /\b(sign|log)\s*(in|up|out|on|off)\b/;

/** Lower-case, accents folded, so "Bestätigen" and "Réserver" match their plain spellings. */
export function normalizeName(name: string): string {
	return name.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

const wordsOf = (text: string) =>
	normalizeName(text)
		.split(/[^a-z]+/)
		.filter(Boolean);

/** Whether a control's name (or a page's question) speaks of spending money. */
export function nameMeansSpending(name: string): boolean {
	return wordsOf(name).some((word) => SPENDING_WORDS.has(word));
}

/** Whether a control's name means a commit. */
export function nameMeansCommit(name: string): boolean {
	const text = withoutHarmlessPhrases(name);
	const words = wordsOf(text);
	if (words.some((w) => CANCEL_WORDS.has(w)) && words.some((w) => HELD_THINGS.has(w))) return true;
	return words.some((word) => {
		if (!COMMIT_WORDS.has(word)) return false;
		return !(word === "sign" && NOT_A_SIGNATURE.test(text));
	});
}

const REMOVE_WORDS: ReadonlySet<string> = new Set(["remove", "rimuovi", "rimuovere"]);
const ADD_WORDS: ReadonlySet<string> = new Set(["add", "aggiungi", "aggiungere"]);

/** What a counter on a booking form counts. Not "user" or "card": removing one of those is real. */
const COUNTED: ReadonlySet<string> = new Set(
	(
		"adult adults child children kid kids infant infants baby babies teen teens youth senior " +
		"seniors student students passenger passengers traveller travellers traveler travelers guest " +
		"guests room rooms night nights bag bags pet pets animal animals " +
		"adulto adulti bambino bambini neonato neonati ragazzo ragazzi studente studenti passeggero " +
		"passeggeri viaggiatore viaggiatori ospite ospiti camera camere notte notti bagaglio bagagli " +
		"animale animali"
	).split(" ")
);

/** What may follow it: an age or a seat. "Remove student account" is not a counter. */
const COUNTED_HOW: ReadonlySet<string> = new Set(
	(
		"aged age ages year years yr yrs month months old to on in lap seat under over and up " +
		"dai ai agli di da a anno anni mese mesi in seggiolino grembo"
	).split(" ")
);

/**
 * Whether two buttons with a number between them are the two halves of one counter: "Remove adult"
 * and "Add adult". The rest of the two names must be the same, start with something a booking counts, and hold no
 * commit word of its own.
 */
export function isCounterPair(minus: string, plus: string): boolean {
	const [first, ...rest] = wordsOf(minus);
	const [other, ...same] = wordsOf(plus);
	if (!REMOVE_WORDS.has(first ?? "") || !ADD_WORDS.has(other ?? "")) return false;
	return (
		COUNTED.has(rest[0] ?? "") &&
		rest.slice(1).every((word) => COUNTED_HOW.has(word)) &&
		rest.join(" ") === same.join(" ") &&
		!nameMeansCommit(rest.join(" "))
	);
}

export { sameSite, siteOf };

const MODIFIER = /^(control|ctrl|shift|alt|meta|cmd|command|option|mod|controlormeta)$/i;
/** The modifiers of the editing shortcuts (Ctrl on most systems, Meta on a Mac). */
const EDIT_MODIFIER = /^(control|ctrl|meta|cmd|command|mod|controlormeta)$/i;
/** A modifier that turns a key into a shortcut (Shift alone only changes the character). */
const SHORTCUT_MODIFIER = /^(control|ctrl|alt|meta|cmd|command|option|mod|controlormeta)$/i;
/** Navigation and editing keys that do nothing but move or edit in the field. */
const SAFE_NAMED = new Set([
	"tab",
	"escape",
	"esc",
	"backspace",
	"delete",
	"arrowup",
	"arrowdown",
	"arrowleft",
	"arrowright",
	"home",
	"end",
	"pageup",
	"pagedown",
]);

export type KeyKind = "enter" | "space" | "safe" | "clipboard" | "unknown";

/**
 * A key press as Cerea reads it, failing closed. Aliases fold (`\n`, `\r`, `Return`,
 * `NumpadEnter` are Enter; a lone space and `Spacebar` are Space). Only a printable character or
 * a known navigation or editing key is `safe`; anything else (a function key, a control or
 * whitespace character, a key with a shortcut modifier, an unknown name) is `unknown`, which the
 * classifier treats as a commit.
 */
export function normalizeKey(raw: string): {
	key: string;
	modified: boolean;
	kind: KeyKind;
	/** Cut, undo or redo: changes the field's text, so it needs a text field to act on. */
	mutates?: true;
} {
	let modifiers: string[];
	let last: string;
	if (raw.endsWith("++") || raw === "+") {
		modifiers = raw === "+" ? [] : raw.slice(0, -2).split("+");
		last = "+";
	} else {
		const parts = raw.split("+");
		last = parts.at(-1) ?? "";
		modifiers = parts.slice(0, -1);
	}
	const modified = modifiers.length > 0;
	const unknown = (): { key: string; modified: boolean; kind: KeyKind; mutates?: true } => ({
		key: last.toLowerCase(),
		modified,
		kind: "unknown",
	});
	if (!modifiers.every((mod) => MODIFIER.test(mod.trim()))) return unknown();
	const lower = last.toLowerCase();
	if (
		last === "\n" ||
		last === "\r" ||
		last === "\r\n" ||
		["enter", "return", "numpadenter"].includes(lower)
	) {
		return { key: "enter", modified, kind: "enter" };
	}
	const shortcut = modifiers.some((mod) => SHORTCUT_MODIFIER.test(mod.trim()));
	// Copy, cut and paste use the user's own clipboard, which every app on the machine shares:
	// not available (the policy refuses them with a reason, the runtime again).
	if (isClipboardShortcut(modifiers, lower)) return { key: lower, modified, kind: "clipboard" };
	if (shortcut && isEditShortcut(modifiers, lower)) {
		const mutates = ["z", "y"].includes(lower);
		return { key: lower, modified, kind: "safe", ...(mutates ? { mutates: true as const } : {}) };
	}
	if (last === " " || lower === "space" || lower === "spacebar") {
		return shortcut ? unknown() : { key: "space", modified, kind: "space" };
	}
	// Any other whitespace or control character.
	// eslint-disable-next-line no-control-regex
	if (/[\s\u0000-\u001f\u007f]/.test(last)) return unknown();
	if (shortcut) return unknown();
	if (SAFE_NAMED.has(lower)) return { key: lower, modified, kind: "safe" };
	if ([...last].length === 1) return { key: last, modified, kind: "safe" };
	return unknown();
}

/**
 * Copy, cut and paste, in every spelling a keyboard has: Ctrl or Meta + C, X, V, Ctrl+Insert,
 * Shift+Insert, Shift+Delete. They go through the user's own clipboard (the app's panel shares
 * the computer's), so a paste would put whatever the user copied last into the page and a copy
 * would replace it. A page's text is read with `extract` and written with `fill` instead.
 */
export function isClipboardShortcut(modifiers: string[], key: string): boolean {
	const names = modifiers.map((mod) => mod.trim().toLowerCase());
	if (names.length === 0) return false;
	if (key === "insert") return names.every((m) => m === "shift" || EDIT_MODIFIER.test(m));
	if (key === "delete") return names.length === 1 && names[0] === "shift";
	if (!names.every((m) => m === "shift" || EDIT_MODIFIER.test(m))) return false;
	if (!names.some((m) => EDIT_MODIFIER.test(m))) return false;
	return ["c", "x", "v"].includes(key);
}

/** What the model is told when it asks for a clipboard shortcut. */
export const CLIPBOARD_REFUSAL =
	"Copy, cut and paste are not available in this browser: the clipboard is the user's own and is shared with their other apps. Read a field's whole text with extract (its ref) or query, and write it with fill; read the field again afterwards to check it.";

/**
 * Select all, undo and redo (Ctrl or Meta + A, Z, Y, and + Shift with Z): they select or edit in
 * the field and send nothing. Copy, cut and paste are `isClipboardShortcut`.
 */
function isEditShortcut(modifiers: string[], key: string): boolean {
	const names = modifiers.map((mod) => mod.trim().toLowerCase());
	const shift = names.includes("shift");
	if (!names.every((m) => m === "shift" || EDIT_MODIFIER.test(m))) return false;
	if (!names.some((m) => EDIT_MODIFIER.test(m))) return false;
	if (shift) return key === "z";
	return ["a", "z", "y"].includes(key);
}

function resolveUrl(url: string, base?: string): URL | undefined {
	try {
		return new URL(url, base);
	} catch {
		return undefined;
	}
}

/**
 * The address the browser opens for what `browser_navigate` or a new tab was given: with no
 * scheme, `https://` is put in front (`http://` for this computer). The same rule as
 * `checkUrlAndNavigate` in the pinned @playwright/mcp; nothing is resolved against the page.
 */
export function navigationAddress(given: string): string {
	if (
		/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(given) ||
		/^(about|data|blob|javascript):/i.test(given)
	) {
		return given;
	}
	const local = ["localhost", "127.0.0.1", "0.0.0.0", "[::1]"].some((h) => given.startsWith(h));
	return `${local ? "http" : "https"}://${given}`;
}

export interface ClassifyContext {
	/** The element the action names, from the latest snapshot, when it is there. */
	element?: SnapshotElement;
	/** The page the action runs on. */
	currentUrl: string;
	/**
	 * The host of the last real site the task was on. A link on a page with no host
	 * (`about:blank`) is compared with it, to tell whether it leads to another site.
	 */
	lastSite?: string;
	/** For `use_tab`: the tab as `tabs()` listed it (id, address, title). */
	tab?: { id: string; url: string; title: string };
}

/** Whether submitting a form under this name commits, whatever the form's method. */
function asksOnSubmit(el: SnapshotElement): boolean {
	if (!el.form) return false;
	return hasSubmitOnlyWord(el.name.trim() ? el.name : (el.hint ?? ""));
}

function hasSubmitOnlyWord(label: string): boolean {
	return wordsOf(label).some((word) => SUBMIT_ONLY_WORDS.has(word));
}

/**
 * Enter in a field presses the form's default button: what that button says counts too. Not in a
 * real search box or a form that states a GET: what the field and the form say decides there.
 */
function orDefaultButton(c: Classification, el: SnapshotElement | undefined): Classification {
	const name = el?.formDefaultName ?? "";
	if (c.class !== "read" || !el || !name || el.searchBox || el.formExplicitGet) return c;
	const asks = nameMeansCommit(name) || hasSubmitOnlyWord(name);
	return asks ? { class: "commit", reason: "submit" } : c;
}

/** The host of the element's own document (a frame has its own), when it can be told. */
function documentHostOf(el: SnapshotElement | undefined): string | undefined {
	return hostOf(el?.documentUrl ?? "") ?? el?.documentHost;
}

/** The host an element's link leads to: the page's own reading of it first. */
function linkHostOf(el: SnapshotElement, currentUrl: string): string | undefined {
	if (el.linkDomain) return hostOf(el.linkDomain);
	const link = el.hrefUrl || el.href;
	const host = link ? resolveUrl(link, currentUrl)?.hostname.toLowerCase() : undefined;
	return host ? hostOf(host) : undefined;
}

/**
 * The host of a form's target, when it is another site than the page's. A page with no host is
 * compared with the task's last real site, else the element's own document; with none of them
 * known the form is taken to go elsewhere.
 */
function formAway(el: SnapshotElement, ctx: ClassifyContext): string | undefined {
	const target = el.formActionHost ? hostOf(el.formActionHost) : undefined;
	const from = hostOf(ctx.currentUrl) ?? ctx.lastSite ?? documentHostOf(el);
	return target && (!from || !sameSite(target, from)) ? target : undefined;
}

/** Submitting a form: a read when it is a GET form (a search), else a commit. */
function submitClass(el: SnapshotElement | undefined, ctx: ClassifyContext): Classification {
	// A form sent to another site asks, whatever its method.
	const target = el ? formAway(el, ctx) : undefined;
	if (target) return { class: "commit", reason: "new-domain", targetHost: target };
	if (el?.formMethod === "get" && !nameMeansCommit(el.name) && !asksOnSubmit(el)) {
		return { class: "read" };
	}
	return { class: "commit", reason: "submit" };
}

/** Submitting a search: a read, unless the form sends it to another site. */
function searchClass(el: SnapshotElement, ctx: ClassifyContext): Classification {
	if (nameMeansCommit(el.name)) return { class: "commit", reason: "verb" };
	const target = formAway(el, ctx);
	if (target) return { class: "commit", reason: "new-domain", targetHost: target };
	if (asksOnSubmit(el)) return { class: "commit", reason: "submit" };
	return { class: "read" };
}

const isTypingRole = (role: string) =>
	role === "textbox" || role === "searchbox" || role === "combobox";

/** A place to type, where Enter and Space are keys rather than a click. */
const isTextField = (el: SnapshotElement) =>
	el.clickOnly === "field" || el.inputType === "number" || isTypingRole(el.role);

/** What `Classification.reaches` holds for this action. */
function reachedHosts(action: BrowserAction, ctx: ClassifyContext): string[] {
	const el = ctx.element;
	if (!el) return [];
	// Whether the action may send the element's form.
	const clicked = !!(el.submits || el.mayFormSubmit);
	let sends: boolean;
	if (action.type === "click") sends = clicked;
	else if (action.type === "fill" && action.submit) sends = true;
	else if (action.type === "press") {
		const { kind } = normalizeKey(action.key);
		// A space typed into a field sends nothing; Enter on a link follows it, as a click does.
		if (kind === "space") sends = !isTextField(el) && clicked;
		else if (kind === "enter") sends = el.role === "link" ? clicked : true;
		else return [];
	} else return [];
	const current = hostOf(ctx.currentUrl);
	const hosts = [
		linkHostOf(el, ctx.currentUrl),
		sends && el.formActionHost ? hostOf(el.formActionHost) : undefined,
		documentHostOf(el),
	].filter((host): host is string => !!host && host !== current);
	return [...new Set(hosts)];
}

export function classifyAction(action: BrowserAction, ctx: ClassifyContext): Classification {
	const classification = actionClass(action, ctx);
	const reaches = reachedHosts(action, ctx);
	return reaches.length ? { ...classification, reaches } : classification;
}

function actionClass(action: BrowserAction, ctx: ClassifyContext): Classification {
	const current = hostOf(ctx.currentUrl);
	// A file leaving the conversation for a website: always asks, whatever the element's facts say
	// (so an element the runtime could not read cannot turn it into another reason a list covers).
	if (action.type === "upload") return { class: "commit", reason: "upload" };
	// The runtime could not read this element's metadata: nothing about it can be trusted.
	if ("ref" in action && action.ref && ctx.element?.metaUnknown) {
		return { class: "commit", reason: "unknown-element" };
	}
	switch (action.type) {
		case "use_tab":
			// Always asks: the page is the user's own, with its logins. The tab's host is what the
			// deny list is checked against; no allow list ever covers it.
			return {
				class: "commit",
				reason: "user-tab",
				...(ctx.tab ? { targetHost: hostOf(ctx.tab.url) } : {}),
			};
		case "scroll":
		case "wait_for":
			return { class: "read" };
		case "select":
			return { class: "input" };
		case "fill":
			return action.submit
				? orDefaultButton(submitClass(ctx.element, ctx), ctx.element)
				: { class: "input" };
		case "press": {
			const { kind, modified, mutates } = normalizeKey(action.key);
			if (kind === "clipboard") return { class: "commit", reason: "clipboard" };
			if (kind === "unknown") return { class: "commit", reason: "unknown-element" };
			if (kind === "safe") {
				// Cut, undo and redo change a field's text: they need a text field named, or fail closed.
				if (mutates && !(action.ref && ctx.element && isTypingRole(ctx.element.role))) {
					return { class: "commit", reason: "unknown-element" };
				}
				return { class: "input" };
			}
			// Enter or Space with no target element acts on whatever has focus: unknown.
			if (!action.ref) return { class: "commit", reason: "unknown-element" };
			const el = ctx.element;
			if (!el) return { class: "commit", reason: "unknown-element" };
			// A modified Enter (Control+Enter, Meta+Enter, Shift+Enter) sends or submits in most apps.
			if (kind === "enter" && modified) return { class: "commit", reason: "submit" };
			// Enter or Space on anything that is not a place to type is a click on it: the verb,
			// href, download and cross-site rules apply whatever its role.
			const field = isTextField(el);
			if (!field) return classifyAction({ type: "click", ref: el.ref }, ctx);
			// The page says a suggestion is highlighted: Enter takes it, like a click on it, and what
			// it is called counts the same (a command palette's "Delete project").
			if (kind === "enter" && el.picksOption && !el.form && !el.editable) {
				return nameMeansCommit(el.picksOption)
					? { class: "commit", reason: "verb" }
					: { class: "input" };
			}
			if (kind === "enter") {
				// A rich-text editor sends on Enter (Slack, WhatsApp Web, Discord), form or not.
				if (el.editable) return { class: "commit", reason: "submit" };
				// A search box submitted by Enter reads, unless it leaves the site or the name is a verb.
				if (el.search) return orDefaultButton(searchClass(el, ctx), el);
				// Enter in a field of a form with no submit control only takes the key. Anything else
				// submits or sends (a form's submit control, or a page script that listens for Enter):
				// the same as typing with `submit`.
				if (el.form && el.formSubmit === false) return { class: "input" };
				if (el.form || el.submits) {
					return orDefaultButton(submitClass(el, ctx), el);
				}
				return { class: "commit", reason: "submit" };
			}
			return { class: "input" };
		}
		case "navigate": {
			const target = resolveUrl(navigationAddress(action.url));
			if (!target || !isWebUrl(target)) {
				// Not even about:blank: a blank page is never a destination.
				return { class: "commit", reason: "bad-url" };
			}
			// Any web address is a read; the deny list is checked against the host.
			return { class: "read", targetHost: target.hostname.toLowerCase() };
		}
		case "click": {
			const el = ctx.element;
			if (!el) return { class: "commit", reason: "unknown-element" };
			// Where the element's link leads, when that is another site: held against the site lists,
			// and named on the card when something else makes the click a commit.
			const linkHost = linkHostOf(el, ctx.currentUrl);
			const from = current ?? ctx.lastSite;
			const away =
				linkHost && (!from || !sameSite(linkHost, from)) ? { targetHost: linkHost } : undefined;
			if (el.download) return { class: "commit", reason: "download", ...away };
			if (el.href && !isInertScriptHref(el.href)) {
				const target = resolveUrl(el.href, ctx.currentUrl);
				if (
					target &&
					!isWebUrl(target) &&
					!(target.protocol === "about:" && target.pathname === "blank")
				) {
					return { class: "commit", reason: "bad-url" };
				}
			}
			if (el.submits) {
				// A search button (a GET form) is a read; any other submit commits.
				const submitted = submitClass(el, ctx);
				if (submitted.class === "commit") return submitted;
			}
			// A link the page's scripts send with another method than GET submits, as a form does.
			if (el.dataMethod) return { class: "commit", reason: "submit", ...away };
			// Placing the cursor in a field, opening a list, turning to a tab or counting down does
			// nothing by itself, whatever the name says ("Confirm password", "Post code").
			if (el.clickOnly) return { class: "read", ...away };
			// The name of every click target counts, whatever its role: a div with an onclick is
			// still "Delete".
			if (nameMeansCommit(el.name)) return { class: "commit", reason: "verb", ...away };
			// A control with no name is told apart by its hint (title, description, icon text).
			const hint = el.name.trim() ? "" : (el.hint ?? "");
			if (hint && nameMeansCommit(hint)) return { class: "commit", reason: "verb", ...away };
			// Inside a form, "Apply" or "Cancel" may submit it through a script, a label or a wrapper
			// the DOM does not call a submit button.
			if (el.mayFormSubmit && hasSubmitOnlyWord(el.name.trim() ? el.name : hint)) {
				return { class: "commit", reason: "submit", ...away };
			}
			// A symbol-only or unreadable name is not a reason to ask (owner decision, ADR 0131): a
			// button with no verb in its name or hint that submits nothing and downloads nothing
			// only changes what the page shows, or follows a link, another site's included.
			return { class: "read", ...away };
		}
	}
}

/**
 * The dead link of single-page apps: `href="javascript:void(0)"` (or `javascript:;`, `javascript:`,
 * `javascript:undefined`, `javascript:false`) on the toggle of an "Actions" menu or a tab. It holds
 * no code and opens no address: a click runs the page's own handler, like on any button, and the
 * name and form rules judge it. A `javascript:` address with code in it (`javascript:alert(1)`)
 * is still refused, and so is navigating to any `javascript:` address.
 */
export function isInertScriptHref(href: string): boolean {
	return /^\s*javascript:\s*(?:void\s*(?:\(\s*0?\s*\)|0)|undefined|false)?\s*;?\s*$/i.test(href);
}

function isWebUrl(url: URL): boolean {
	return url.protocol === "http:" || url.protocol === "https:";
}

// ----- the sentence and the digest --------------------------------------------------------

const clip = (text: string, max: number) =>
	text.length > max ? `${safeSlice(text, 0, max - 1)}…` : text;

/**
 * A string from the page, safe to put in a sentence: fence tags and control characters removed, one
 * line, quoted. A double quote inside becomes a single one, so the text cannot end its own quotes
 * and go on as if Cerea were speaking.
 */
export function quoted(text: string, max: number): string {
	return `"${unquoted(text, max).replace(/["\u02ba\u201c-\u201f\u2033\u2036\u301d-\u301f\uff02]|''/g, "'")}"`;
}

/** The same with its own quotes left as they are: only for text that ends the sentence (a script). */
export function unquoted(text: string, max: number): string {
	const plain = sanitizeText(text)
		// eslint-disable-next-line no-control-regex
		.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
		.trim();
	return clip(plain, max);
}

const ROLE_NOUN: Record<string, () => string> = {
	button: m["chat.approval.browse.noun.button"],
	link: m["chat.approval.browse.noun.link"],
	textbox: m["chat.approval.browse.noun.field"],
	searchbox: m["chat.approval.browse.noun.search"],
	combobox: m["chat.approval.browse.noun.list"],
	checkbox: m["chat.approval.browse.noun.checkbox"],
	radio: m["chat.approval.browse.noun.option"],
	switch: m["chat.approval.browse.noun.switch"],
	menuitem: m["chat.approval.browse.noun.menu_item"],
	clickable: m["chat.approval.browse.noun.clickable"],
	tab: m["chat.approval.browse.noun.tab"],
};

/**
 * How a sentence names the element: its quoted name, or, with none, its role and whatever the page
 * gives to tell it apart (`the "+" button (no label)`, `an unlabelled button in the "Attendances"
 * form`). Never empty quotes. Without an element at all, the generic noun.
 */
export function describeTarget(el: SnapshotElement | undefined, generic: string): string {
	if (!el) return generic;
	const name = sanitizeText(el.name).trim();
	if (name) return quoted(name, 80);
	const noun = (ROLE_NOUN[el.role] ?? m["chat.approval.browse.noun.element"])();
	const said = el.described ? sanitizeText(el.described).trim() : "";
	const hint = el.hint ? sanitizeText(el.hint).trim() : "";
	const form = el.formLabel ? sanitizeText(el.formLabel).trim() : "";
	const within = (target: string) =>
		form ? m["chat.approval.browse.target.in_form"]({ target, form: quoted(form, 60) }) : target;
	if (hint) {
		return within(m["chat.approval.browse.target.hint"]({ hint: quoted(hint, 60), noun }));
	}
	// The page gave nothing: the assistant's own description, said to be the assistant's.
	if (said) {
		return within(
			el.ref && !/^e\d+$/i.test(el.ref)
				? m["chat.approval.browse.target.said_at"]({
						said: quoted(said, 60),
						at: quoted(el.ref, 60),
					})
				: m["chat.approval.browse.target.said"]({ said: quoted(said, 60) })
		);
	}
	return within(m["chat.approval.browse.target.unlabelled"]({ noun }));
}

/**
 * The plain sentence an approval card shows: 'Click "Pay €120" on shop.example.com', in the
 * language of the request the turn runs for.
 */
export function describeAction(action: BrowserAction, ctx: ClassifyContext): string {
	const site = hostOf(ctx.currentUrl) ?? ctx.currentUrl;
	const el = ctx.element;
	switch (action.type) {
		case "use_tab": {
			const host = ctx.tab ? (hostOf(ctx.tab.url) ?? "") : "";
			return `Let Cerea use your tab ${quoted(ctx.tab?.title || host || "a tab", 80)}${host ? ` (${host})` : ""}?`;
		}
		case "upload": {
			const field = describeTarget(el, "a file field");
			const what = action.attach ? quoted(action.attach.name, 60) : quoted(action.file, 60);
			return `Upload ${what} to ${site}, in ${field}`;
		}
		case "click":
			if (el?.download) {
				return sanitizeText(el.name).trim()
					? m["chat.approval.browse.title.download"]({ name: quoted(el.name, 80), site })
					: m["chat.approval.browse.title.download_file"]({ site });
			}
			return m["chat.approval.browse.title.click"]({
				target: describeTarget(el, m["chat.approval.browse.target.element"]()),
				site,
			});
		case "fill": {
			const target = describeTarget(el, m["chat.approval.browse.target.field"]());
			return action.submit
				? m["chat.approval.browse.title.type_enter"]({ target, site })
				: m["chat.approval.browse.title.type"]({ target, site });
		}
		case "select":
			return `Choose ${quoted(action.value, 60)} in ${describeTarget(el, "a list")} on ${site}`;
		case "press":
			return el
				? m["chat.approval.browse.title.press_in"]({
						key: action.key,
						target: describeTarget(el, m["chat.approval.browse.target.field"]()),
						site,
					})
				: m["chat.approval.browse.title.press"]({ key: action.key, site });
		case "scroll":
			return `Scroll ${action.direction} on ${site}`;
		case "wait_for":
			return `Wait on ${site}`;
		case "navigate": {
			const target = resolveUrl(navigationAddress(action.url));
			const to = target ? target.hostname : clip(action.url, 80);
			return m["chat.approval.browse.title.open"]({ to, site });
		}
	}
}

/**
 * Binds an approval to one exact action: the action, the element's name and the page's origin.
 * The runtime recomputes it from what it is about to do, so a grant for "Pay €120" does not
 * cover a different click, a changed button or another site.
 */
/** The action's value, as the digest defines it (see `approvalGrantSchema`). */
export function actionValue(action: BrowserAction): string {
	switch (action.type) {
		case "fill":
			return action.text + (action.submit ? "\n#submit" : "");
		case "select":
			return action.value;
		case "press": {
			const { key, modified } = normalizeKey(action.key);
			return key + (modified ? "+mod" : "");
		}
		case "navigate":
			return action.url;
		case "scroll":
			return `${action.direction}:${action.amount ?? ""}`;
		case "wait_for":
			return action.text ?? String(action.ms ?? "");
		case "click":
			return "";
		case "use_tab":
			return "";
		case "upload":
			return action.attach
				? `${action.attach.name}|${action.attach.size}|${action.attach.sha256}`
				: `file:${action.file}`;
	}
}

/** The page URL as the digest takes it: without its fragment. */
export function urlWithoutFragment(url: string): string {
	const hash = url.indexOf("#");
	return hash === -1 ? url : url.slice(0, hash);
}

export function actionDigest(action: BrowserAction, ctx: ClassifyContext): string {
	if (action.type === "use_tab") {
		// Binds the tab, its address and its title as `tabs()` showed them: a tab that navigated or
		// was retitled since the user approved no longer matches.
		const canonical = JSON.stringify([
			"use_tab",
			ctx.tab?.id ?? action.tab,
			"",
			urlWithoutFragment(ctx.tab?.url ?? ""),
			ctx.tab?.title ?? "",
			"user-tab",
			"",
			"0",
		]);
		return createHash("sha256").update(canonical).digest("hex").slice(0, 32);
	}
	const ref = "ref" in action && action.ref ? action.ref : "";
	// The facts that decided the class are bound too: a page that rewrites a link or a form
	// action after the approval no longer matches.
	const decided = classifyAction(action, ctx);
	const canonical = JSON.stringify([
		action.type,
		ref,
		actionValue(action),
		urlWithoutFragment(ctx.currentUrl),
		ctx.element?.name ?? "",
		decided.reason ?? "",
		decided.targetHost ?? "",
		ctx.element?.download ? "1" : "0",
	]);
	return createHash("sha256").update(canonical).digest("hex").slice(0, 32);
}
