/**
 * "Allow on this site for this chat" (ADR 0116 §4): which asks may be allowed for a whole site,
 * and the key one allowance is stored under.
 *
 * Only the asks that are about not knowing what a control does qualify: a button whose name the
 * browser cannot read, a key it does not know. A hard commit (submitting a form, a named pay, buy,
 * order, send, delete, remove, confirm, publish or sign control, a download, a new domain, a tab
 * of the user's, a page that is not a web page) is never allowed for a whole site. Pasting is left
 * out too, as it puts the user's clipboard into the page.
 *
 * Some of those can be allowed again until the task ends (`taskKey`, "Allow again in this task"):
 * the same control on the same kind of page, or the same site or question, never anything that
 * spends money, and nothing is stored.
 */

import type { BrowserAction, SnapshotElement } from "./contract";
import { nameMeansSpending, normalizeKey, normalizeName, type Classification } from "./classifier";
import { sanitizeText } from "./sanitize";

const MODIFIER_NAMES: Record<string, string> = {
	control: "control",
	ctrl: "control",
	alt: "alt",
	option: "alt",
	shift: "shift",
	meta: "meta",
	cmd: "meta",
	command: "meta",
	mod: "mod",
	controlormeta: "mod",
};

/** A key as one canonical chord (sorted, lower-case modifiers and the key), or undefined when it is not one. */
function chordOf(raw: string): string | undefined {
	const plus = raw.endsWith("++") || raw === "+";
	const parts = plus ? [...(raw === "+" ? [] : raw.slice(0, -2).split("+")), "+"] : raw.split("+");
	const last = parts.at(-1) ?? "";
	const names: string[] = [];
	for (const m of parts.slice(0, -1)) {
		const name = MODIFIER_NAMES[m.trim().toLowerCase()];
		if (!name) return undefined;
		names.push(name);
	}
	const key = last.toLowerCase();
	if (!key.trim() || ["enter", "return", "numpadenter", "space", "spacebar"].includes(key)) {
		return undefined;
	}
	return [...new Set(names)].sort().concat(key).join("+");
}

/**
 * The Playwright gate's one extra allowance (ADR 0144): the user may allow the model's own
 * scripts (`browser_evaluate`) for this chat, on any site (one card per chat at most). Stored
 * under `SCRIPT_CHAT_ALLOWANCE`, in the same per-conversation record as the site allowances. The
 * site deny list is checked first and still refuses.
 */
export const SCRIPT_SCOPE_KEY = "script";
export const SCRIPT_CHAT_ALLOWANCE = "*|script";

/** The allowance key for an ask, or undefined when only "Allow this action" is offered. */
export function scopeKey(
	action: BrowserAction,
	classification: Classification,
	_element?: SnapshotElement
): string | undefined {
	if (classification.class !== "commit") return undefined;
	if (action.type === "press" && classification.reason === "unknown-element") {
		const { kind } = normalizeKey(action.key);
		// Enter or Space with nothing named acts on whatever has focus: it may submit. Only a key
		// the browser does not know qualifies.
		if (kind !== "unknown") return undefined;
		const chord = chordOf(action.key);
		if (!chord) return undefined;
		// Paste would put the user's clipboard into the page.
		if (/(^|\+)(v|insert)$/.test(chord)) return undefined;
		return `press:${chord}`;
	}
	return undefined;
}

/** The origin an allowance is for; undefined for a page that is not on the web. */
export function scopeOrigin(url: string): string | undefined {
	try {
		const u = new URL(url);
		return u.protocol === "http:" || u.protocol === "https:" ? u.origin : undefined;
	} catch {
		return undefined;
	}
}

/** Words (path, hash, query or host) that mean a page where money is spent. */
const MONEY_PAGES: ReadonlySet<string> = new Set([
	"checkout",
	"pay",
	"payment",
	"payments",
	"cart",
	"basket",
	"carrello",
	"cassa",
	"pagamento",
	"pagamenti",
	"carrito",
	"pago",
	"panier",
	"paiement",
	"warenkorb",
	"kasse",
	"zahlung",
	...(
		"billing order orders donate donation donations booking bookings reservation reservations " +
		"reserve subscribe subscription subscriptions purchase purchases transfer transfers payout " +
		"payouts invoice invoices transaction transactions refund refunds topup recharge " +
		"ordine ordini acquisto acquisti fattura fatture fatturazione abbonamento abbonamenti " +
		"prenota prenotazione prenotazioni donazione donazioni bonifico ricarica pedido pedidos " +
		"reserva reservas facturacion suscripcion donar commande commandes facturation abonnement " +
		"abonnements virement bestellung bestellungen buchung buchungen rechnung rechnungen " +
		"spende spenden uberweisung"
	).split(" "),
]);

