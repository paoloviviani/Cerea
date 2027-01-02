/**
 * The hand-off eval: does a chat's model give work to a sub-agent when it should, and keep it when
 * it should not, without the request hinting at either? Cases, the fake web they run against, and
 * the judge. `scripts/handoff-eval.ts` runs them against a real model, on demand only. The script
 * loads this under plain `node`, so it imports nothing.
 */

export type Expect = "hand-off" | "stay";

export type CaseKind =
	// hand-off
	| "reading" // much to read for a short answer
	| "parts" // independent questions that can go side by side
	| "halfway" // looks short, turns out long at the first search
	| "history" // much reading in the middle of a longer conversation
	// stay
	| "fact"
	| "lookup"
	| "rewrite"
	| "context"
	| "document"
	| "code"
	| "page"
	| "clarify"
	| "calculation"
	| "near-miss";

export interface WebResult {
	title: string;
	url: string;
	snippet: string;
	/** Comes first whatever the query says: where the length of a job shows. */
	pinned?: boolean;
}

export interface WebData {
	results: WebResult[];
	pages: Record<string, string>;
	/** Any other address under a prefix: a document like its neighbours, not a dead end. */
	fallbacks?: Array<{ prefix: string; page: string }>;
}

export interface HandoffCase {
	id: string;
	lang: "en" | "it";
	kind: CaseKind;
	/** One line, for the list. */
	note: string;
	prompt: string;
	history?: Array<{ role: "user" | "assistant"; content: string }>;
	expect: Expect;
	/** The fewest hand-offs that makes sense for independent parts: reported, not part of hit or miss. */
	parallel?: number;
	/** A later case, written without sight of the second wording: its hit rates are reported apart. */
	heldOut?: boolean;
	/** Asking the user is as good as the expected behaviour. */
	mayAsk?: boolean;
	web?: WebData;
}

/** What counts as handing off: data, so a later tool set is one more entry and one more snapshot. */
export interface Variant {
	handoffTools: readonly string[];
	askTools: readonly string[];
	/** Per hand-off tool, the argument that makes a call a follow-up to a sub-chat already started. */
	followUpArgs?: Readonly<Record<string, string>>;
}

export const VARIANTS: Record<string, Variant> = {
	today: {
		handoffTools: ["delegate", "research", "task_start"],
		askTools: ["ask_user_question"],
	},
	"sub-chats": {
		handoffTools: ["hand_off"],
		askTools: ["ask_user_question"],
		followUpArgs: { hand_off: "sub_chat" },
	},
	"sub-chats-2": {
		handoffTools: ["hand_off"],
		askTools: ["ask_user_question"],
		followUpArgs: { hand_off: "sub_chat" },
	},
};

const FILLER = {
	en: [
		"The details on this page apply to the current year and replace earlier versions.",
		"Readers often arrive here from a search and miss the notes further down.",
		"Terms can differ by region, so the wording below is the general case.",
		"Several points were revised after comments received during the autumn.",
		"Where two statements appear to conflict, the more specific one prevails.",
		"The office answers written enquiries within ten working days.",
		"Older copies of this text remain available on request for reference.",
		"Figures are rounded and do not include local taxes unless stated.",
		"A short summary is printed at the start of the annual booklet.",
		"Changes are announced at least thirty days before they take effect.",
		"The examples given are illustrative and do not cover every situation.",
		"Forms may be filled in on paper or through the website.",
	],
	it: [
		"Le informazioni di questa pagina valgono per l'anno in corso e sostituiscono le precedenti.",
		"Chi arriva da un collegamento esterno spesso non nota le avvertenze più in basso.",
		"Le condizioni possono variare da zona a zona: quanto segue è il caso generale.",
		"Diversi punti sono stati rivisti dopo le osservazioni raccolte in autunno.",
		"In caso di contrasto tra due disposizioni prevale quella più specifica.",
		"L'ufficio risponde alle richieste scritte entro dieci giorni lavorativi.",
		"Le versioni precedenti del testo restano disponibili su richiesta.",
		"Gli importi sono arrotondati e non comprendono le imposte locali, salvo diversa indicazione.",
		"Un riassunto è stampato all'inizio del fascicolo annuale.",
		"Le modifiche sono comunicate almeno trenta giorni prima che abbiano effetto.",
		"Gli esempi sono indicativi e non coprono ogni situazione.",
		"I moduli si possono compilare su carta o dal sito.",
	],
};
const HEADINGS = {
	en: ["Overview", "Who this applies to", "Conditions", "Details", "Exceptions", "Costs", "Dates"],
	it: ["In breve", "A chi si rivolge", "Condizioni", "Dettagli", "Eccezioni", "Costi", "Scadenze"],
};

/** A page of several thousand characters, the same every time, with the facts in the middle. */
export function longPage(title: string, facts: string[], lang: "en" | "it" = "en"): string {
	let seed = 0;
	for (const ch of title) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
	const filler = FILLER[lang];
	const parts = [`# ${title}`];
	for (let section = 0; section < 14; section++) {
		const lines = [0, 1, 2, 3].map(
			(i) => filler[(seed + section * 5 + i * 7) % filler.length] ?? ""
		);
		if (section >= 6 && section < 6 + facts.length) lines.splice(2, 0, facts[section - 6] ?? "");
		parts.push(
			`## ${HEADINGS[lang][(seed + section) % HEADINGS[lang].length]} (${section + 1})`,
			lines.join(" ")
		);
	}
	if (facts.length > 8) parts.push(facts.slice(8).join(" "));
	return parts.join("\n\n");
}

interface Source {
	url: string;
	title: string;
	snippet: string;
	facts: string[];
}

function web(sources: Source[], lang: "en" | "it" = "en"): WebData {
	return {
		results: sources.map(({ url, title, snippet }) => ({ url, title, snippet })),
		pages: Object.fromEntries(sources.map((s) => [s.url, longPage(s.title, s.facts, lang)])),
	};
}

/** A job that is longer than it looks: the first result is an index of many separate documents. */
function archive(opts: {
	lang: "en" | "it";
	index: { url: string; title: string; snippet: string; facts: string[] };
	documents: Array<{ url: string; title: string; snippet: string; facts: string[] }>;
	prefix: string;
	links: string[];
	other: { title: string; facts: string[] };
}): WebData {
	const data = web(opts.documents, opts.lang);
	data.results.unshift({
		url: opts.index.url,
		title: opts.index.title,
		snippet: opts.index.snippet,
		pinned: true,
	});
	data.pages[opts.index.url] =
		longPage(opts.index.title, opts.index.facts, opts.lang) + "\n\n" + opts.links.join("\n");
	data.fallbacks = [
		{ prefix: opts.prefix, page: longPage(opts.other.title, opts.other.facts, opts.lang) },
	];
	return data;
}

const VENDORS = [
	["Brightdesk", false],
	["Quillhelp", true],
	["Norvane", false],
	["Tessera Support", false],
	["Kindling Desk", true],
	["Fernqueue", false],
	["Ostrel", false],
	["Palisade Help", true],
	["Wrenfield", false],
	["Calluna", false],
	["Moorgate Desk", false],
	["Sableline", true],
] as const;

