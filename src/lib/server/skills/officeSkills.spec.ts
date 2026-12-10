/**
 * The Office and PDF skills carry exactly one rule (ADR 0103): when the doc_*
 * tools are offered they are the ONLY way to create or edit a document, and the
 * in-sandbox method lives in a labelled fallback section that nothing above it
 * mentions. A skill that tells a model both ways is a skill that gets Python
 * written for documents the tools could have made, so the wording is pinned.
 */
import { describe, expect, it } from "vitest";
import { listBuiltinSkills } from "./builtinSkills";

const OFFICE = ["word", "excel", "powerpoint", "pdf"] as const;
const FALLBACK = "## Fallback: only when the doc_* tools are not available";
/** PowerPoint alone has a second case: the person's explicit custom-design request. */
const PPTX_FALLBACK = "## Fallback: when the doc_* tools are not available, or for a custom design";
const FANCY = "Fancy decks: one call";
const fallbackOf = (name: string) => (name === "powerpoint" ? PPTX_FALLBACK : FALLBACK);
/** Names that mean "write Python for the document": only the fallback may use them. */
const SANDBOX_WAYS =
	/micropip|load_skill_file|execute_code|python-docx|python-pptx|openpyxl|reportlab|pypdf|xlsx_patch|docx_edit|docx_tables|docx_verify|pptx_edit|pptx_slides|pptx_verify|generate\.py|validate\.py|edit\.py|import docx|import openpyxl|DataFrame\.to_excel/;

function skill(name: string) {
	const found = listBuiltinSkills().find((s) => s.name === name);
	if (!found) throw new Error(`no built-in skill ${name}`);
	return found;
}

function parts(name: string) {
	const content = skill(name).content;
	const at = content.indexOf(fallbackOf(name));
	return {
		content,
		at,
		toolsFirst: at < 0 ? content : content.slice(0, at),
		fallback: at < 0 ? "" : content.slice(at),
	};
}

/** The text of one `## ` section. */
function section(content: string, heading: string): string {
	const start = content.indexOf(`\n## ${heading}\n`);
	if (start < 0) throw new Error(`no section ${heading}`);
	const next = content.indexOf("\n## ", start + 1);
	return content.slice(start, next < 0 ? undefined : next);
}

