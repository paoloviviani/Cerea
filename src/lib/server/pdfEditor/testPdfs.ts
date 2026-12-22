/** PDFs for the PDF viewer save tests: a plain one, one pdf.js has written on, a signed and two encrypted ones. */

const escapePdf = (text: string) => text.replace(/[\\()]/g, "\\$&");

/** A one-page PDF with `objects` appended to its catalog, page tree and page. */
function build(
	text: string,
	catalog = "",
	extra: string[] = []
): { bytes: Buffer; source: string } {
	const stream = `BT /F1 14 Tf 72 700 Td (${escapePdf(text)}) Tj ET`;
	const objects = [
		`<< /Type /Catalog /Pages 2 0 R ${catalog}>>`,
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
		`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
		...extra,
	];
	let out = "%PDF-1.7\n";
	const offsets: number[] = [];
	objects.forEach((body, i) => {
		offsets.push(out.length);
		out += `${i + 1} 0 obj\n${body}\nendobj\n`;
	});
	const xref = out.length;
	out +=
		`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
		offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("") +
		`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return { bytes: Buffer.from(out, "latin1"), source: out };
}

export const plainPdf = (text = "The quick brown fox jumps over the lazy dog") => build(text).bytes;

/** A signature field with a signature in it; `announced` false leaves out the form's SigFlags. */
export function signedPdf(announced = true): Buffer {
	const field =
		"<< /FT /Sig /T (Signature1) /V 7 0 R /Type /Annot /Subtype /Widget /Rect [0 0 0 0] >>";
	const value =
		"<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached " +
		`/Contents <${"00".repeat(32)}> /ByteRange [0 0000000100 0000000200 0000000050] >>`;
	const catalog = `/AcroForm << /Fields [6 0 R] ${announced ? "/SigFlags 3 " : ""}>> `;
	return build("Signed", catalog, [field, value]).bytes;
}

/** A form with a signature field nobody has signed yet: it may be edited. */
export function emptySignatureFieldPdf(): Buffer {
	const field =
		"<< /FT /Sig /T (Signature1) /Type /Annot /Subtype /Widget /Rect [72 100 272 140] >>";
	const catalog = "/AcroForm << /Fields [6 0 R] /SigFlags 3 >> ";
	return build("Unsigned", catalog, [field]).bytes;
}

/** What `annotationStorage` + `saveDocument` of pdf.js, the viewer's own writer, makes of a file. */
export async function annotatedPdf(
	bytes: Buffer,
	note: string,
	rect = [72, 600, 300, 620]
): Promise<Buffer> {
	const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
	const task = pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0 });
	try {
		const doc = await task.promise;
		doc.annotationStorage.setValue("pdfjs_internal_editor_0", {
			annotationType: pdfjs.AnnotationEditorType.FREETEXT,
			color: [0, 0, 0],
			fontSize: 12,
			value: note,
			pageIndex: 0,
			rect,
			rotation: 0,
		});
		return Buffer.from(await doc.saveDocument());
	} finally {
		await task.destroy();
	}
}

// Made with pypdf (RC4-128): opens without a password (an owner password only), and needs one.
export const ownerEncryptedPdf = () => Buffer.from(OWNER_ENCRYPTED, "base64");
export const userEncryptedPdf = () => Buffer.from(USER_ENCRYPTED, "base64");

const OWNER_ENCRYPTED =
	"JVBERi0xLjMKJeLjz9MKMSAwIG9iago8PAovVHlwZSAvQ2F0YWxvZwovUGFnZXMgMiAwIFIKPj4KZW5kb2JqCjIgMC" +
	"BvYmoKPDwKL1R5cGUgL1BhZ2VzCi9LaWRzIFsgMyAwIFIgXQovQ291bnQgMQo+PgplbmRvYmoKMyAwIG9iago8PAov" +
	"VHlwZSAvUGFnZQovUGFyZW50IDIgMCBSCi9NZWRpYUJveCBbIDAgMCA2MTIgNzkyIF0KL1Jlc291cmNlcyA8PAovRm" +
	"9udCA8PAovRjEgNCAwIFIKPj4KPj4KL0NvbnRlbnRzIDUgMCBSCj4+CmVuZG9iago0IDAgb2JqCjw8Ci9UeXBlIC9G" +
	"b250Ci9TdWJ0eXBlIC9UeXBlMQovQmFzZUZvbnQgL0hlbHZldGljYQo+PgplbmRvYmoKNSAwIG9iago8PAovTGVuZ3" +
	"RoIDExNAo+PgpzdHJlYW0K6EpxkRh9iwXFJFuBl4T1cZ8uBDY009PkkkhHh0pZGwxkx0rNmcpxa48kq+sVX+57FSnJ" +
	"axBC7CHC8sy+bgzvZIc2vhdbbOzC/wCtU2zW0myoQLEjANyUsL9IlDtzFUZ8V1+1oc8SEkTdAEHnvb5uBy+ICmVuZH" +
	"N0cmVhbQplbmRvYmoKNiAwIG9iago8PAovViAyCi9SIDMKL0xlbmd0aCAxMjgKL1AgNDI5NDk2NzI5MgovRmlsdGVy" +
	"IC9TdGFuZGFyZAovTyA8NzdiOGZiMDk4MDIyZDNhYjM0MjM3ZWE1NjQzYzA4NzEwZWE1MTIzZmM1Zjg4YmY5OTNhNj" +
	"hjY2E1ZjEyYjQwZj4KL1UgPDlmMDExMmE4MzUxNTRmYzNmYTE2YmYzZTdlZjc5ZjcyMjhiZjRlNWU0ZTc1OGE0MTY0" +
	"MDA0ZTU2ZmZmYTAxMDg+Cj4+CmVuZG9iagp4cmVmCjAgNwowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAwMDAwMTUgMD" +
	"AwMDAgbiAKMDAwMDAwMDA2NCAwMDAwMCBuIAowMDAwMDAwMTIzIDAwMDAwIG4gCjAwMDAwMDAyNTEgMDAwMDAgbiAK" +
	"MDAwMDAwMDMyMSAwMDAwMCBuIAowMDAwMDAwNDg2IDAwMDAwIG4gCnRyYWlsZXIKPDwKL1NpemUgNwovUm9vdCAxID" +
	"AgUgovSUQgWyA8NjQ2MjY2NjE2MTM5NjQ2NDMxMzc2MzMzMzAzOTMwNjIzNjM0NjMzODMwMzQzMDM0NjQzNzY0NjI2" +
	"MTM3MzQzND4gPDY0NjI2NjYxNjEzOTY0NjQzMTM3NjMzMzMwMzkzMDYyMzYzNDYzMzgzMDM0MzAzNDY0Mzc2NDYyNj" +
	"EzNzM0MzQ+IF0KL0VuY3J5cHQgNiAwIFIKPj4Kc3RhcnR4cmVmCjcwMQolJUVPRgo=";

const USER_ENCRYPTED =
	"JVBERi0xLjMKJeLjz9MKMSAwIG9iago8PAovVHlwZSAvQ2F0YWxvZwovUGFnZXMgMiAwIFIKPj4KZW5kb2JqCjIgMC" +
	"BvYmoKPDwKL1R5cGUgL1BhZ2VzCi9LaWRzIFsgMyAwIFIgXQovQ291bnQgMQo+PgplbmRvYmoKMyAwIG9iago8PAov" +
	"VHlwZSAvUGFnZQovUGFyZW50IDIgMCBSCi9NZWRpYUJveCBbIDAgMCA2MTIgNzkyIF0KL1Jlc291cmNlcyA8PAovRm" +
	"9udCA8PAovRjEgNCAwIFIKPj4KPj4KL0NvbnRlbnRzIDUgMCBSCj4+CmVuZG9iago0IDAgb2JqCjw8Ci9UeXBlIC9G" +
	"b250Ci9TdWJ0eXBlIC9UeXBlMQovQmFzZUZvbnQgL0hlbHZldGljYQo+PgplbmRvYmoKNSAwIG9iago8PAovTGVuZ3" +
	"RoIDExNAo+PgpzdHJlYW0K0cLoierWhh0y/ZOWOSTzPPftO3FsCqMTNzaC8ZA/Wf1i4afAGNNWKLOE2TNTDPcN01is" +
	"xSfzglGCi2nYxdf+p6yEoZK8xi5qEbx54WKKgynWFVIvOJ3u755oGDNNIqDacgVKXIx87M0lqnKn2KNP6KclCmVuZH" +
	"N0cmVhbQplbmRvYmoKNiAwIG9iago8PAovViAyCi9SIDMKL0xlbmd0aCAxMjgKL1AgNDI5NDk2NzI5MgovRmlsdGVy" +
	"IC9TdGFuZGFyZAovTyA8MmM2MmQ2MjVhYjIzNzE1NTFlN2Q3ZTg2MTE4NzZkNzk2ZWRkZWQ3MzE0OTg5YjU3YmMxY2" +
	"Y1NWMwNWMxZjI3OT4KL1UgPGExYTg1ODRhMzM4NDYxOTg1YjVmZTdjNmVmODNjM2Q4MjhiZjRlNWU0ZTc1OGE0MTY0" +
	"MDA0ZTU2ZmZmYTAxMDg+Cj4+CmVuZG9iagp4cmVmCjAgNwowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAwMDAwMTUgMD" +
	"AwMDAgbiAKMDAwMDAwMDA2NCAwMDAwMCBuIAowMDAwMDAwMTIzIDAwMDAwIG4gCjAwMDAwMDAyNTEgMDAwMDAgbiAK" +
	"MDAwMDAwMDMyMSAwMDAwMCBuIAowMDAwMDAwNDg2IDAwMDAwIG4gCnRyYWlsZXIKPDwKL1NpemUgNwovUm9vdCAxID" +
	"AgUgovSUQgWyA8NjQ2MjY2NjE2MTM5NjQ2NDMxMzc2MzMzMzAzOTMwNjIzNjM0NjMzODMwMzQzMDM0NjQzNzY0NjI2" +
	"MTM3MzQzND4gPDY0NjI2NjYxNjEzOTY0NjQzMTM3NjMzMzMwMzkzMDYyMzYzNDYzMzgzMDM0MzAzNDY0Mzc2NDYyNj" +
	"EzNzM0MzQ+IF0KL0VuY3J5cHQgNiAwIFIKPj4Kc3RhcnR4cmVmCjcwMQolJUVPRgo=";