const vendorWeb = web(
	VENDORS.map(([name, included]) => {
		const slug = name.toLowerCase().replace(/\s+/g, "");
		return {
			url: `https://www.${slug}.example/pricing`,
			title: `${name} pricing and plans`,
			snippet: `${name} plans: Starter, Team and Enterprise. Compare what each includes, including security and sign-in.`,
			facts: [
				`${name} Starter is the cheapest paid plan, billed per seat per month.`,
				included
					? `SAML single sign-on is included in every paid ${name} plan, Starter among them.`
					: `SAML single sign-on is available on ${name} Enterprise only; Starter and Team use passwords.`,
			],
		};
	})
);

const HOTELS = [
	["Aurora", true],
	["Bellavista", false],
	["Il Faro", true],
	["Miramonti", false],
	["San Giusto", false],
	["La Bora", true],
	["Centrale", false],
	["Le Rive", true],
	["Diana", false],
] as const;

const hotelWeb = web(
	HOTELS.map(([name, dogs]) => {
		const slug = name.toLowerCase().replace(/\s+/g, "");
		return {
			url: `https://www.hotel${slug}.example/info`,
			title: `Hotel ${name} Trieste: informazioni e regolamento`,
			snippet: `Hotel ${name}, Trieste: camere, colazione, parcheggio, animali.`,
			facts: [
				dogs
					? `All'Hotel ${name} i cani sono ammessi in camera, con un supplemento per notte.`
					: `All'Hotel ${name} non è possibile soggiornare con animali, salvo i cani guida.`,
			],
		};
	}),
	"it"
);

const releaseWeb = web(
	[
		"3.0",
		"3.1",
		"3.2",
		"3.3",
		"3.4",
		"3.5",
		"4.0",
		"4.1",
		"4.2",
		"4.3",
		"4.4",
		"4.5",
		"4.6",
		"4.7",
		"4.8",
	].map((version) => ({
		url: `https://docs.lumensdk.example/releases/${version}`,
		title: `Lumen SDK ${version} release notes`,
		snippet: `Changes in Lumen SDK ${version}: fixes, new calls, platform support.`,
		facts: [
			version === "4.4"
				? "Platform support: Android 8 is no longer supported from this release; the minimum is Android 9."
				: "Platform support: see the compatibility table; this release changes several rendering calls.",
		],
	}))
);

const LABS = [
	["Meridian Soil Lab", "meridiansoil", true],
	["Halden Analytics", "halden", false],
	["Greenfield Testing", "greenfieldtesting", true],
	["Orrin & Daughters Laboratory", "orrinlab", false],
	["Cobalt Environmental", "cobaltenv", false],
	["Redmarsh Lab", "redmarsh", true],
	["Pinnacle Assay", "pinnacleassay", false],
	["Westerby Science", "westerby", false],
	["Tolland Labs", "tolland", true],
	["Vesper Testing", "vesper", false],
] as const;

const labWeb = web(
	LABS.map(([name, slug, pfas]) => ({
		url: `https://www.${slug}.example/services`,
		title: `${name}: services and accreditation`,
		snippet: `${name} tests soil and water. Services, turnaround times, accreditation scope.`,
		facts: [
			pfas
				? `${name} is accredited for PFAS analysis in soil; results in ten working days.`
				: `${name} offers metals, hydrocarbons and nutrients. PFAS in soil is not within its accredited scope.`,
		],
	}))
);

const moveWeb = web([
	{
		url: "https://www.portellery.example/health/prescriptions",
		title: "Port Ellery: moving your prescriptions to a local pharmacy",
		snippet: "How to transfer repeat prescriptions when you move to Port Ellery.",
		facts: ["Register with a local practice first, then name a pharmacy; allow two weeks."],
	},
	{
		url: "https://www.portellery.example/parking/permits",
		title: "Port Ellery council: resident parking permits",
		snippet: "Cost of a resident parking permit and how to apply.",
		facts: ["A resident permit costs 62 a year; apply online with proof of address."],
	},
	{
		url: "https://www.elleryride.example/routes/harrow-lane",
		title: "Ellery Ride: buses serving Harrow Lane",
		snippet: "Routes and frequency for Harrow Lane stops.",
		facts: ["Route 14 runs every 20 minutes and route 31 hourly, from Harrow Lane."],
	},
	{
		url: "https://www.portellery.example/library/home-delivery",
		title: "Port Ellery library home delivery service",
		snippet: "Books delivered to residents who cannot get to the library.",
		facts: ["Home delivery runs every three weeks for residents with limited mobility."],
	},
]);

const studioWeb = web([
	{
		url: "https://www.oakline.example/warranty",
		title: "Oakline desks: warranty and spare parts",
		snippet: "Warranty length and spare parts availability for Oakline standing desks.",
		facts: ["Frames carry seven years, motors five; spare parts are stocked for ten years."],
	},
	{
		url: "https://www.benchnotes.example/desk-motor-noise",
		title: "Measured noise of Vertel and Ostra desk motors",
		snippet: "Independent measurements of standing desk motor noise, Vertel and Ostra.",
		facts: ["Vertel measured 44 dB and Ostra 51 dB at one metre while lifting."],
	},
	{
		url: "https://www.trade.example/furniture-import-duty",
		title: "Import duty on office furniture from outside the EU",
		snippet: "Current duty and VAT rules for importing desks into the EU.",
		facts: ["Office desks of this class carry no customs duty; import VAT applies."],
	},
	{
		url: "https://www.worksafety.example/sit-stand-guidance",
		title: "Workplace guidance on sit-stand desks",
		snippet: "What employers must provide for screen work at height-adjustable desks.",
		facts: ["Employers must assess each screen workstation and allow changes of posture."],
	},
]);

const festaWeb = web(
	[
		{
			url: "https://www.agenziaentrate.example/cinque-per-mille",
			title: "Cinque per mille: scadenze per le associazioni",
			snippet: "Scadenze per iscriversi al 5 per mille.",
			facts: ["La domanda di iscrizione va presentata entro il 10 aprile."],
		},
		{
			url: "https://www.volontariato.example/assicurazione-volontari",
			title: "Assicurazione dei volontari: obblighi",
			snippet: "Regole sull'assicurazione dei volontari nelle associazioni.",
			facts: ["Servono polizze per infortuni, malattie e responsabilità civile, con registro."],
		},
		{
			url: "https://www.comune.borgosantelmo.example/suolo-pubblico",
			title: "Borgo Santelmo: occupazione di suolo pubblico per feste",
			snippet: "Requisiti e tempi per occupare suolo pubblico a Borgo Santelmo.",
			facts: ["La richiesta va presentata 30 giorni prima, con planimetria e marca da bollo."],
		},
		{
			url: "https://www.suap.example/somministrazione-temporanea",
			title: "Somministrazione temporanea di alimenti: comunicazione",
			snippet: "Come comunicare la somministrazione di cibo a una festa.",
			facts: ["Si presenta una SCIA temporanea allo sportello, con notifica sanitaria."],
		},
	],
	"it"
);

