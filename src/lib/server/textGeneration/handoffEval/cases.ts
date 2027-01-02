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
 * off by the token limit before any tool call, or it used up its rounds. Read from the stored
 * `finish` too, as older records call a cut-off reply an answer.
 */
export function unscored(run: { end: string; finish: string }): "truncated" | "limit" | null {
	if (run.end === "limit") return "limit";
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