/** Payment services, as a label of a host name. */
const PAYMENT_PROVIDERS: ReadonlySet<string> = new Set([
	"paypal",
	"stripe",
	"klarna",
	"adyen",
	"braintreegateway",
	"braintreepayments",
	"satispay",
	"nexi",
	"mollie",
	"sumup",
	"squareup",
	"worldpay",
	"paddle",
	"gocardless",
	"revolut",
	"wise",
	"payoneer",
	"skrill",
	"venmo",
	"razorpay",
	"alipay",
	"twint",
	"mercadopago",
	"payu",
	"paytm",
	"2checkout",
]);

/**
 * Words beyond `nameMeansSpending` that speak of money, in en, it, es, fr and de, matched against
 * one whole word (lower case, accents folded), so "reorder", "border", "discharge" or "pagina" are
 * not "order", "charge" or "paga". They only withdraw "Allow again in this task": none of them
 * makes a control ask that would otherwise run. The list cannot be complete.
 */
const MONEY_WORD = new RegExp(
	`^(?:${[
		// English
		"book(?:s|ed|ing|ings)?",
		"reserv(?:e|es|ed|ing|ation|ations)",
		"order(?:s|ed|ing)?",
		"subscri(?:be|bes|bed|bing|ber|ption|ptions)",
		"charg(?:e|es|ed|ing)",
		"bill(?:s|ed|ing)?",
		"invoic(?:e|es|ed|ing)",
		"(?:pre|re)?pa(?:y|ys|id|ying|yment|yments|yer|yee|yable|yout|youts)",
		"transact(?:ion|ions)",
		"purchas(?:e|es|ed|ing)",
		"refund(?:s|ed|ing)?",
		"donat(?:e|es|ed|ing|ion|ions|or|ors)",
		"transfer(?:s|red|ring)?",
		"spen(?:d|ds|ding|t)",
		"(?:check|top)(?:out|up)s?",
		"money|bids?|upgrade|renew|renewal|tips?|deposits?|withdraw|withdrawal|invest|investment|wire",
		// Currencies, spelled out
		"euros?|dollars?|pounds?|francs?|sterling|sterlin[ae]|dollar[oi]|franch[io]|dolar(?:es)?|libras?",
		// Italian
		"pag(?:a|o|hi|hiamo|are|ato|ata|amento|amenti)",
		"acquist(?:a|o|i|are|ato|iamo)",
		"compr(?:a|o|are|ato|ar|as)",
		"ordin(?:a|o|e|i|are|ato|azione|azioni)",
		"prenot(?:a|o|i|are|ato|azione|azioni)",
		"abbon(?:a|o|ati|are|arsi|arti|armi|amento|amenti|ato)",
		"rinnov(?:a|o|i|are|ato|amento|amenti)",
		"ricaric(?:a|o|are|ato|he)",
		"addebit(?:a|o|i|are|ato)",
		"fattur(?:a|e|are|ato|azione)",
		"transazion[ei]",
		"bonific[oi]",
		"rimbors(?:a|o|i|are|ato)",
		"don(?:a|o|i|are|ato|azione|azioni)",
		"trasfer(?:isci|ire|ito|imento|imenti)",
		"spend(?:i|o|ere)|spes[ae]|versa(?:re|mento|menti)?|import[oi]|denaro|soldi",
		// Spanish
		"pag(?:ar|ue|os)",
		"pedir|pedidos?",
		"reserv(?:a|as|ar|acion|aciones)",
		"suscri(?:b|p)[a-z]*",
		"cargos?|cobr(?:a|o|os|ar)",
		"factur(?:a|as|ar|acion)",
		"transferir|transferencias?",
		"reembols(?:o|os|ar)",
		"don(?:ar|acion|aciones|ativo)",
		"recarg(?:a|as|ar)|abonar|abono|gast(?:ar|o|os)|renovar|renovacion|dinero",
		// French
		"pay(?:er|ez|e|es)|paie|paiements?",
		"achet(?:er|ez|e|es)|achats?",
		"command(?:e|es|er|ez)",
		"reserv(?:er|ez)",
		"abonn[a-z]*",
		"renouvel(?:er|ez|le|lement)",
		"recharg(?:er|ez|e)",
		"regl(?:er|ez|ement|ements)",
		"virer|virements?",
		"factur(?:e|es|er|ation)",
		"rembours(?:er|ez|ement|ements)",
		"dons|argent|depens(?:er|e|es)",
		// German (compounds start with these)
		"(?:ein|aus|an)?zahl(?:en|e|t|ung|ungen)[a-z]*",
		"bezahl[a-z]*",
		"(?:ein|ver)?kauf(?:en|e|t|preis|betrag|abschluss)?",
		"(?:ab)?bestell[a-z]*",
		"buch(?:en|e|t|ung|ungen)[a-z]*",
		"(?:u|ue)berweis[a-z]*",
		"spende[a-z]*",
		"(?:ab)?rechnung[a-z]*",
		"(?:ruck)?erstatt[a-z]*",
		"auflad[a-z]*|gebuhr[a-z]*|lastschrift[a-z]*|kostenpflichtig[a-z]*|erneuer[a-z]*|verlanger(?:n|ung)|betrag|geld",
	].join("|")})$`
);