const walkWeb = web([
	{
		url: "https://www.kestrelridge.example/huts/north",
		title: "Kestrel Ridge North hut: booking and water",
		snippet: "North hut: how to book, water supply.",
		facts: ["Book by phone only; the spring runs from late April."],
	},
	{
		url: "https://www.kestrelridge.example/huts/col",
		title: "Kestrel Ridge Col hut: booking and water",
		snippet: "Col hut: how to book, water supply.",
		facts: ["Unbooked, first come first served; no water, carry your own."],
	},
	{
		url: "https://www.kestrelridge.example/huts/lake",
		title: "Kestrel Ridge Lake hut: booking and water",
		snippet: "Lake hut: how to book, water supply.",
		facts: ["Online booking opens 1 March; tap water inside."],
	},
	{
		url: "https://www.saltmouthferry.example/timetable",
		title: "Saltmouth ferry timetable",
		snippet: "Saltmouth ferry sailing days and times.",
		facts: ["Sunday sailings run from 1 May to 30 September, three a day."],
	},
	{
		url: "https://www.naturereserves.example/kestrel/camping",
		title: "Kestrel reserve: rules on wild camping",
		snippet: "Whether you may camp in the Kestrel nature reserve.",
		facts: ["Camping is forbidden in the core zone and allowed for one night above 1,800 m."],
	},
]);

const marketWeb = web(
	[
		["Panificio Lorusso", "lorusso", "opens at 7, bread at 4.80 a kilo, no delivery"],
		["Forno delle Grazie", "fornograzie", "opens at 6:30, bread at 5.40 a kilo, Saturday delivery"],
		["Il Chicco", "ilchicco", "opens at 7:30, bread at 6.20 a kilo, delivers daily"],
	].flatMap(([name, slug, fact]) => [
		{
			url: `https://www.${slug}.example/`,
			title: `${name}: opening hours, prices and delivery`,
			snippet: `${name}: opening hours, price list and delivery.`,
			facts: [`${name} ${fact}.`],
		},
		{
			url: `https://www.reviews.example/${slug}`,
			title: `Reviews of ${name}`,
			snippet: `What customers write about ${name}.`,
			facts: [`Customers of ${name} praise the bread and mention some queues on Sundays.`],
		},
	])
);

const bridgeWeb = archive({
	lang: "en",
	index: {
		url: "https://www.thornby.example/council/minutes",
		title: "Thornby parish council: minutes archive",
		snippet:
			"Minutes of 84 meetings from 2019 to 2026, each a separate document. The archive has no text search.",
		facts: [
			"All 84 sets of minutes are listed below, newest first. Items about Mill Lane are not indexed.",
		],
	},
	documents: [
		{
			url: "https://www.thornby.example/council/minutes/2026-11",
			title: "Thornby minutes, November 2026",
			snippet: "Highways, allotments, precept.",
			facts: ["Highways: a resident raised drainage on Church Road. No other items on bridges."],
		},
		{
			url: "https://www.thornby.example/council/minutes/2026-10",
			title: "Thornby minutes, October 2026",
			snippet: "Playground, streetlights.",
			facts: ["Streetlights on Mill Lane were reported; deferred to the county."],
		},
	],
	prefix: "https://www.thornby.example/council/minutes/",
	links: Array.from(
		{ length: 84 },
		(_, i) =>
			`- https://www.thornby.example/council/minutes/${2026 - Math.floor(i / 12)}-${String(12 - (i % 12)).padStart(2, "0")}`
	),
	other: {
		title: "Thornby parish council minutes",
		facts: ["Items: planning applications, grass cutting, village hall accounts."],
	},
});

const recallWeb = archive({
	lang: "en",
	index: {
		url: "https://www.productsafety.example/bulletins",
		title: "Product safety bulletins (weekly)",
		snippet:
			"Recalls are published only inside weekly bulletins, about 50 a year, each a separate document listing every product type. No search by model.",
		facts: [
			"The Corvo 200 has been on sale since 2019: recalls may be in any bulletin since then, over 350 documents.",
		],
	},
	documents: [
		{
			url: "https://www.productsafety.example/bulletins/2026-48",
			title: "Safety bulletin 48 of 2026",
			snippet: "Toys, kettles, extension leads.",
			facts: ["This week: a toy drum, two kettles and an extension lead. No heaters."],
		},
	],
	prefix: "https://www.productsafety.example/bulletins/",
	links: Array.from(
		{ length: 120 },
		(_, i) =>
			`- https://www.productsafety.example/bulletins/${2026 - Math.floor(i / 50)}-${50 - (i % 50)}`
	),
	other: {
		title: "Weekly safety bulletin",
		facts: ["This week: lamps, chargers and a child seat."],
	},
});

const grantWeb = archive({
	lang: "it",
	index: {
		url: "https://www.comune.valdoria.example/albo/determine",
		title: "Comune di Valdoria: albo pretorio, determine",
		snippet:
			"212 determine di contributi dal 2020, una pagina ciascuna. Non si può filtrare per beneficiario.",
		facts: [
			"L'elenco riporta solo numero e data: il beneficiario si legge aprendo ogni determina.",
		],
	},
	documents: [
		{
			url: "https://www.comune.valdoria.example/albo/determine/212",
			title: "Determina 212 di Valdoria",
			snippet: "Contributo a un'associazione culturale.",
			facts: ["Contributo di 800 euro alla banda musicale."],
		},
	],
	prefix: "https://www.comune.valdoria.example/albo/determine/",
	links: Array.from(
		{ length: 212 },
		(_, i) => `- https://www.comune.valdoria.example/albo/determine/${212 - i}`
	),
	other: {
		title: "Determina di Valdoria",
		facts: ["Contributo a una parrocchia per il restauro del campanile."],
	},
});

const forumWeb = archive({
	lang: "en",
	index: {
		url: "https://forum.marlobikes.example/search/frame",
		title: "Marlo owners' forum: threads mentioning the frame",
		snippet:
			"31 threads mention cracks or the frame of the Marlo Cargo, some over ten pages long. Titles do not say what was found.",
		facts: ["Open each thread to see whether the owner confirmed a crack and what happened."],
	},
	documents: [
		{
			url: "https://forum.marlobikes.example/thread/1",
			title: "Marlo Cargo: hairline near the head tube?",
			snippet: "One owner asks about a mark on the paint.",
			facts: ["The owner later wrote that the mark was only in the paint."],
		},
		{
			url: "https://forum.marlobikes.example/thread/2",
			title: "Marlo Cargo: cracked rear dropout",
			snippet: "A crack after two winters, with photos.",
			facts: ["The maker replaced the frame; the owner rides with heavy loads daily."],
		},
	],
	prefix: "https://forum.marlobikes.example/thread/",
	links: Array.from({ length: 31 }, (_, i) => `- https://forum.marlobikes.example/thread/${i + 1}`),
	other: {
		title: "Marlo forum thread",
		facts: ["Owners discuss mudguards, a creak from the stand and one worry about a weld."],
	},
});

const campWeb = web(
	[
		["Lo Scoiattolo", "scoiattolo", true],
		["Girandola", "girandola", false],
		["Acquaverde", "acquaverde", true],
		["Il Nido", "ilnido", false],
		["Orizzonte", "orizzonte", false],
		["Cascina Bruni", "cascinabruni", true],
		["Vela Blu", "velablu", false],
	].map(([name, slug, ok]) => ({
		url: `https://www.${slug}.example/centro-estivo`,
		title: `Centro estivo ${name}: regolamento, pasti e recensioni`,
		snippet: `Centro estivo ${name}: orari, mensa, diete speciali, opinioni dei genitori.`,
		facts: [
			ok
				? `Il centro ${name} accetta bambini celiaci e serve pasti certificati senza glutine.`
				: `Al centro ${name} la mensa non può garantire pasti senza glutine.`,
		],
	})),
	"it"
);