describe.each(OFFICE)("the %s skill", (name) => {
	it("states the one rule first: the doc_* tools are the ONLY way when they are offered", () => {
		const { toolsFirst } = parts(name);
		const rule = section(toolsFirst, "One rule");
		expect(rule).toMatch(/When `doc_create` is in your tool list/);
		expect(rule).toContain("ONLY way");
		expect(rule).toMatch(/Do not\s+write Python/);
		expect(rule).toMatch(/do not\s+mix the two ways|do not make a Word file only to convert/);
		expect(rule).toMatch(/jump to the last\s+section,\s+"Fallback"/);
		// the rule comes before any other guidance
		const headings = toolsFirst.match(/^## .+$/gm) ?? [];
		expect(headings[0]).toBe("## One rule");
	});

	it("has exactly one fallback section, labelled, and it is the last", () => {
		const { content, fallback } = parts(name);
		const heading = fallbackOf(name);
		expect(content.split(heading)).toHaveLength(2);
		expect(fallback.startsWith(heading)).toBe(true);
		expect(fallback).toContain("Read this section only if `doc_create` is NOT in your tool list");
		expect(fallback).toMatch(/must not be mixed with the\s+tools/);
		// nothing after the fallback heading is a second-level section of its own
		expect(fallback.slice(FALLBACK.length)).not.toMatch(/^## /m);
	});

	it("names no way of writing documents in Python outside the fallback, except to forbid it", () => {
		const { toolsFirst } = parts(name);
		const withoutRule = toolsFirst.replace(section(toolsFirst, "One rule"), "");
		// the frontmatter description is read in skill lists: it must not advertise a library either
		const description = skill(name).description;
		expect(description, "description").not.toMatch(SANDBOX_WAYS);
		expect(description).toMatch(/doc_|tool/);
		const hits = withoutRule.match(new RegExp(SANDBOX_WAYS.source, "g")) ?? [];
		expect(hits, `${name}: sandbox ways named above the fallback`).toEqual([]);
	});

	it("keeps the fallback's helper scripts bundled, so deployments without the service still work", () => {
		const { fallback } = parts(name);
		expect(fallback.length).toBeGreaterThan(800);
		expect(fallback).toMatch(/micropip|load_skill_file|reportlab/);
	});

	it("never tells the model to choose between the two ways", () => {
		const { content } = parts(name);
		expect(content).not.toMatch(/First choice/i);
		expect(content).not.toMatch(/or the helpers above/);
		expect(content).not.toMatch(/use the helpers below/);
	});
});

describe("the powerpoint fancy-deck flow and hand-drawn exception", () => {
	it("a fancy request needs no question and no sandbox: one doc_create call with theme.design", () => {
		const { toolsFirst } = parts("powerpoint");
		const rule = section(toolsFirst, "One rule");
		expect(rule).toContain("ONLY way");
		expect(rule).toMatch(/Fancy decks need no question/);
		expect(rule).toMatch(/call `doc_create` with\s+`theme.design`/);
		expect(rule).toMatch(/Never ask which way/);
		expect(rule).not.toMatch(/make_template|sandbox makes/);
		// the old question between "clean" and "custom" is gone
		expect(toolsFirst).not.toMatch(/clean deck in\s+standard layouts/);
		expect(toolsFirst).not.toMatch(/When it is unclear which the person wants/);
	});

	it("hand-drawn slides only when a template cannot hold the design, and then the user is asked first", () => {
		const { toolsFirst } = parts("powerpoint");
		const rule = section(toolsFirst, "One rule");
		expect(rule).toMatch(/only when the design truly cannot be a template/);
		expect(rule).toMatch(/explicitly asks for free-form, hand-drawn/);
		expect(rule).toMatch(/\*\*ask one short question first\*\*/);
		expect(rule).toContain("`ask_user_question`");
		expect(rule).toMatch(/not in your tool list/);
		expect(rule).toContain("This design can't be a reusable");
		expect(rule).toMatch(/harder to edit and new slides won't match/);
		expect(rule).toMatch(/Build\s+by hand only on a yes/);
		expect(rule).toMatch(/never mix the two ways/);
		expect(rule).toMatch(/\bdoc_edit\b/);
	});

	it("the fancy section is one doc_create call: the design, the layouts, the template only on request", () => {
		const { toolsFirst } = parts("powerpoint");
		const fancy = section(toolsFirst, FANCY);
		expect(fancy).toContain("`theme.design`");
		for (const layout of ["Title Slide", "Section Header", "Two Content", "Big Number"]) {
			expect(fancy).toContain(layout);
		}
		for (const key of ["mode", "accents", "fonts", "background", "motifs"]) {
			expect(fancy).toContain(`\`${key}\``);
		}
		expect(fancy).toMatch(/new\s+slides added in PowerPoint match/);
		expect(fancy).toContain("`theme.save_template: true`");
		expect(fancy).toMatch(/alternatives, never both/);
		expect(fancy).toMatch(/Say nothing\s+about how the look was built/);
		// no sandbox path, no bundled helper, anywhere above the fallback
		expect(toolsFirst).not.toMatch(/make_template/);
		expect(toolsFirst).not.toMatch(/\/mnt\/output\/\S*template/);
	});

	it("the bundled template helper is gone (it lives in the documents service now)", () => {
		const { fallback } = parts("powerpoint");
		expect(fallback).not.toMatch(/make_template/);
	});

	it("building on a user's deck means the template or doc_edit, never a re-creation", () => {
		const text = section(parts("powerpoint").toolsFirst, "Building on the person's deck");
		expect(text).toMatch(/Never re-create it from scratch/);
		expect(text).toContain("`theme.template`");
		expect(text).toContain("`doc_edit`");
		expect(text).toMatch(/by their own names/);
	});

	it("deck titles: every content slide has its own, the deck-level title is the file's", () => {
		const { toolsFirst } = parts("powerpoint");
		expect(toolsFirst).toMatch(/deck-level `title` only names the file/);
	});

	it("the fallback names both cases and carries the design guidance", () => {
		const { fallback } = parts("powerpoint");
		expect(fallback).toMatch(/or the hand-drawn exception in "One rule"\s+applies/);
		expect(fallback).toContain("16:9");
		expect(fallback).toContain("validate.py");
		expect(fallback).toMatch(/at least 14 pt/);
		expect(fallback).toContain("/mnt/output/");
	});

	it("the other three skills keep the strict rule, with no exception", () => {
		for (const name of ["word", "excel", "pdf"]) {
			const { content, toolsFirst } = parts(name);
			expect(section(toolsFirst, "One rule"), name).not.toContain("explicitly asks");
			expect(content, name).toContain(FALLBACK);
		}
	});
});

describe("the pdf-tools skill and PDF forms", () => {
	const FORMS_FALLBACK = "## Fallback: forms in the sandbox without the document tools";
	const content = skill("pdf-tools").content;
	const at = content.indexOf(FORMS_FALLBACK);
	const toolsFirst = content.slice(0, at);
	const fallback = content.slice(at);
	/** The helper's form functions and what they return: only the fallback may name them. */
	const HELPER_FORMS = /form_fields|fill_form\(|pdf_tools\.fill_form|PdfFormError/;

	it("states one rule for forms first: doc_outline and doc_edit when they are offered", () => {
		expect(at).toBeGreaterThan(0);
		expect(content.split(FORMS_FALLBACK)).toHaveLength(2);
		const rule = section(toolsFirst, "One rule for forms");
		expect(rule).toMatch(
			/When `doc_edit` is in your tool list, form fields are filled ONLY with\s+`fill_form`, and text on a PDF is placed with `place_text`/
		);
		expect(rule).toMatch(/The sandbox is only\s+the overlay fallback in step 7/);
		expect(rule).toMatch(/do not use the\s+helper's `form_fields` or `fill_form` below/);
		expect(rule).not.toMatch(/Do not fill a form in the sandbox/);
		expect(rule).toMatch(
			/jump to the last section, "Fallback: forms in the sandbox without the\s+document tools"/
		);
		const headings = toolsFirst.match(/^## .+$/gm) ?? [];
		expect(headings[0]).toBe("## One rule for forms");
	});

	it("tells the model to list the fields first, ask about anything ambiguous and report what was filled", () => {
		const rule = section(toolsFirst, "One rule for forms");
		expect(rule).toMatch(/Always call it first/);
		expect(rule).toMatch(/never\s+guess a field name/);
		expect(rule).toMatch(/ambiguous[^]*ask the user/);
		expect(rule).toMatch(/Report what was filled/);
		expect(rule).toMatch(/not_taken/);
		expect(rule).toMatch(/\*\*XFA\*\*/);
		expect(rule).toMatch(/\*\*no\s+form fields\*\*/);
		expect(rule).toMatch(/\*\*signed\*\*[^]*invalidate the digital signature/);
		expect(rule).toMatch(/required_missing/);
	});

	it("names the helper's form functions only in the fallback, which is the last section", () => {
		expect(toolsFirst.replace(section(toolsFirst, "One rule for forms"), "")).not.toMatch(
			HELPER_FORMS
		);
		expect(fallback.slice(FORMS_FALLBACK.length)).not.toMatch(/^## /m);
		expect(fallback).toContain("Read this section only if `doc_edit` is NOT in your tool list");
		expect(fallback).toMatch(/must not be mixed with the\s+tools/);
		expect(fallback).toMatch(HELPER_FORMS);
		expect(fallback).toMatch(/XFA/);
	});

	it("uses the users, not the people", () => {
		expect(content).not.toMatch(/\bpeople\b/i);
	});
});

describe("a PDF form with no fields", () => {
	const tools = skill("pdf-tools").content;
	it("is written on with place_text next to the labels, and the sandbox route is only the fallback", () => {
		expect(tools).toContain("**no form fields**");
		expect(tools).toContain("`place_text({items: [{page, x, y, text, size?, font?}]})`");
		expect(tools).toMatch(/put each\s+value next to its label/);
		expect(tools).toMatch(/\*\*check with `look_doc`\*\*/);
		expect(tools).toMatch(/doc tools first, the sandbox only for what they cannot do/);
		expect(tools).toMatch(
			/`fill_form` and `place_text` \(with `along` or\s+`rotate`\) are always the first choice/
		);
		expect(tools).toMatch(/save it as `\/mnt\/output\/<the same name>`/);
		expect(tools).toMatch(/it becomes the next version/);
		expect(tools).toMatch(/for what the tools cannot do, is separate and allowed/);
		expect(tools).toContain('"individual" or "company"');
		expect(tools).not.toMatch(/titolare|socio/);
		expect(tools).toMatch(/\*\*Never in the sandbox:\*\* a signed PDF/);
		expect(tools).toMatch(
			/filling real form fields by drawing over\s+them, rebuilding the form, or flattening unasked/
		);
	});
	it("maps fields by label and position, never flattens unasked, checks with look_doc", () => {
		expect(tools).toMatch(/by label and position, never by the order of the names/);
		expect(tools).toMatch(/\*\*Never flatten unless the user asks for it\.\*\*/);
		expect(tools).toContain("<name>-flattened.pdf");
		expect(tools).toMatch(/\*\*After filling, look at the page with `look_doc`\*\*/);
	});

	it("writes on a scan along its rules and never estimates positions by eye", () => {
		expect(tools).toMatch(/never estimate positions by eye from `look_doc`/);
		expect(tools).toContain("`skew_deg`");
		expect(tools).toContain("`along: [x1, y1, x2, y2]`");
		expect(tools).toContain("`region: {x, y, width, height}`");
		expect(tools).toMatch(/The sandbox is only\s+the overlay fallback/);
		expect(tools).not.toMatch(/\bpeople\b/i);
	});

	it("fills one consistent case with test data and says which branch stayed empty", () => {
		expect(tools).toMatch(/\*\*one consistent case\*\*/);
		expect(tools).toMatch(/say which branch you left empty/);
		expect(tools).not.toMatch(/\bpeople\b/i);
	});

	it("says the values are vector text, Preview's blur is a viewer quirk, and a flattened copy is the offer", () => {
		expect(tools).toMatch(/vector text\*\* \(Helvetica\), not an image: the file itself is sharp/);
		expect(tools).toMatch(
			/\*\*Preview\*\* shows filled fields soft until the field is clicked[^]*a viewer quirk, not the file/
		);
		expect(tools).toMatch(
			/must look the same everywhere, offer the flattened copy; flatten\s+only when the user takes the offer/
		);
	});

	it("corrects misplaced text by going back to the earlier version, and knows rotated and cropped pages", () => {
		expect(tools).toMatch(/`version` set to the version before the placement/);
		expect(tools).toMatch(/`file_versions` in\s+`doc_outline`/);
		expect(tools).toMatch(/on a \*\*rotated\*\* page/);
		expect(tools).toMatch(/`origin_x`, `origin_y`/);
	});
	it("never rebuilds an official form as a substitute", () => {
		expect(tools).toMatch(/\*\*Never rebuild an official or third-party form as a substitute\*\*/);
		expect(tools).toMatch(/restore the earlier\s+version/);
		expect(tools).toMatch(/ask the user to attach the original again/);
	});
	it("is no longer an exception to the tools-only rule in the pdf skill", () => {
		expect(skill("pdf").content).not.toContain("One exception, for an existing PDF");
		expect(skill("pdf").content).toContain("`doc_edit place_text`");
	});
});

describe("pairs with the rest of the skills", () => {
	it("the pdf skill sends existing-PDF work to pdf-tools, which stays a sandbox skill", () => {
		const { toolsFirst } = parts("pdf");
		expect(toolsFirst).toContain("`pdf-tools`");
		expect(toolsFirst).toMatch(
			/only `doc_outline`, `doc_edit fill_form` and `doc_edit place_text` work\s+on an existing PDF/
		);
		expect(toolsFirst).toMatch(/do not edit a PDF in any other way/);
		const tools = skill("pdf-tools").content;
		expect(tools).toContain("pypdf");
		expect(tools).toMatch(/For \*\*creating\*\* a new PDF, use the `pdf`\s+skill instead/);
	});

	it("a chart for a document goes through the tool's chart block or a picture passed by name", () => {
		for (const name of ["word", "excel", "powerpoint"]) {
			const { toolsFirst } = parts(name);
			expect(toolsFirst, name).toMatch(/render[`:\s]+"native"/);
			expect(toolsFirst, name).toMatch(/\/mnt\/output\//);
			expect(toolsFirst, name).toMatch(/image reference|images/);
		}
	});

	it("the themes skill applies a theme through the tool's spec when the tools are offered", () => {
		const content = skill("themes").content;
		expect(content).toContain("`spec.theme`");
		expect(content).toMatch(/Only when the\s+document tools are NOT in your tool list/);
	});

	it("the tools are described as doing everything the old helpers did", () => {
		const word = parts("word").toolsFirst;
		expect(word).toContain("`doc_edit`");
		expect(word).toContain("track_changes");
		// tracked changes only on request, credited to the assistant (C261, ADR 0135)
		expect(word).toMatch(/Edit the document \*\*directly\*\* unless the user asks otherwise/);
		expect(word).toContain('credited to "Cerea assistant"');
		expect(word).toContain("accept_tracked_changes");
		expect(word).toContain("doc_create_from_template");
		const excel = parts("excel").toolsFirst;
		expect(excel).toMatch(/never evaluates them/);
		expect(excel).toContain("Analysing the data");
		const deck = parts("powerpoint").toolsFirst;
		expect(deck).toContain("Core principle");
		expect(deck).toContain("two_content");
	});
});

describe("sample content never carries real names", () => {
	it.each(["word", "excel", "pdf", "powerpoint", "slides"])("the %s skill says so", (name) => {
		expect(skill(name).content).toMatch(/real (names|person)|any real person/);
		expect(skill(name).content).toMatch(/organisation/);
	});
});