/** Money said in more than one word. */
const MONEY_PHRASE =
	/\b(?:(?:check(?:ing|ed|s)?|top(?:ping|ped|s)?)[\s-]+(?:out|up)|faire un don)\b/;

const CURRENCY_CODES =
	"EUR|USD|GBP|CHF|JPY|CNY|CAD|AUD|NZD|SEK|NOK|DKK|PLN|CZK|HUF|RON|BGN|TRY|INR|BRL|MXN|ZAR|HKD|SGD|KRW|AED|SAR|ILS|RUB|BTC|ETH";

/** An amount with a currency code, on either side. */
const AMOUNT = new RegExp(
	`(?<![a-z])(?:${CURRENCY_CODES})\\s?\\d|\\d\\s?(?:${CURRENCY_CODES})(?![a-z])`,
	"i"
);

/** `newPayment` reads as two words. */
const splitCamel = (text: string) => text.replace(/([a-z])([A-Z])/g, "$1 $2");

const lettersOf = (text: string) =>
	normalizeName(splitCamel(text))
		.split(/[^a-z]+/)
		.filter(Boolean);

/** Whether a name, hint, form label or question speaks of money. */
export function mentionsMoney(text: string): boolean {
	if (/\p{Sc}/u.test(text) || AMOUNT.test(text)) return true;
	return (
		nameMeansSpending(splitCamel(text)) ||
		MONEY_PHRASE.test(normalizeName(splitCamel(text))) ||
		lettersOf(text).some((w) => MONEY_WORD.test(w))
	);
}

/** Whether the address is a checkout, payment or cart page, or a payment service. */
function isMoneyPage(address: string, base?: string): boolean {
	let url: URL;
	try {
		url = new URL(address, base);
	} catch {
		return false;
	}
	const labels = url.hostname.split(".");
	if (labels.some((label) => PAYMENT_PROVIDERS.has(label))) return true;
	const parts = [
		...labels,
		...url.pathname.split("/"),
		...url.hash.slice(1).split("/"),
		...url.searchParams.values(),
	];
	return parts.some((part) => {
		const words = lettersOf(part);
		const joined = words.join("");
		return joined === "checkout" || joined === "topup" || words.some((w) => MONEY_PAGES.has(w));
	});
}

/** A path segment that names one item rather than a kind of page: a number, an id or a date. */
const ITEM_SEGMENT = [
	/^\d+$/,
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
	/^(?=[a-f]*\d)[0-9a-f]{8,}$/i,
	/^\d{4}-\d{1,2}(-\d{1,2})?(T[\d:.+-]*Z?)?$/,
	/^\d{1,2}[-.]\d{1,2}[-.]\d{4}$/,
];

const isItem = (value: string) => ITEM_SEGMENT.some((re) => re.test(value));

const normalPath = (path: string) =>
	"/" +
	path
		.split("/")
		.filter(Boolean)
		.map((segment) => (isItem(segment) ? ":id" : segment))
		.join("/");

/** A parameter that only pages, sorts or tracks: it does not make another kind of page. */
function isViewParameter(name: string, value: string): boolean {
	const key = name.toLowerCase();
	if (key.startsWith("utm_") || key === "sort") return true;
	// `page=users` is a route and `order=1042` an order: only their view values are dropped.
	if (key === "page" || key === "offset" || key === "limit") return /^\d*$/.test(value);
	return key === "order" && /^(asc|desc)$/i.test(value);
}

/** A query as part of a kind of page: sorted, item values replaced, view parameters dropped. */
function normalQuery(params: URLSearchParams): string {
	const kept = [...params]
		.filter(([name, value]) => !isViewParameter(name, value))
		.map(
			([name, value]) =>
				`${encodeURIComponent(name)}=${isItem(value) ? ":id" : encodeURIComponent(value)}`
		)
		.sort();
	return kept.length ? `?${kept.join("&")}` : "";
}