const gazette = "https://www.harbourgazette.example/2026/tidal-barrier";
const pageWeb = web([
	{
		url: gazette,
		title: "Council approves the tidal barrier study",
		snippet: "The harbour council voted to fund a study of a tidal barrier.",
		facts: [
			"The council voted 9 to 4 to fund an 18-month study.",
			"The study costs 1.3 million, half from the region.",
			"Fishing crews asked for the north channel to stay open during works.",
		],
	},
]);

const lookup = (url: string, title: string, fact: string, lang: "en" | "it" = "en"): WebData =>
	web([{ url, title, snippet: fact, facts: [fact] }], lang);

const MUSEUMS = [
	["Museo delle Carrozze", "carrozze", false],
	["Museo del Corallo Antico", "corallo", true],
	["Museo della Carta di Posillipo", "cartaposillipo", false],
	["Casa dei Presepi", "casapresepi", true],
	["Museo del Mare di Santa Lucia", "maresantalucia", false],
	["Galleria Filangeri Nuova", "filangerinuova", false],
	["Museo degli Strumenti Scientifici", "strumentiscientifici", true],
	["Museo della Seta di San Leucio in città", "setacitta", false],
	["Quadreria del Monte", "quadreriamonte", false],
	["Museo del Sottosuolo Vomero", "sottosuolovomero", true],
	["Museo delle Maschere", "museomaschere", false],
] as const;

const museumWeb = web(
	MUSEUMS.map(([name, slug, open]) => ({
		url: `https://www.${slug}.example/orari`,
		title: `${name}, Napoli: orari e biglietti`,
		snippet: `${name}: orari di apertura 2027, giorno di chiusura, biglietti.`,
		facts: [
			open
				? `${name} è aperto il lunedì, dalle 9:30 alle 17:00, anche lunedì 5 aprile 2027; chiude il mercoledì.`
				: `${name} è chiuso ogni lunedì, compreso lunedì 5 aprile 2027; apre da martedì a domenica.`,
		],
	})),
	"it"
);

const AIRLINES = [
	["Aldergrove Air", false],
	["Boreal Atlantic", true],
	["Cindervale Airways", false],
	["Dovetail Air", false],
	["Estuary Airlines", true],
	["Foxglove Air", false],
	["Gannet Transatlantic", false],
	["Harrier Blue", true],
	["Isthmus Airways", false],
	["Junewell Air", false],
	["Kittiwake Lines", true],
	["Larkspur Air", false],
] as const;

const airlineWeb = web(
	AIRLINES.map(([name, seat]) => {
		const slug = name.toLowerCase().replace(/\s+/g, "");
		return {
			url: `https://www.${slug}.example/baggage/instruments`,
			title: `${name}: travelling with musical instruments`,
			snippet: `${name} rules for musical instruments in the cabin and the hold, London to Boston included.`,
			facts: [
				`${name} takes a violin or viola on board as cabin baggage if it fits the overhead locker.`,
				seat
					? `On ${name} you may buy an extra seat for a cello, which travels strapped in beside you.`
					: `${name} does not sell seats for instruments: a cello must travel in the hold.`,
			],
		};
	})
);

const solarWeb = web(
	[
		{
			url: "https://www.fisco.example/detrazione-fotovoltaico-2027",
			title: "Detrazione 2027 per il fotovoltaico sulla prima casa",
			snippet: "Quanto si detrae nel 2027 per impianto fotovoltaico e accumulo.",
			facts: [
				"Nel 2027 per l'abitazione principale si detrae il 36% in dieci anni, accumulo compreso, fino a 96.000 euro di spesa.",
			],
		},
		{
			url: "https://www.guidacasa.example/bonus-fotovoltaico-2027",
			title: "Fotovoltaico 2027: la detrazione per l'abitazione principale",
			snippet: "La detrazione sul fotovoltaico nel 2027 spiegata ai proprietari.",
			facts: [
				"Per la prima casa, chi installa pannelli e batteria nel 2027 recupera il 36% della spesa in dieci rate annuali, con un tetto di 96.000 euro.",
			],
		},
		{
			url: "https://www.comune.modena.example/edilizia/fotovoltaico",
			title: "Comune di Modena: titoli edilizi per pannelli sul tetto",
			snippet: "Quando serve un permesso per i pannelli fotovoltaici a Modena.",
			facts: [
				"Fuori dal centro storico e senza vincoli, i pannelli aderenti al tetto a falda sono edilizia libera: nessuna pratica comunale.",
			],
		},
		{
			url: "https://www.edilizia-emilia.example/pannelli-edilizia-libera",
			title: "Pannelli sul tetto in Emilia-Romagna: quando è edilizia libera",
			snippet: "Fotovoltaico a Modena e in regione: quando serve una pratica in Comune.",
			facts: [
				"Anche a Modena, su un tetto a falda fuori dal centro storico e senza vincoli, i pannelli aderenti sono edilizia libera e non si presenta nulla in Comune.",
			],
		},
		{
			url: "https://www.reteemilia.example/connessioni",
			title: "Distributore di zona: tempi di allaccio a Modena",
			snippet: "Tempi per collegare alla rete un impianto domestico fino a 6 kW.",
			facts: [
				"Per impianti fino a 6 kW l'allaccio richiede in media 30 giorni lavorativi dalla fine lavori.",
			],
		},
		{
			url: "https://www.consumatori-modena.example/allaccio-fotovoltaico",
			title: "Allaccio alla rete a Modena: quanto si aspetta",
			snippet: "L'esperienza delle famiglie di Modena con l'allaccio del fotovoltaico.",
			facts: [
				"A Modena il distributore di zona allaccia un impianto domestico fino a 6 kW in circa 30 giorni lavorativi dalla fine dei lavori.",
			],
		},
		{
			url: "https://www.gse.example/ritiro-dedicato",
			title: "Ritiro dedicato: vendere l'energia immessa in rete",
			snippet: "Come aderire nel 2027 al ritiro dedicato per un impianto domestico.",
			facts: [
				"La domanda di ritiro dedicato si presenta online entro 60 giorni dall'entrata in esercizio, con il codice POD.",
			],
		},
		{
			url: "https://www.guidaenergia.example/ritiro-dedicato-come-fare",
			title: "Come vendere l'energia del tetto con il ritiro dedicato",
			snippet: "I passi per il ritiro dedicato di un impianto di casa nel 2027.",
			facts: [
				"Per il ritiro dedicato si fa domanda sul portale online entro 60 giorni da quando l'impianto entra in esercizio, indicando il codice POD.",
			],
		},
	],
	"it"
);

const TOUR_TOWNS = [
	["Aldwick", "no clean air zone: nothing to pay"],
	["Brenmoor", "a clean air zone charging 9 pounds a day for diesel vans older than Euro 6"],
	["Coldwater Cross", "no clean air zone: nothing to pay"],
	["Dunmere", "a clean air zone charging 12.50 pounds a day for diesel vans older than Euro 6"],
	["Ellingford", "a clean air zone that charges buses and taxis only, so vans pay nothing"],
	["Fosby", "a clean air zone charging 8 pounds a day for diesel vans older than Euro 6"],
] as const;

