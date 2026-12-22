import { m } from "#lib/paraglide/messages.js";

/** The texts of pdf.js's editor elements, by their `data-l10n-id`: its own translator speaks English only. */
export function editorLabel(id: string, args: Record<string, unknown>): string | undefined {
	switch (id) {
		case "pdfjs-editor-highlight-editor":
			return m["chat.pdf.edit.item_highlight"]();
		case "pdfjs-editor-ink-editor":
			return m["chat.pdf.edit.item_drawing"]();
		case "pdfjs-editor-stamp-editor":
			return m["chat.pdf.edit.item_image"]();
		case "pdfjs-editor-signature-editor1":
			return m["chat.pdf.edit.item_signature"]({ description: String(args.description ?? "") });
		case "pdfjs-free-text2":
			return m["chat.pdf.edit.text_placeholder"]();
		case "pdfjs-editor-remove-highlight-button":
			return m["chat.pdf.edit.remove_highlight"]();
		case "pdfjs-editor-remove-freetext-button":
			return m["chat.pdf.edit.remove_text"]();
		case "pdfjs-editor-remove-ink-button":
			return m["chat.pdf.edit.remove_drawing"]();
		case "pdfjs-editor-remove-stamp-button":
			return m["chat.pdf.edit.remove_image"]();
		case "pdfjs-editor-remove-signature-button":
			return m["chat.pdf.edit.remove_signature"]();
		case "pdfjs-editor-colorpicker-button":
		case "pdfjs-editor-colorpicker-dropdown":
			return m["chat.pdf.edit.highlight_color"]();
		case "pdfjs-editor-colorpicker-yellow":
			return m["chat.pdf.edit.color_yellow"]();
		case "pdfjs-editor-colorpicker-green":
			return m["chat.pdf.edit.color_green"]();
		case "pdfjs-editor-colorpicker-blue":
			return m["chat.pdf.edit.color_blue"]();
		case "pdfjs-editor-colorpicker-pink":
			return m["chat.pdf.edit.color_pink"]();
		case "pdfjs-editor-colorpicker-red":
			return m["chat.pdf.edit.color_red"]();
		case "pdfjs-editor-color-picker-free-text-input":
		case "pdfjs-editor-color-picker-ink-input":
			return m["chat.pdf.edit.color"]();
		case "pdfjs-show-comment-button":
			return m["chat.pdf.edit.show_comment"]();
		case "pdfjs-editor-add-comment-button":
			return m["chat.pdf.edit.add_comment"]();
		case "pdfjs-editor-alt-text-button":
		case "pdfjs-editor-alt-text-button-label":
		case "pdfjs-editor-alt-text-edit-button":
			return m["chat.pdf.edit.alt_button"]();
		case "pdfjs-editor-resizer-top-left":
			return m["chat.pdf.edit.resize_top_left"]();
		case "pdfjs-editor-resizer-top-middle":
			return m["chat.pdf.edit.resize_top_middle"]();
		case "pdfjs-editor-resizer-top-right":
			return m["chat.pdf.edit.resize_top_right"]();
		case "pdfjs-editor-resizer-middle-right":
			return m["chat.pdf.edit.resize_middle_right"]();
		case "pdfjs-editor-resizer-bottom-right":
			return m["chat.pdf.edit.resize_bottom_right"]();
		case "pdfjs-editor-resizer-bottom-middle":
			return m["chat.pdf.edit.resize_bottom_middle"]();
		case "pdfjs-editor-resizer-bottom-left":
			return m["chat.pdf.edit.resize_bottom_left"]();
		case "pdfjs-editor-resizer-middle-left":
			return m["chat.pdf.edit.resize_middle_left"]();
		case "pdfjs-editor-highlight-added-alert":
			return m["chat.pdf.edit.added_highlight"]();
		case "pdfjs-editor-freetext-added-alert":
			return m["chat.pdf.edit.added_text"]();
		case "pdfjs-editor-ink-added-alert":
			return m["chat.pdf.edit.added_drawing"]();
		case "pdfjs-editor-stamp-added-alert":
			return m["chat.pdf.edit.added_image"]();
		case "pdfjs-editor-signature-added-alert":
			return m["chat.pdf.edit.added_signature"]();
		default:
			return undefined;
	}
}
