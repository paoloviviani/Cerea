import { zipSync, strToU8 } from "fflate";
import type { OfficeKind } from "./ooxml";

const MAIN: Record<OfficeKind, string> = {
	docx: "word/document.xml",
	xlsx: "xl/workbook.xml",
	pptx: "ppt/presentation.xml",
};

/** A minimal Office Open XML package for tests: `text` is the content, `stamp` a volatile date. */
export function makeOffice(
	kind: OfficeKind,
	text: string,
	options: { stamp?: string; extra?: Record<string, Uint8Array> } = {}
): Buffer {
	return Buffer.from(
		zipSync({
			"[Content_Types].xml": strToU8("<Types/>"),
			[MAIN[kind]]: strToU8(`<doc>${text}</doc>`),
			"docProps/core.xml": strToU8(`<core>${options.stamp ?? "2026-01-01"}</core>`),
			"docProps/app.xml": strToU8(`<app>${options.stamp ?? "2026-01-01"}</app>`),
			...(options.extra ?? {}),
		})
	);
}