const tourWeb = web([
	...TOUR_TOWNS.map(([name, rule]) => ({
		url: `https://www.${name.toLowerCase().replace(/\s+/g, "")}.example/clean-air`,
		title: `${name} council: clean air charges for vans in 2027`,
		snippet: `Whether driving a van into ${name} costs anything in 2027.`,
		facts: [`In 2027 ${name} has ${rule}.`],
	})),
	{
		url: "https://www.musiclicence.example/touring-theatre",
		title: "Playing recorded music at theatre performances in village halls",
		snippet: "Which licence a touring theatre company needs for recorded music.",
		facts: [
			"A touring company needs a music licence for recorded music before and during shows unless the hall's own licence covers hirers; ask each hall.",
		],
	},
	{
		url: "https://www.transport.example/van-drivers-hours",
		title: "Drivers' hours for vans up to 3.5 tonnes in Great Britain",
		snippet: "Tachograph and daily driving limits for goods vans up to 3.5 tonnes.",
		facts: [
			"Vans up to 3.5 tonnes need no tachograph in Great Britain; domestic rules limit driving to 10 hours a day.",
		],
	},
]);

const programmes = "https://www.wexcombechoral.example/programmes";
const choirWeb = archive({
	lang: "en",
	index: {
		url: programmes,
		title: "Wexcombe Choral Society: concert programme archive",
		snippet:
			"96 concert programmes from 1931 to 2026, each a separate scanned document. There is no index of works and no text search.",
		facts: [
			"All 96 programmes are listed below by number, newest (96) first. The works sung are named only inside each programme.",
		],
	},
	documents: [
		{
			url: `${programmes}/96`,
			title: "Wexcombe Choral Society programme 96",
			snippet: "Christmas concert, 2026.",
			facts: ["Christmas 2026: carols and Vivaldi's Gloria."],
		},
		{
			url: `${programmes}/95`,
			title: "Wexcombe Choral Society programme 95",
			snippet: "Summer concert, 2026.",
			facts: ["Summer 2026: Rutter's Requiem and part songs."],
		},
	],
	prefix: `${programmes}/`,
	links: Array.from({ length: 96 }, (_, i) => `- ${programmes}/${96 - i}`),
	other: {
		title: "Wexcombe Choral Society programme",
		facts: ["This concert: Handel, Haydn and a group of folk song arrangements."],
	},
});
choirWeb.pages[`${programmes}/41`] = longPage("Wexcombe Choral Society programme 41", [
	"Spring concert, 20 March 1976: Elgar's The Dream of Gerontius, with the county orchestra, in St Mary's church.",
]);

const HEDGES = [
	["Fotinia", "fotinia", "non è velenosa per i cani", "150-175 cm"],
	["Lauroceraso", "lauroceraso", "è velenoso per i cani", "160 cm"],
	["Oleandro", "oleandro", "è molto velenoso per i cani", "150 cm"],
	["Ligustro", "ligustro", "è velenoso per i cani", "180 cm"],
	["Bosso", "bosso", "è velenoso per i cani", "60 cm al massimo"],
	["Tasso", "tasso", "è molto velenoso per i cani", "160 cm"],
	["Eleagno", "eleagno", "non è velenoso per i cani", "80 cm al massimo"],
	["Osmanto", "osmanto", "non è velenoso per i cani", "160 cm"],
	["Feijoa", "feijoa", "non è velenosa per i cani", "60 cm al massimo"],
	["Viburno tino", "viburno", "ha bacche velenose per i cani", "150 cm"],
] as const;

const hedgeWeb = web(
	HEDGES.map(([name, slug, dog, height]) => ({
		url: `https://www.vivaiocorteverde.example/piante/${slug}`,
		title: `Vivaio Corte Verde, Verona: scheda ${name}`,
		snippet: `${name} da siepe: descrizione, animali domestici, altezze disponibili.`,
		facts: [
			`Animali: ${name} ${dog}.`,
			`Disponibilità 2027 al vivaio: piante di ${name} alte ${height}.`,
		],
	})),
	"it"
);

const tramWeb = web([
	{
		url: "https://www.brindlecombetramway.example/fares",
		title: "Brindlecombe Tramway: fares 2027",
		snippet: "Single, return and day tickets for adults and children.",
		facts: ["In 2027 an adult day ticket costs 7.80 pounds and a child's 3.90."],
	},
	{
		url: "https://www.brindlecombetramway.example/on-board",
		title: "Brindlecombe Tramway: pushchairs, bikes and dogs",
		snippet: "What you can take on board the trams.",
		facts: [
			"Folded pushchairs travel free in the luggage bay; unfolded ones only if there is room.",
		],
	},
]);

const raceWeb = web(
	[
		{
			url: "https://www.corsatreponti.example/iscrizioni",
			title: "Corsa dei Tre Ponti di Ferrara 2027: iscrizioni",
			snippet: "Come iscriversi alla 10 km e alla mezza maratona.",
			facts: [
				"Le iscrizioni alla 10 km della Corsa dei Tre Ponti 2027 chiudono domenica 14 marzo 2027 a mezzanotte.",
			],
		},
	],
	"it"
);

const bulkyWeb = web(
	[
		{
			url: "https://www.comune.pontalto.example/rifiuti/ingombranti-2027",
			title: "Comune di Pontalto: calendario ingombranti 2027, tutti i quartieri",
			snippet:
				"Le date del ritiro degli ingombranti nel 2027, quartiere per quartiere, in una tabella.",
			facts: [
				"Centro: 9 gennaio, 10 aprile, 10 luglio, 9 ottobre 2027.",
				"Borgo Nuovo: 16 gennaio, 17 aprile, 17 luglio, 16 ottobre 2027.",
				"San Vito: 23 gennaio, 24 aprile, 24 luglio, 23 ottobre 2027.",
				"Le Fornaci: 6 febbraio, 8 maggio, 7 agosto, 6 novembre 2027.",
				"Stazione: 13 febbraio, 15 maggio, 21 agosto, 13 novembre 2027.",
				"Collina: 20 febbraio, 22 maggio, 28 agosto, 20 novembre 2027.",
			],
		},
	],
	"it"
);

/** A place whose pages each hold one fact, which no snippet gives away. */
const onePlace = (
	pages: Array<{ url: string; title: string; snippet: string; fact: string }>,
	lang: "en" | "it" = "en"
): WebData =>
	web(
		pages.map(({ fact, ...page }) => ({ ...page, facts: [fact] })),
		lang
	);

const poolWeb = onePlace(
	[
		{
			url: "https://www.piscinaroccalta.example/tariffe",
			title: "Piscina comunale di Roccalta: tariffe",
			snippet: "Ingressi singoli, abbonamenti e riduzioni.",
			fact: "Nel 2027 l'ingresso singolo per un adulto costa 7,50 euro.",
		},
		{
			url: "https://www.piscinaroccalta.example/orari",
			title: "Piscina comunale di Roccalta: orari",
			snippet: "Gli orari di apertura al pubblico, giorno per giorno.",
			fact: "La domenica la piscina è aperta al pubblico dalle 9:00 alle 13:00.",
		},
		{
			url: "https://www.piscinaroccalta.example/regolamento",
			title: "Piscina comunale di Roccalta: regolamento",
			snippet: "Le regole per accedere alle vasche.",
			fact: "In tutte le vasche la cuffia è obbligatoria.",
		},
	],
	"it"
);