/**
 * An address as a kind of page: the path and query (and a hash route's) with item segments and
 * values replaced, without paging, sorting or tracking parameters and without a plain anchor.
 * `/entries/12/edit` and `/entries/13/edit` are one kind; `?action=edit` and `?action=delete` two.
 */
export function pageKind(address: string, base?: string): string {
	let url: URL;
	try {
		url = new URL(address, base);
	} catch {
		return "";
	}
	const hash = url.hash.slice(1);
	const route = hash.startsWith("!") || hash.includes("/") ? hash.replace(/^!/, "") : "";
	const [routePath, ...routeQuery] = route.split("?");
	return (
		normalPath(url.pathname) +
		normalQuery(url.searchParams) +
		(route
			? `#${normalPath(routePath)}${normalQuery(new URLSearchParams(routeQuery.join("?")))}`
			: "")
	);
}

const plainName = (text: string | undefined) =>
	sanitizeText(text ?? "")
		.trim()
		.toLowerCase();

const TASK_CLICK_REASONS: ReadonlySet<string> = new Set([
	"submit",
	"verb",
	"download",
	"new-domain",
]);

/** An ask as `taskKey` reads it. */
export interface TaskAsk {
	/** The page it is asked on. */
	pageUrl: string;
	action?: BrowserAction;
	classification: { class: Classification["class"]; reason?: string; targetHost?: string };
	element?: SnapshotElement;
	/** The page's open dialog, when the ask is to accept it with nothing typed into it. */
	dialog?: { kind: string; message: string };
}

/**
 * The key "Allow again in this task" is held under, or undefined when it is not offered. A click:
 * the same control (role, name, form) on the same kind of page (`pageKind`) of the same site,
 * going to the same kind of place; it holds no ref and no item id, so the same button for another
 * item matches. It is judged from the element's own document, and only in the tab's top frame. A
 * navigation: the same origin, from the same origin. A dialog: the same question on the same
 * origin. Uploads, drags, scripts, key presses, typing with Enter, the user's tabs, elements that
 * could not be read and anything about money always ask again.
 */
export function taskKey(ask: TaskAsk): string | undefined {
	const { action, classification, element, dialog, pageUrl } = ask;
	const { reason, targetHost } = classification;
	if (classification.class !== "commit" || isMoneyPage(pageUrl)) return undefined;
	const origin = scopeOrigin(pageUrl);
	if (dialog) {
		if (reason !== "dialog" || !origin || !dialog.message.trim()) return undefined;
		if (mentionsMoney(dialog.message)) return undefined;
		return JSON.stringify([origin, "dialog", dialog.kind, dialog.message]);
	}
	if (action?.type === "navigate") {
		if (reason !== "new-domain" || !targetHost || isMoneyPage(action.url, pageUrl))
			return undefined;
		let target: string;
		try {
			target = new URL(action.url, pageUrl).origin;
		} catch {
			return undefined;
		}
		return JSON.stringify([origin ?? "blank", action.type, reason, target]);
	}
	if (action?.type !== "click" || !reason || !TASK_CLICK_REASONS.has(reason)) return undefined;
	if (!element || element.metaUnknown) return undefined;
	// The element's own document: unknown, a frame's, or another origin's asks every time.
	const { documentUrl, topFrame } = element;
	if (!documentUrl || topFrame !== true || !origin || scopeOrigin(documentUrl) !== origin) {
		return undefined;
	}
	if (isMoneyPage(documentUrl)) return undefined;
	const name = plainName(element.name) || plainName(element.hint);
	if (!name) return undefined;
	if ([element.name, element.hint, element.formLabel].some((t) => mentionsMoney(t ?? ""))) {
		return undefined;
	}
	const link = element.hrefUrl || element.href;
	if (link && isMoneyPage(link, documentUrl)) return undefined;
	if (element.form && !element.formActionUrl) return undefined;
	// It may submit a form the facts cannot say where to (from a shadow root): no key for that.
	if (element.mayFormSubmit && !element.form) return undefined;
	if (element.formActionUrl && isMoneyPage(element.formActionUrl)) return undefined;
	let linkHost = "";
	if (link) {
		try {
			linkHost = new URL(link, documentUrl).host;
		} catch {
			return undefined;
		}
	}
	return JSON.stringify([
		origin,
		action.type,
		reason,
		targetHost ?? "",
		element.role,
		name,
		element.formLabel ?? "",
		// Forms are told apart by their fields, and one form by the action it carries.
		element.formFields ?? "",
		element.formChoices ?? "",
		element.formMethod ?? "",
		element.formActionHost ?? "",
		element.download === true,
		pageKind(documentUrl),
		element.formActionUrl ? pageKind(element.formActionUrl) : "",
		linkHost,
		link ? pageKind(link, documentUrl) : "",
	]);
}
