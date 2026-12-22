/** What a test PDF may carry besides its page numbers. Pages are numbered from 1. */
export interface MinimalPdfExtras {
	/** A second, small line of text on a page (ASCII without parentheses). */
	text?: Record<number, string>;
	/**
	 * Links on page 1, stacked from the bottom: each is 250 x 20 points. `action` is a raw
	 * PDF action dictionary's body, or `page` jumps inside the document.
	 */
	links?: ({ action: string } | { page: number })[];
	/** Top-level outline (table of contents) entries. */
	outline?: { title: string; page: number }[];
	/** A filled text field on page 1, with no appearance stream of its own. */
	field?: string;
	/** A note annotation on page 1, written on 2 March 2026. */
	note?: string;
	/** The note's icon name, as written in the file (`#2F` for a slash). */
	noteName?: string;
	/** A note on this page whose popup the file says is open. */
	openNote?: number;
	/**
	 * A RichMedia annotation on page 1 whose embedded file is an HLS playlist
	 * (`audio/mpegurl`) naming this address.
	 */
	media?: string;
}

/**
 * A valid one-or-more-page PDF built in memory (each page says its number),
 * for tests that need real bytes for pdf.js to draw.
 */
export function minimalPdf(pages = 1, extras: MinimalPdfExtras = {}): Uint8Array {
	const { links = [], outline = [], field, note, noteName = "Note", text = {} } = extras;
	const { openNote, media } = extras;
	const pageObject = (n: number) => 4 + (n - 1) * 2;
	const objects: string[] = [];
	objects.push(""); // the catalog, filled in last
	const kids = Array.from({ length: pages }, (_, i) => `${pageObject(i + 1)} 0 R`).join(" ");
	objects.push(`<< /Type /Pages /Kids [${kids}] /Count ${pages} >>`);
	objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
	const annotations: string[] = [];
	const firstAnnotation = 4 + pages * 2;
	links.forEach((link, i) => {
		const rect = `[20 ${10 + i * 25} 270 ${30 + i * 25}]`;
		const target =
			"page" in link
				? `/Dest [${pageObject(link.page)} 0 R /XYZ 0 200 0]`
				: `/A << ${link.action} >>`;
		annotations.push(`<< /Type /Annot /Subtype /Link /Rect ${rect} /Border [0 0 0] ${target} >>`);
	});
	if (field !== undefined) {
		annotations.push(
			`<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /V (${field}) /DA (/F1 12 Tf 0 g) /Rect [40 90 260 115] /P ${pageObject(1)} 0 R >>`
		);
	}
	if (note !== undefined) {
		annotations.push(
			`<< /Type /Annot /Subtype /Text /Name /${noteName} /Contents (${note}) /M (D:20260302120000Z) /Rect [260 160 280 180] >>`
		);
	}
	// Each page's annotations, and the other objects they refer to, by object number.
	const onPage: Record<number, number[]> = { 1: annotations.map((_, i) => firstAnnotation + i) };
	const add = (body: string) => firstAnnotation + annotations.push(body) - 1;
	if (openNote !== undefined) {
		const own = firstAnnotation + annotations.length;
		add(
			`<< /Type /Annot /Subtype /Text /Contents (Open note) /Rect [20 160 40 180] /Popup ${own + 1} 0 R >>`
		);
		add(`<< /Type /Annot /Subtype /Popup /Parent ${own} 0 R /Open true /Rect [50 100 200 180] >>`);
		(onPage[openNote] ??= []).push(own, own + 1);
	}
	if (media !== undefined) {
		const playlist = `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\n${media}\n#EXT-X-ENDLIST`;
		const file = add(
			`<< /Type /EmbeddedFile /Subtype /audio#2Fmpegurl /Length ${playlist.length} >>\nstream\n${playlist}\nendstream`
		);
		const spec = add(`<< /Type /Filespec /F (a.m3u8) /UF (a.m3u8) /EF << /F ${file} 0 R >> >>`);
		onPage[1].push(
			add(
				`<< /Type /Annot /Subtype /RichMedia /Rect [40 30 260 110] /RichMediaContent << /Configurations [<< /Instances [<< /Asset ${spec} 0 R >>] >>] >> >>`
			)
		);
	}
	for (let n = 1; n <= pages; n++) {
		let content = `BT /F1 36 Tf 40 140 Td (Page ${n}) Tj ET`;
		if (text[n]) content += ` BT /F1 12 Tf 40 120 Td (${text[n]}) Tj ET`;
		const refs = (onPage[n] ?? []).map((number) => `${number} 0 R`).join(" ");
		const own = refs ? ` /Annots [${refs}]` : "";
		objects.push(
			`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageObject(n) + 1} 0 R${own} >>`
		);
		objects.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
	}
	objects.push(...annotations);
	const root = objects.length + 1;
	if (outline.length > 0) {
		objects.push(
			`<< /Type /Outlines /First ${root + 1} 0 R /Last ${root + outline.length} 0 R /Count ${outline.length} >>`
		);
		outline.forEach(({ title, page }, i) => {
			const prev = i > 0 ? ` /Prev ${root + i} 0 R` : "";
			const next = i < outline.length - 1 ? ` /Next ${root + i + 2} 0 R` : "";
			objects.push(
				`<< /Title (${title}) /Parent ${root} 0 R /Dest [${pageObject(page)} 0 R /XYZ 0 200 0]${prev}${next} >>`
			);
		});
	}
	const form =
		field !== undefined
			? ` /AcroForm << /Fields [${firstAnnotation + links.length} 0 R] /DR << /Font << /F1 3 0 R >> >> >>`
			: "";
	objects[0] = `<< /Type /Catalog /Pages 2 0 R${outline.length > 0 ? ` /Outlines ${root} 0 R` : ""}${form} >>`;
	let out = "%PDF-1.4\n";
	const offsets: number[] = [];
	objects.forEach((body, i) => {
		offsets.push(out.length);
		out += `${i + 1} 0 obj\n${body}\nendobj\n`;
	});
	const xref = out.length;
	out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	for (const offset of offsets) out += `${String(offset).padStart(10, "0")} 00000 n \n`;
	out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return new TextEncoder().encode(out);
}

export function minimalPdfDataUrl(pages = 1): string {
	let binary = "";
	for (const byte of minimalPdf(pages)) binary += String.fromCharCode(byte);
	return `data:application/pdf;base64,${btoa(binary)}`;
}