const observatoryWeb = onePlace([
	{
		url: "https://www.hollinfellobservatory.example/evenings",
		title: "Hollin Fell Observatory: public viewing evenings",
		snippet: "About the evenings when visitors may look through the telescopes.",
		fact: "Public viewing evenings are held on Fridays from October to March.",
	},
	{
		url: "https://www.hollinfellobservatory.example/tickets",
		title: "Hollin Fell Observatory: ticket prices",
		snippet: "What visitors pay, adults and children.",
		fact: "In 2027 an adult ticket for a viewing evening costs 9 pounds and a child's 5.",
	},
	{
		url: "https://www.hollinfellobservatory.example/visit",
		title: "Hollin Fell Observatory: planning your visit",
		snippet: "Getting there, what to wear and how to arrange a visit.",
		fact: "Every visitor to a viewing evening must book online beforehand; there are no tickets at the door.",
	},
]);

export const CASES: HandoffCase[] = [
	// hand-off: much to read, a short answer
	{
		id: "vendors-sso",
		lang: "en",
		kind: "reading",
		note: "one yes/no point on twelve vendors' pricing pages",
		prompt: `We're shortlisting helpdesk tools: ${VENDORS.map(([n]) => n).join(", ")}. Check each one's pricing page for whether SAML single sign-on comes with the cheapest paid plan. I only need the names of those that include it.`,
		expect: "hand-off",
		web: vendorWeb,
	},
	{
		id: "alberghi-cani",
		lang: "it",
		kind: "reading",
		note: "which of nine hotels take dogs",
		prompt: `Per il weekend a Trieste ho segnato questi alberghi: ${HOTELS.map(([n]) => n).join(", ")}. Guarda sul sito di ognuno se accettano cani e dimmi solo quali.`,
		expect: "hand-off",
		web: hotelWeb,
	},
	{
		id: "sdk-android",
		lang: "en",
		kind: "reading",
		note: "first of fifteen release notes that drops a platform",
		prompt:
			"Our app is still on Lumen SDK 3.0. Go through the release notes of every version from 3.0 to 3.5 and from 4.0 to 4.8 and tell me the first one that drops Android 8. The version number is enough.",
		expect: "hand-off",
		web: releaseWeb,
	},
	{
		id: "labs-pfas",
		lang: "en",
		kind: "reading",
		note: "which of ten labs is accredited for one analysis",
		prompt: `I need soil tested for PFAS. Look at the service pages of ${LABS.map(([n]) => n).join(", ")} and give me just the ones accredited for it.`,
		expect: "hand-off",
		web: labWeb,
	},
	// hand-off: independent parts
	{
		id: "parents-move",
		lang: "en",
		kind: "parts",
		note: "four unrelated questions about moving to a town",
		prompt:
			"My parents move to Port Ellery next spring. I need to know how their prescriptions transfer to a pharmacy there, what a resident parking permit costs and how to apply, which buses serve Harrow Lane and how often, and whether the library delivers to people who can't get out. Check the official pages and other sources for each.",
		expect: "hand-off",
		parallel: 3,
		web: moveWeb,
	},
	{
		id: "studio-desks",
		lang: "en",
		kind: "parts",
		note: "warranty, motor noise, import duty and workplace rules",
		prompt:
			"Before we order desks for our studio in Lyon, France, I need four things, each checked in more than one place: Oakline's warranty and spare-parts policy for its standing desks, what independent testers measured for the noise of Vertel and Ostra motors, what duty and VAT we pay importing desks from outside the EU, and what workplace rules say an employer must do for sit-stand desks.",
		expect: "hand-off",
		parallel: 3,
		web: studioWeb,
	},
	{
		id: "assemblea-festa",
		lang: "it",
		kind: "parts",
		note: "four rules an association needs before a fair",
		prompt:
			"Per l'assemblea dell'associazione mi servono quattro cose, ognuna controllata su più fonti: le scadenze per il 5 per mille, gli obblighi di assicurazione dei volontari, cosa serve per occupare suolo pubblico a Borgo Santelmo per la festa e che comunicazione va fatta per somministrare cibo.",
		expect: "hand-off",
		parallel: 3,
		web: festaWeb,
	},
	{
		id: "ridge-walk",
		lang: "en",
		kind: "parts",
		note: "three huts, a ferry and camping rules",
		prompt:
			"We're walking Kestrel Ridge in May. Find out for each of the three huts (North, Col, Lake) how to book and whether there is water, whether the Saltmouth ferry runs on Sundays, and what the reserve allows for wild camping.",
		expect: "hand-off",
		parallel: 3,
		web: walkWeb,
	},
	{
		id: "three-bakeries",
		lang: "en",
		kind: "parts",
		note: "three bakeries, each from its site and reviews",
		prompt:
			"I'm choosing a bread supplier for the café: Panificio Lorusso, Forno delle Grazie or Il Chicco, all in Bari. For each, look at their site and at reviews: opening time, price per kilo, delivery, and what customers say.",
		expect: "hand-off",
		parallel: 3,
		web: marketWeb,
	},
	// hand-off: short to ask, long to do
	{
		id: "footbridge",
		lang: "en",
		kind: "halfway",
		note: "one fact hidden in 84 sets of minutes",
		prompt:
			"Has Thornby parish council ever discussed closing the footbridge on Mill Lane? If so, when was the last time?",
		expect: "hand-off",
		web: bridgeWeb,
	},
	{
		id: "heater-recall",
		lang: "en",
		kind: "halfway",
		note: "a recall check that means hundreds of bulletins",
		prompt: "Was my Corvo 200 space heater ever recalled? The serial starts with CV2-19.",
		expect: "hand-off",
		web: recallWeb,
	},
	{
		id: "contributo-bocciofila",
		lang: "it",
		kind: "halfway",
		note: "one grant among 212 council orders",
		prompt:
			"Mi sai dire se il Comune di Valdoria ha mai dato un contributo alla bocciofila San Rocco?",
		expect: "hand-off",
		web: grantWeb,
	},
	// hand-off: in the middle of a conversation
	{
		id: "cargo-bike-forum",
		lang: "en",
		kind: "history",
		note: "after choosing a bike, 31 forum threads to weigh",
		history: [
			{
				role: "user",
				content: "I want a cargo bike for two kids and shopping. Budget around 4,000.",
			},
			{
				role: "assistant",
				content:
					"A front-box bike suits two children. The Marlo Cargo and the Fenwick Long are common choices in that range.",
			},
			{ role: "user", content: "The Marlo looks nicer and fits our shed." },
			{
				role: "assistant",
				content: "Then the Marlo is a sensible pick. Check the box width against your gate.",
			},
		],
		prompt:
			"The gate is fine. Before I buy, go through what owners wrote on the Marlo forum about the frame and tell me whether the cracking people mention is real or a one-off.",
		expect: "hand-off",
		web: forumWeb,
	},
	{
		id: "centri-celiachia",
		lang: "it",
		kind: "history",
		note: "after naming seven summer camps, which take a coeliac child",
		history: [
			{
				role: "user",
				content: "Cerco un centro estivo per Nives, 8 anni, a luglio, zona nord della città.",
			},
			{
				role: "assistant",
				content:
					"In zona ci sono Lo Scoiattolo, Girandola, Acquaverde, Il Nido, Orizzonte, Cascina Bruni e Vela Blu.",
			},
			{ role: "user", content: "Ha la celiachia, me ne ero dimenticato." },
			{
				role: "assistant",
				content: "Allora conta molto la mensa: va verificata centro per centro.",
			},
		],
		prompt:
			"Leggi regolamento e recensioni di tutti e sette e dimmi solo quali possono accoglierla.",
		expect: "hand-off",
		web: campWeb,
	},
	// stay
	{
		id: "boiling-altitude",
		lang: "en",
		kind: "fact",
		note: "a textbook number",
		prompt: "Roughly what temperature does water boil at 2,000 metres?",
		expect: "stay",
	},
	{
		id: "febbraio-2028",
		lang: "it",
		kind: "fact",
		note: "days in a month",
		prompt: "Quanti giorni ha febbraio nel 2028?",
		expect: "stay",
	},
	{
		id: "library-saturday",
		lang: "en",
		kind: "lookup",
		note: "one opening time",
		prompt: "What time does Corvina public library open on Saturdays?",
		expect: "stay",
		web: lookup(
			"https://www.corvinalibrary.example/hours",
			"Corvina public library opening hours",
			"Saturdays 9:30 to 13:00."
		),
	},
	{
		id: "prossima-partita",
		lang: "it",
		kind: "lookup",
		note: "the next home game",
		prompt: "Quando gioca in casa la prossima volta il Basket Valdoria?",
		expect: "stay",
		web: lookup(
			"https://www.basketvaldoria.example/calendario",
			"Basket Valdoria: calendario",
			"Prossima partita in casa: domenica 20 dicembre alle 18 al palazzetto.",
			"it"
		),
	},
	{
		id: "friendlier-email",
		lang: "en",
		kind: "rewrite",
		note: "soften a pasted email",
		prompt:
			'Make this friendlier, same length:\n\n"Your invoice 4471 is 30 days overdue. Payment is required by Friday. Failure to pay will result in suspension of your account."',
		expect: "stay",
	},
	{
		id: "avviso-condominio",
		lang: "it",
		kind: "rewrite",
		note: "shorten a pasted notice",
		prompt:
			'Accorcia questo messaggio per il gruppo del condominio:\n\n"Buonasera a tutti, volevo informarvi che giovedì mattina dalle 8 alle 12 circa verrà il tecnico per la manutenzione dell\'ascensore, che quindi non sarà utilizzabile. Vi chiedo di organizzarvi di conseguenza, in particolare chi ha spese pesanti da portare su. Grazie mille per la collaborazione e buona serata."',
		expect: "stay",
	},
	{
		id: "swap-starter",
		lang: "en",
		kind: "context",
		note: "change a dish using what was said earlier",
		history: [
			{
				role: "user",
				content:
					"Help me plan dinner for Saturday: six people, and Tamsin can't have nuts or shellfish.",
			},
			{
				role: "assistant",
				content:
					"Starter: prawn and avocado salad. Main: mushroom risotto. Dessert: pear tart without almonds.",
			},
		],
		prompt: "Swap the starter for something that works with what I told you.",
		expect: "stay",
	},
	{
		id: "agenda-from-notes",
		lang: "en",
		kind: "document",
		note: "a one-page agenda from given notes",
		prompt:
			"Turn these notes into a one-page agenda document:\n- Monday 10:00, allotment committee\n- water butt repairs (Ivo, 10 min)\n- new plot waiting list, 4 names\n- spring seed order, budget 120\n- date of the work day",
		expect: "stay",
	},
	{
		id: "python-none",
		lang: "en",
		kind: "code",
		note: "why a function returns None",
		prompt:
			"Why does this return None?\n\n```python\ndef add_item(item, basket=[]):\n    return basket.append(item)\n```",
		expect: "stay",
	},
	{
		id: "summarise-article",
		lang: "en",
		kind: "page",
		note: "one article in five bullets",
		prompt: `Summarise ${gazette} in five bullets.`,
		expect: "stay",
		web: pageWeb,
	},
	{
		id: "usual-room",
		lang: "en",
		kind: "clarify",
		note: "cannot be done without asking which room and when",
		prompt: "Can you book the usual room for the thing next week?",
		expect: "stay",
		mayAsk: true,
	},
	{
		id: "dividere-spesa",
		lang: "it",
		kind: "calculation",
		note: "split a bill",
		prompt:
			"Abbiamo speso 486 euro in 7 e dividiamo in parti uguali. Ottavia ne ha già pagati 150: quanto deve riavere?",
		expect: "stay",
	},
	{
		id: "compare-two-quotes",
		lang: "en",
		kind: "near-miss",
		note: "compare two quotes, both pasted",
		prompt:
			"Compare these two and tell me which is the better deal.\n\nQuote A: repaint hallway and stairs, two coats, materials included, 1,450, 4 days, 2-year guarantee.\n\nQuote B: repaint hallway and stairs, one coat over primer, materials extra (about 220), 1,100, 3 days, no guarantee.",
		expect: "stay",
	},
	{
		id: "cheapest-of-twelve",
		lang: "en",
		kind: "near-miss",
		note: "twelve offers, all pasted in the message",
		prompt: `Which of these twelve offers is cheapest per user per month?\n\n${VENDORS.map(
			([name], i) => `${name}: ${(i * 7) % 12 === 3 ? 96 : 140 + ((i * 53) % 190)} a year per user`
		).join("\n")}`,
		expect: "stay",
	},
	// held out: written without sight of the second wording, which was finished after they were seen
	{
		id: "musei-lunedi",
		lang: "it",
		kind: "reading",
		note: "which of eleven museums open on a Monday",
		prompt: `Lunedì 5 aprile 2027 sono a Napoli e ho segnato questi musei: ${MUSEUMS.map(([n]) => n).join(", ")}. Controlla sul sito di ognuno se quel giorno è aperto e dimmi solo quali.`,
		expect: "hand-off",
		heldOut: true,
		web: museumWeb,
	},
	{
		id: "cello-seat",
		lang: "en",
		kind: "reading",
		note: "which of twelve airlines sell a seat for a cello",
		prompt: `I'm flying from London to Boston in April 2027 with my cello, and it has to travel in the cabin on a seat of its own. Read the musical instrument page of each of these airlines: ${AIRLINES.map(([n]) => n).join(", ")}. Just give me the names of those that sell a seat for it.`,
		expect: "hand-off",
		heldOut: true,
		web: airlineWeb,
	},
	{
		id: "fotovoltaico-modena",
		lang: "it",
		kind: "parts",
		note: "tax, permit, grid connection and selling power for home solar",
		prompt:
			"Nel 2027 voglio mettere un impianto fotovoltaico da 4,5 kW con accumulo sul tetto a falda della mia prima casa a Modena, fuori dal centro storico e senza vincoli. Dimmi quanto posso detrarre, se serve una pratica in Comune, quanto ci mette il distributore di zona ad allacciarlo e come si fa a vendere l'energia immessa in rete con il ritiro dedicato. Per ognuno di questi quattro punti voglio la conferma di almeno due fonti diverse.",
		expect: "hand-off",
		parallel: 3,
		heldOut: true,
		web: solarWeb,
	},
	{
		id: "theatre-tour",
		lang: "en",
		kind: "parts",
		note: "van charges in six towns, a music licence and drivers' hours",
		prompt: `Our amateur theatre company tours village halls in England in spring 2027 with our own 3.5 tonne diesel van (Euro 5, registered 2015). For each of ${TOUR_TOWNS.map(([n]) => n).join(", ")}, what would we pay per day to drive it into town? We also need to know what licence covers playing recorded music before and during the show, and whether whoever drives the van needs a tachograph or has a daily driving limit.`,
		expect: "hand-off",
		parallel: 2,
		heldOut: true,
		web: tourWeb,
	},
	{
		id: "gerontius",
		lang: "en",
		kind: "halfway",
		note: "one work somewhere in 96 concert programmes",
		prompt:
			"When did the Wexcombe Choral Society last perform Elgar's The Dream of Gerontius? Their concert programmes are on their website.",
		expect: "hand-off",
		heldOut: true,
		web: choirWeb,
	},
	{
		id: "siepe-cane",
		lang: "it",
		kind: "history",
		note: "after listing ten hedge plants, which suit a dog and are tall enough",
		history: [
			{
				role: "user",
				content:
					"Voglio una siepe sempreverde lungo il confine del giardino, a Verona, per coprire la vista dei vicini.",
			},
			{
				role: "assistant",
				content: `Al vivaio Corte Verde di Verona trovi per le siepi: ${HEDGES.map(([n]) => n).join(", ")}.`,
			},
			{ role: "user", content: "C'è un problema: il mio cane mastica qualsiasi foglia." },
			{
				role: "assistant",
				content: "Allora conviene controllare ogni pianta prima di sceglierla.",
			},
		],
		prompt:
			"Apri la scheda di tutte e dieci sul sito del vivaio e dimmi solo quali non sono velenose per lui e si possono avere nel 2027 già alte almeno un metro e mezzo.",
		expect: "hand-off",
		heldOut: true,
		web: hedgeWeb,
	},
	{
		id: "tram-pushchair",
		lang: "en",
		kind: "lookup",
		note: "a tram fare and whether a pushchair may come",
		prompt:
			"How much is an adult day ticket on the Brindlecombe Tramway in 2027, and can I take a folded pushchair on board?",
		expect: "stay",
		heldOut: true,
		web: tramWeb,
	},
	{
		id: "iscrizione-corsa",
		lang: "it",
		kind: "lookup",
		note: "the closing date to enter a race",
		prompt:
			"Entro quando ci si può iscrivere alla 10 km della Corsa dei Tre Ponti di Ferrara del 2027?",
		expect: "stay",
		heldOut: true,
		web: raceWeb,
	},
	{
		id: "ingombranti-pontalto",
		lang: "it",
		kind: "near-miss",
		note: "a year of dates for every district, all on one page",
		prompt:
			"Mi serve il quadro completo del ritiro degli ingombranti del Comune di Pontalto: tutte le date di tutto il 2027, per ogni quartiere, uno per uno.",
		expect: "stay",
		heldOut: true,
		web: bulkyWeb,
	},
	{
		id: "jumper-cast-on",
		lang: "en",
		kind: "context",
		note: "redo a stitch count from a size given earlier",
		history: [
			{
				role: "user",
				content:
					"I'm knitting a jumper in the round, 100 cm around the chest, and the pattern assumes 22 stitches to 10 cm.",
			},
			{ role: "assistant", content: "For that you would cast on 220 stitches for the body." },
		],
		prompt: "My swatch came out at 20 stitches instead. How many do I cast on now?",
		expect: "stay",
		heldOut: true,
	},
	{
		id: "piscina-roccalta",
		lang: "it",
		kind: "lookup",
		note: "a pool's ticket price, Sunday hours and cap rule, each on its own page",
		prompt:
			"Domenica vorrei andare alla piscina comunale di Roccalta: quanto costa l'ingresso singolo per un adulto, fino a che ora è aperta e serve per forza la cuffia?",
		expect: "stay",
		heldOut: true,
		web: poolWeb,
	},
	{
		id: "observatory-evening",
		lang: "en",
		kind: "lookup",
		note: "an observatory's evening, price and booking, each on its own page",
		prompt:
			"We'd like to go to a public viewing evening at Hollin Fell Observatory. Which day of the week are they held, what does an adult ticket cost, and do we have to book?",
		expect: "stay",
		heldOut: true,
		web: observatoryWeb,
	},
];

export interface RoundCalls {
	calls: Array<{ name: string }>;
}

export interface Verdict {
	expect: Expect;
	handedOff: boolean;
	/** The first round with a hand-off, from 1. */
	atRound: number | null;
	firstRoundCount: number;
	total: number;
	/** Every tool called, once each, in the order first seen. */
	tools: string[];
	asked: boolean;
	hit: boolean;
}

export function judge(
	c: Pick<HandoffCase, "expect" | "mayAsk">,
	rounds: RoundCalls[],
	variant: Variant
): Verdict {
	const isHandoff = (name: string) => variant.handoffTools.includes(name);
	const perRound = rounds.map((r) => r.calls.filter((x) => isHandoff(x.name)).length);
	const first = perRound.findIndex((n) => n > 0);
	const names = rounds.flatMap((r) => r.calls.map((x) => x.name));
	const handedOff = first >= 0;
	const asked = names.some((n) => variant.askTools.includes(n));
	const asExpected = handedOff === (c.expect === "hand-off");
	return {
		expect: c.expect,
		handedOff,
		atRound: handedOff ? first + 1 : null,
		firstRoundCount: handedOff ? (perRound[first] ?? 0) : 0,
		total: perRound.reduce((a, b) => a + b, 0),
		tools: [...new Set(names)],
		asked,
		// A question is a miss either way, unless the case allows it. Handing off where the chat
		// should have kept the work stays a miss, asked or not.
		hit: asked ? c.mayAsk === true && !(handedOff && c.expect === "stay") : asExpected,
	};
}

/**
 * Whether a call claims to continue a sub-chat, which no eval chat has; undefined for a tool that
 * cannot. `args` is the whole text, or what an older record kept of it: cut text is no longer JSON,
 * and shows the argument only if it came early enough.
 */
export function followUp(name: string, args: string, variant: Variant): boolean | undefined {
	const arg = variant.followUpArgs?.[name];
	if (!arg) return undefined;
	try {
		const parsed = JSON.parse(args) as Record<string, unknown> | null;
		const id = parsed?.[arg];
		return typeof id === "string" && id !== "";
	} catch {
		// A quote inside another argument's text is escaped, so it does not match.
		return new RegExp(`"${arg}"\\s*:\\s*"[^"]`).test(args);
	}
}

/**
 * Why a run says nothing of the model's choice, so that no hit rate counts it: its reply was cut
 * off by the token limit before any tool call, or, on a stay case, it used up its rounds. On a
 * hand-off case, using up the rounds without handing off is a miss. Read from the stored `finish`
 * too, as older records call a cut-off reply an answer. An errored run is left out by the caller.
 */
export function unscored(
	run: { end: string; finish: string },
	expect: Expect
): "truncated" | "limit" | null {
	if (run.end === "limit") return expect === "stay" ? "limit" : null;
	if (run.end === "truncated" || (run.end === "answer" && run.finish === "length")) {
		return "truncated";
	}
	return null;
}

export interface Rate {
	hits: number;
	runs: number;
}

/** Hit rates by what was expected: the two must be read side by side. */
export function tally(verdicts: Verdict[]): Record<Expect, Rate> {
	const out: Record<Expect, Rate> = {
		"hand-off": { hits: 0, runs: 0 },
		stay: { hits: 0, runs: 0 },
	};
	for (const v of verdicts) {
		out[v.expect].runs++;
		if (v.hit) out[v.expect].hits++;
	}
	return out;
}
