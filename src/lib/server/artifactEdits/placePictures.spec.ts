/**
 * Pictures the assistant puts in a document by naming a file of the chat, through the `artifact`
 * tool. Real Mongo and file stores.
 */
import { createHash } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import sharp from "sharp";

const { ready } = await import("#lib/server/database.ts");
await ready;
const { collections } = await import("#lib/server/database.ts");
const { cleanupTestData, createTestConversation, createTestUser } =
	await import("#lib/server/api/__tests__/testHelpers.ts");
const { storeDeliverable, withholdDeliverable } =
	await import("#lib/server/execution/deliverables.ts");
const { writeAttachment } = await import("#lib/server/files/uploadFile.ts");
const { downloadFile, storedSizes } = await import("#lib/server/files/downloadFile.ts");
const { createArtifactTool } =
	await import("#lib/server/textGeneration/builtinTools/artifactTool.ts");
const { collectArtifacts } = await import("#lib/utils/artifacts.ts");
const { withholdStoredFile } = await import("#lib/server/files/withholdRefusedImages.ts");
const { picturesIn } = await import("#lib/server/artifactEdits/placePictures.ts");
const { pictureReferences } = await import("#lib/server/documents/nativeExport.ts");
const { showFileRefs, withoutFileRefs } = await import("#lib/utils/documentFiles.ts");

beforeAll(async () => {
	await ready;
}, 30000);
afterEach(async () => {
	vi.restoreAllMocks();
	await cleanupTestData();
	await collections.artifactEditors.deleteMany({});
});

const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64"
);
/** A distinct PNG per `tag`; bytes after the end are ignored by readers. */
const png = (tag: string | number, padding = 0) =>
	Buffer.concat([PNG, Buffer.from(String(tag)), Buffer.alloc(padding)]);
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const ref = (bytes: Buffer) => `cerea-file:${sha(bytes)}`;

async function upload(conversationId: ObjectId, name: string, bytes: Buffer, type = "image/png") {
	return writeAttachment(new File([new Uint8Array(bytes)], name, { type }), `${conversationId}`);
}

async function produce(
	conversationId: ObjectId,
	name: string,
	bytes: Buffer,
	extra: { tool?: string; messageId?: string; mime?: string } = {}
) {
	const stored = await storeDeliverable({
		conversationId,
		name,
		mime: "image/png",
		bytes,
		...extra,
	});
	expect(stored.ok).toBe(true);
}

/** A chat whose user attached `files`, with the assistant answer `a1` being written. */
async function chat(
	files: Array<[string, Buffer]> = [],
	extraMessages: unknown[] = [],
	answer: Record<string, unknown> = {}
) {
	const owner = await createTestUser();
	const conversationId = new ObjectId();
	const attached = [];
	for (const [name, bytes] of files) attached.push(await upload(conversationId, name, bytes));
	const at = new Date();
	await createTestConversation(owner.locals, {
		_id: conversationId,
		messages: [
			{ id: "u1", from: "user", content: "hi", files: attached, ancestors: [], createdAt: at },
			...extraMessages,
			{ id: "a1", from: "assistant", content: "", ancestors: ["u1"], createdAt: at, ...answer },
		] as never,
	});
	return conversationId;
}

/** The answer being written (`a1`) comes after `earlier` on the chat's branch. */
const answerAfter = (conversationId: ObjectId, earlier: string) =>
	collections.conversations.updateOne(
		{ _id: conversationId, "messages.id": "a1" },
		{ $set: { "messages.$.ancestors": ["u1", earlier] } }
	);

function tool(conversationId: ObjectId, messageId = "a1") {
	const turnBlocks: string[] = [];
	const artifact = createArtifactTool({ turnBlocks });
	const ctx = { conversationId, messageId } as never;
	const call = async (args: Record<string, unknown>) =>
		(await artifact.execute(args, ctx)) as { resultText?: string; error?: string };
	const create = (content: string, type = "markdown") =>
		call({ command: "create", identifier: "doc", type, title: "Doc", content });
	/** The document as the panel has it. */
	const content = () =>
		collectArtifacts([
			{
				id: messageId,
				from: "assistant",
				content: turnBlocks.join("\n\n"),
				oneVersionPerTurn: true,
			},
		] as never)
			.artifacts.get("doc")
			?.versions.at(-1)?.content;
	return { call, create, content, turnBlocks };
}

const attachmentCount = async (conversationId: ObjectId) =>
	(await collections.blobStore.find("files", { "metadata.conversation": `${conversationId}` }))
		.length;

describe("placing a picture by file name", () => {
	it("places an attachment without copying it", async () => {
		const photo = png("photo");
		const id = await chat([["photo.png", photo]]);
		const t = tool(id);
		const result = await t.create('![A photo](/mnt/data/photo.png "title")');
		expect(result.error).toBeUndefined();
		expect(t.content()).toBe(`![A photo](${ref(photo)} "title")`);
		expect(result.resultText).toContain(
			`picture /mnt/data/photo.png is stored in the document as ${ref(photo)}`
		);
		expect(await attachmentCount(id)).toBe(1);
	});

	it.each([
		["a file made by code", "sandbox", "![Sales](/mnt/output/chart.png)"],
		["a generated image", "generate_image", "![Sales](chart.png)"],
	])("copies %s into the chat's files", async (_what, madeBy, markdown) => {
		const chart = png("chart");
		const id = await chat();
		await produce(id, "chart.png", chart, { tool: madeBy, messageId: "a1" });
		const t = tool(id);
		expect((await t.create(markdown)).error).toBeUndefined();
		expect(t.content()).toBe(`![Sales](${ref(chart)})`);
		const served = await downloadFile(sha(chart), id, { raw: true });
		expect(served.bytes).toEqual(chart);
		expect(served.mime).toBe("image/png");
	});

	it("takes names with spaces and parentheses", async () => {
		const bytes = png("spaces");
		const id = await chat([["my chart (1).png", bytes]]);
		const t = tool(id);
		await t.create(
			[
				"![a](<my chart (1).png>)",
				"![b](my%20chart%20(1).png)",
				"![c](my chart (1).png)",
				'![d [x]](/mnt/data/my chart (1).png "A title")',
			].join("\n")
		);
		expect(t.content()).toBe(
			[
				`![a](${ref(bytes)})`,
				`![b](${ref(bytes)})`,
				`![c](${ref(bytes)})`,
				`![d (x)](${ref(bytes)} "A title")`,
			].join("\n")
		);
	});

	it("leaves code, web addresses, data images and folder paths alone", async () => {
		const id = await chat([["a.png", png("a")]]);
		const kept = [
			"```md\n![x](a.png)\n```",
			"~~~\n![x](/mnt/data/missing.png)\n~~~",
			"Write `![x](a.png)` or ``![x](a.png) ` `` to place one.",
			"![web](https://example.org/a.png)",
			"![inline](data:image/png;base64,AAAA)",
			"![folder](docs/a.png)",
		].join("\n\n");
		const t = tool(id);
		expect((await t.create(kept)).error).toBeUndefined();
		expect(t.content()).toBe(kept);
	});

	it("keeps a bare name that is no file, and lists the chat's pictures", async () => {
		const id = await chat([["a.png", png("a")]]);
		const t = tool(id);
		const result = await t.create("![logo](logo.png)");
		expect(result.error).toBeUndefined();
		expect(t.content()).toBe("![logo](logo.png)");
		expect(result.resultText).toContain('no picture is shown for "logo.png"');
		expect(result.resultText).toContain("Pictures of this chat: a.png.");
	});

	it("leaves other types untouched", async () => {
		const id = await chat([["a.png", png("a")]]);
		const t = tool(id);
		await t.create("![x](a.png)\n\n---\n\n![y](/mnt/data/missing.png)", "slides");
		expect(t.content()).toBe("![x](a.png)\n\n---\n\n![y](/mnt/data/missing.png)");
	});
});

describe("AVIF", () => {
	const avif = (alpha: number) =>
		sharp({
			create: { width: 16, height: 8, channels: 4, background: { r: 200, g: 20, b: 20, alpha } },
		})
			.avif()
			.toBuffer();

	/** The bytes behind the document's one picture. */
	async function placed(id: ObjectId, content: string | undefined) {
		const hash = /cerea-file:([0-9a-f]{64})/.exec(content ?? "")?.[1] ?? "";
		const served = await downloadFile(hash, id, { raw: true });
		expect(sha(served.bytes ?? Buffer.alloc(0))).toBe(hash);
		return served;
	}

	it.each([
		["an opaque", 1, "image/jpeg", "jpeg"],
		["a transparent", 0.5, "image/png", "png"],
	])("places %s picture converted", async (_what, alpha, mime, format) => {
		const source = await avif(alpha);
		const id = await chat();
		await produce(id, "photo.avif", source, { messageId: "a1", mime: "image/avif" });
		const t = tool(id);
		expect(
			(await t.create("![p](photo.avif)\n![q](/mnt/output/photo.avif)")).error
		).toBeUndefined();
		const served = await placed(id, t.content());
		expect(served.mime).toBe(mime);
		expect((await sharp(served.bytes).metadata()).format).toBe(format);
		expect(t.content()).not.toContain(sha(source));
		expect(await attachmentCount(id)).toBe(1);
	});

	it("converts an attached file too, and lists it among the chat's pictures", async () => {
		const id = await chat();
		const source = await avif(1);
		await collections.conversations.updateOne(
			{ _id: id, "messages.id": "u1" },
			{ $set: { "messages.$.files": [await upload(id, "me.avif", source, "image/avif")] } }
		);
		const missing = await tool(id).create("![x](nothing.png)");
		expect(missing.resultText).toContain("Pictures of this chat: me.avif.");
		const t = tool(id);
		expect((await t.create("![p](/mnt/data/me.avif)")).error).toBeUndefined();
		expect((await placed(id, t.content())).mime).toBe("image/jpeg");
	});

	it("says when the file is damaged, and stores nothing", async () => {
		const id = await chat();
		const whole = await avif(1);
		await produce(id, "broken.avif", whole.subarray(0, whole.length - 40), { mime: "image/avif" });
		const t = tool(id);
		const result = await t.create("![x](broken.avif)");
		expect(result.error).toMatch(/AVIF file may be damaged/);
		expect(t.turnBlocks).toEqual([]);
		expect(await attachmentCount(id)).toBe(0);
	});
});

describe("what is refused", () => {
	async function refused(id: ObjectId, markdown: string, message: RegExp) {
		const before = await attachmentCount(id);
		const t = tool(id);
		const result = await t.create(markdown);
		expect(result.error).toMatch(message);
		expect(t.turnBlocks).toEqual([]);
		expect(await attachmentCount(id)).toBe(before);
	}

	it("a sandbox path with no file", async () => {
		const id = await chat();
		await refused(id, "![x](/mnt/output/missing.png)", /No file named "missing\.png"/);
	});

	it("an SVG or anything else that is no picture, whatever its name", async () => {
		const id = await chat();
		await produce(id, "d.png", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'));
		await refused(id, "![x](d.png)", /Convert it to PNG/);
	});

	it("a withheld attachment and a withheld produced file", async () => {
		const id = await chat([["secret.png", png("secret")]]);
		await collections.conversations.updateOne(
			{ _id: id },
			{ $set: { "messages.0.files.0.withheld": { rule: "no-faces" } } }
		);
		await produce(id, "made.png", png("made"));
		await withholdDeliverable(id, sha(png("made")), { rule: "no-faces" });
		await refused(id, "![x](secret.png)", /withheld by the privacy rule 'no-faces'/);
		await refused(id, "![x](made.png)", /withheld by the privacy rule 'no-faces'/);
	});

	it("another chat's file, by name and by reference", async () => {
		const theirs = png("theirs");
		await chat([["theirs.png", theirs]]);
		const id = await chat();
		await refused(id, "![x](/mnt/data/theirs.png)", /No file named/);
		await refused(id, `![x](${ref(theirs)})`, /is no picture of this chat/);
		const t = tool(id);
		await t.create("![x](theirs.png)");
		expect(t.content()).toBe("![x](theirs.png)");
	});

	it("a file of another branch", async () => {
		const id = await chat([], [{ id: "other", from: "assistant", content: "", ancestors: ["u1"] }]);
		await produce(id, "branch.png", png("branch"), { messageId: "other" });
		await refused(id, "![x](/mnt/output/branch.png)", /No file named/);
		expect((await tool(id, "other").create("![x](/mnt/output/branch.png)")).error).toBeUndefined();
	});

	it("a miscopied reference", async () => {
		const bytes = png("a");
		const id = await chat([["a.png", bytes]]);
		const wrong = ref(bytes).replace(/.$/, (c) => (c === "0" ? "1" : "0"));
		await refused(id, `![x](${wrong})`, /Copy the reference exactly/);
		await refused(id, "![x](cerea-file:abc)", /Copy the reference exactly/);
		expect((await tool(id).create(`![x](${ref(bytes)})`)).error).toBeUndefined();
	});
});

describe("limits", () => {
	const many = (n: number) => Array.from({ length: n }, (_, i) => `![p](p${i}.png)`).join("\n");

	it("takes 20 pictures and refuses the 21st", async () => {
		const files = Array.from({ length: 21 }, (_, i): [string, Buffer] => [`p${i}.png`, png(i)]);
		const id = await chat(files);
		expect((await tool(id).create(many(21))).error).toMatch(/at most 20 pictures/);
		const t = tool(id);
		expect((await t.create(many(20))).error).toBeUndefined();
		const more = await t.call({
			command: "rewrite",
			identifier: "doc",
			content: `${t.content()}\n![p](p20.png)`,
		});
		expect(more.error).toMatch(/at most 20 pictures/);
	});

	it("refuses pictures over the size limits, and still edits a document that is over", async () => {
		const [a, b, huge] = [png("a", 11_000_000), png("b", 11_000_000), png("h", 21_000_000)];
		const id = await chat([
			["a.png", a],
			["b.png", b],
			["huge.png", huge],
		]);
		expect((await tool(id).create("![x](huge.png)")).error).toMatch(/at most 20 MB\. Make "huge/);
		expect((await tool(id).create("![a](a.png)\n![b](b.png)")).error).toMatch(/20 MB together/);
		// A document that is over the limit already (put there by hand).
		const over = `# Old\n\n![a](${ref(a)})\n![b](${ref(b)})`;
		await collections.conversations.updateOne(
			{ _id: id, "messages.id": "u1" },
			{
				$push: {
					messages: {
						id: "a0",
						from: "assistant",
						content: `<artifact identifier="doc" type="markdown" title="Doc">${over}</artifact>`,
						ancestors: ["u1"],
					} as never,
				},
			}
		);
		await answerAfter(id, "a0");
		const edit = await tool(id).call({
			command: "update",
			identifier: "doc",
			old_str: "# Old",
			new_str: "# New",
		});
		expect(edit.error).toBeUndefined();
	});
});

describe("update", () => {
	it("finds old_str written with the file's name, and places a picture in new_str", async () => {
		const [one, two] = [png("one"), png("two")];
		// One version per turn: the newer chart takes the placed one's row.
		const id = await chat([["two.png", two]], [], { oneVersionPerTurn: true });
		await produce(id, "chart.png", one, { messageId: "a1" });
		const t = tool(id);
		await t.create("Intro\n\n![c](chart.png)\n\nEnd");
		// A newer version of the file does not move the placed one.
		await produce(id, "chart.png", png("newer"), { messageId: "a1" });
		const result = await t.call({
			command: "update",
			identifier: "doc",
			old_str: "![c](chart.png)\n\nEnd",
			new_str: "![t](two.png)\n\nThe end",
		});
		expect(result.error).toBeUndefined();
		expect(t.content()).toBe(`Intro\n\n![t](${ref(two)})\n\nThe end`);
		expect((await storedSizes([sha(png("newer"))], id)).size).toBe(0);
	});

	it("reads new_str where it lands: inside a code block it stays, a lone address is placed", async () => {
		const bytes = png("a");
		const id = await chat([["a.png", bytes]]);
		const t = tool(id);
		await t.create("```\nCODE\n```\n\n![x](OLD)");
		const update = (old_str: string, new_str: string) =>
			t.call({ command: "update", identifier: "doc", old_str, new_str });
		await update("CODE", "![x](a.png)");
		await update("OLD", "a.png");
		expect(t.content()).toBe(`\`\`\`\n![x](a.png)\n\`\`\`\n\n![x](${ref(bytes)})`);
	});

	it("stores nothing when the call is not accepted", async () => {
		const id = await chat();
		await produce(id, "chart.png", png("c"));
		const t = tool(id);
		await t.create("Text");
		const result = await t.call({
			command: "update",
			identifier: "doc",
			old_str: "absent",
			new_str: "![c](chart.png)",
		});
		expect(result.error).toMatch(/occurs 0 times/);
		expect(await attachmentCount(id)).toBe(0);
	});
});

describe("the forms a picture is read in", () => {
	const photo = png("parsed");
	const h = () => ref(photo);

	async function created(markdown: string, name = "a.png") {
		const id = await chat([[name, photo]]);
		const t = tool(id);
		const result = await t.create(markdown);
		expect(result.error).toBeUndefined();
		return { content: t.content(), result, id };
	}

	it.each([
		["a bracketed address", "![x](<a.png>)", "![x]($)"],
		["spaces round the address", "![x](  a.png  )", "![x]($)"],
		["a title", '![x]( <a.png>  "T (1)"  )', '![x]($ "T (1)")'],
		["a bracketed alt", "![a [1] \\[2\\]](a.png)", "![a (1) (2)]($)"],
		["a picture after <br>", "Text<br>![x](a.png)", "Text<br>![x]($)"],
		["an indented picture", "Text\n\n    ![x](a.png)", "Text\n\n    ![x]($)"],
		["stray backticks in two list items", "- a ` tick\n- ![x](a.png) `", "- a ` tick\n- ![x]($) `"],
		["a lone backtick run", "``` x ![x](a.png) `", "``` x ![x](a.png) `"],
		["an escaped backtick", "\\` ![x](a.png) `", "\\` ![x]($) `"],
		["code in the alt text", "![use `f(x)`](a.png)", "![use `f(x)`]($)"],
		["an escaped exclamation mark", "\\![x](a.png)", "\\![x](a.png)"],
		["a title with escaped quotes", '![x](a.png "say \\"hi\\"")', '![x](a.png "say \\"hi\\"")'],
		["a picture broken over lines", "![two\nlines](a.png)", "![two\nlines](a.png)"],
		[
			"a CRLF fence",
			"```\r\n![x](a.png)\r\n```\r\n\r\n![x](a.png)\r\n",
			"```\r\n![x](a.png)\r\n```\r\n\r\n![x]($)\r\n",
		],
		["a picture in a picture", "![a ![b](a.png)](a.png) end", "![a ![b]($)](a.png) end"],
	])("reads %s", async (_what, markdown, expected) => {
		const { content } = await created(markdown);
		// A create trims the end of the content.
		expect(content).toBe(expected.replaceAll("$", h()).trimEnd());
	});

	it("takes an address with escaped or balanced parentheses", async () => {
		for (const address of ["chart\\(1\\).png", "chart(1).png"]) {
			const { content } = await created(`![x](${address})`, "chart(1).png");
			expect(content).toBe(`![x](${h()})`);
		}
	});

	it.each([
		"````md\n```\n![x](a.png)\n```\n![x](/mnt/data/no.png)\n````",
		"```\n~~~\n![x](a.png)\n~~~\n![x](a.png)\n```",
		"> ```\n> ![x](a.png)\n> ```",
		"- ```\n  ![x](/mnt/data/no.png)\n  ```",
	])("leaves a picture in a code example alone: %j", async (code) => {
		const photo = png("photo");
		const t = tool(await chat([["a.png", photo]]));
		const result = await t.create(`![y](a.png)\n\n${code}`);
		expect(result.error).toBeUndefined();
		expect(t.content()).toBe(`![y](${ref(photo)})\n\n${code}`);
	});

	it.each(["> ```\n> code", "- ```\n  code"])(
		"a fence left open ends with its quote or list item: %j",
		(code) => {
			// Two fences in all, so that the exporter too reads the last line as text.
			const text = `${code}\n\n\`\`\`\nx\n\`\`\`\n\n![y](a.png)`;
			expect(picturesIn(text).map((p) => p.address)).toEqual(["a.png"]);
		}
	);

	it("a marked fence line inside a code block does not close it", () => {
		const text = "```diff\n- ```\n> ```\n```\n\n![y](a.png)";
		expect(picturesIn(text).map((p) => p.address)).toEqual(["a.png"]);
	});

	it("takes an animated PNG", async () => {
		const chunk = Buffer.from("0000000861634c540000000100000000f38d9370", "hex");
		const animated = Buffer.concat([PNG.subarray(0, 33), chunk, PNG.subarray(33)]);
		const t = tool(await chat([["a.png", animated]]));
		expect((await t.create("![x](a.png)")).error).toBeUndefined();
		expect(t.content()).toBe(`![x](${ref(animated)})`);
	});

	it("takes a single-quoted title", async () => {
		const photo = png("photo");
		const t = tool(await chat([["a.png", photo]]));
		await t.create(`![x](/mnt/data/a.png 'T') ![y](${ref(photo)} 'U')`);
		expect(t.content()).toBe(`![x](${ref(photo)} "T") ![y](${ref(photo)} "U")`);
	});

	it("cuts an alt text to what the Word file takes", async () => {
		const photo = png("photo");
		const t = tool(await chat([["photo.png", photo]]));
		await t.create(`![${"a".repeat(299)}\\*${"b".repeat(50)}](photo.png)`);
		expect(t.content()).toBe(`![${"a".repeat(299)}](${ref(photo)})`);
	});

	it("normalises a hand-written reference", async () => {
		const { content } = await created(`![a [1]]( <${h()}>  "t" )`);
		expect(content).toBe(`![a (1)](${h()} "t")`);
	});

	it("leaves prose that only looks like a picture alone", async () => {
		const { content, result } = await created("Great![1](see page 4)");
		expect(content).toBe("Great![1](see page 4)");
		expect(result.resultText).toContain('no picture is shown for "see page 4"');
	});

	it.each([
		"![x](a.png)",
		"![x](<a.png>)",
		'![a [1] \\[2\\] \\) (x](  a.png  "T ) ] \\\\ (" )',
		"![](/mnt/data/a.png)",
		"Text<br>![x](a.png) and ![y](a.png)",
		"    ![x](a.png)",
		"| ![x](a.png) |\r",
	])("writes %s so that the exports and the page find it", async (markdown) => {
		const { content = "" } = await created(markdown);
		const count = markdown.match(/!\[/g)?.length ?? 0;
		expect(pictureReferences(content)).toEqual([h()]);
		const url = `/conversation/c1/output/${sha(photo)}`;
		expect(showFileRefs(content, "", "c1").split(url)).toHaveLength(count + 1);
		expect(withoutFileRefs(content)).not.toContain("cerea-file:");
	});

	it("finds an indented old_str under a list item", async () => {
		const { id } = await created("![x](a.png)");
		const t = tool(id);
		await t.create("- item\n\n      ![x [1]](a.png)\n\nEnd");
		const result = await t.call({
			command: "update",
			identifier: "doc",
			old_str: "      ![x [1]](<a.png>)\n\nEnd",
			new_str: "Gone",
		});
		expect(result.error).toBeUndefined();
		expect(t.content()).toBe("- item\n\nGone");
	});

	it("finds old_str by name where the document keeps the reference unnormalised", async () => {
		const id = await chat([["a.png", png("kept")]]);
		const kept = `![a \\[1\\]](${ref(png("kept"))})`;
		await collections.conversations.updateOne(
			{ _id: id, "messages.id": "u1" },
			{
				$push: {
					messages: {
						id: "a0",
						from: "assistant",
						content: `<artifact identifier="doc" type="markdown" title="Doc">${kept}</artifact>`,
						ancestors: ["u1"],
					} as never,
				},
			}
		);
		await answerAfter(id, "a0");
		const t = tool(id);
		const result = await t.call({
			command: "update",
			identifier: "doc",
			old_str: "![a \\[1\\]](a.png)",
			new_str: "Gone",
		});
		expect(result.error).toBeUndefined();
	});
});

describe("reading stays fast", () => {
	const SIZE = 400_000;
	const fill = (unit: string) => unit.repeat(Math.ceil(SIZE / unit.length));

	it.each([
		["[a] ", fill("[a] ")],
		["![a] ", fill("![a] ")],
		["![", fill("![")],
		["![a](b ", fill("![a](b ")],
		["![a](x, spaces, y", `![a](x${" ".repeat(SIZE)}y`],
		["brackets", "[".repeat(50_000) + "]".repeat(50_000)],
		["a <!-- ", fill("a <!-- ")],
		["backticks and letters", fill("`a")],
		["backslashes", fill("\\\\")],
		["![a](((((", `![a]${"(".repeat(SIZE)}`],
	])("%s", (_what, line) => {
		// With "](" in the line, so that none of them is passed over unread.
		const read = `${line}](`;
		for (const text of [read, read.replace(/(.{40})/gs, "$1\n")]) {
			const start = performance.now();
			picturesIn(text);
			expect(performance.now() - start).toBeLessThan(300);
		}
	});
});

describe("how much is read", () => {
	const reads = () => vi.spyOn(collections.blobStore, "read");

	it("does not count web pictures toward the 20", async () => {
		const id = await chat([["a.png", png("a")]]);
		const badges = Array.from({ length: 20 }, (_, i) => `![b](https://example.org/${i}.svg)`);
		const result = await tool(id).create([...badges, "![x](a.png)"].join("\n"));
		expect(result.error).toBeUndefined();
	});

	it("stops before reading the 21st of 40 pictures", async () => {
		const files = Array.from({ length: 40 }, (_, i): [string, Buffer] => [`p${i}.png`, png(i)]);
		const id = await chat(files);
		const read = reads();
		const result = await tool(id).create(files.map(([name]) => `![p](${name})`).join("\n"));
		expect(result.error).toMatch(/at most 20 pictures/);
		expect(read.mock.calls.length).toBeLessThanOrEqual(20);
	});

	it("does not read a picture that cannot fit beside the others", async () => {
		const [a, b] = [png("a", 11_000_000), png("b", 11_000_000)];
		const id = await chat([
			["a.png", a],
			["b.png", b],
		]);
		const read = reads();
		const result = await tool(id).create("![a](a.png)\n![b](b.png)");
		expect(result.error).toMatch(/20 MB together/);
		expect(read).toHaveBeenCalledTimes(1);
	});

	it("reads a picture named 100 times once", async () => {
		const id = await chat([["a.png", png("a")]]);
		const read = reads();
		const t = tool(id);
		expect((await t.create("![x](a.png)\n".repeat(100))).error).toBeUndefined();
		expect(read).toHaveBeenCalledTimes(1);
		expect(t.content()).toBe(`![x](${ref(png("a"))})\n`.repeat(100).trimEnd());
	});
});

describe("withheld content under another name", () => {
	async function withheld(bytes: Buffer, type: string) {
		const id = await chat();
		await collections.conversations.updateOne(
			{ _id: id, "messages.id": "u1" },
			{ $set: { "messages.$.files": [await upload(id, "secret", bytes, type)] } }
		);
		await collections.conversations.updateOne(
			{ _id: id },
			{ $set: { "messages.0.files.0.withheld": { rule: "no-faces" } } }
		);
		return id;
	}

	it("refuses a produced file with a withheld attachment's bytes, AVIF before converting", async () => {
		const avif = await sharp({
			create: { width: 8, height: 8, channels: 3, background: { r: 1, g: 2, b: 3 } },
		})
			.avif()
			.toBuffer();
		for (const [name, bytes, type] of [
			["copy.png", png("same"), "image/png"],
			["copy.avif", avif, "image/avif"],
		] as const) {
			const id = await withheld(bytes, type);
			await produce(id, name, bytes, { messageId: "a1", mime: type });
			const before = await attachmentCount(id);
			const result = await tool(id).create(`![x](${name})`);
			expect(result.error).toMatch(/withheld by the privacy rule 'no-faces'/);
			expect(await attachmentCount(id)).toBe(before);
		}
	});

	it("withholding an AVIF file reaches its converted copy", async () => {
		const id = await chat();
		const source = await sharp({
			create: { width: 8, height: 8, channels: 3, background: { r: 9, g: 8, b: 7 } },
		})
			.avif()
			.toBuffer();
		await collections.conversations.updateOne(
			{ _id: id, "messages.id": "u1" },
			{ $set: { "messages.$.files": [await upload(id, "me.avif", source, "image/avif")] } }
		);
		const t = tool(id);
		await t.create("![p](me.avif)");
		const copy = /cerea-file:([0-9a-f]{64})/.exec(t.content() ?? "")?.[1] ?? "";
		await expect(downloadFile(copy, id, { raw: true })).resolves.toBeTruthy();
		await withholdStoredFile(id, sha(source), { rule: "no-faces" });
		await expect(downloadFile(copy, id, { raw: true })).rejects.toMatchObject({ status: 403 });
	});
});

describe("a chart remade within the turn", () => {
	it("is still found by name in old_str, under the hash it was placed with", async () => {
		const [one, newer] = [png("first"), png("second")];
		const id = await chat([], [], { oneVersionPerTurn: true });
		await produce(id, "chart.png", one, { messageId: "a1" });
		const t = tool(id);
		await t.create("![c](chart.png)");
		await produce(id, "chart.png", newer, { messageId: "a1" });
		const row = await collections.codeExecutionOutputs.findOne({ conversationId: id });
		expect(row?.earlierShas).toContain(sha(one));
		const result = await t.call({
			command: "update",
			identifier: "doc",
			old_str: "![c](chart.png)",
			new_str: "![c](chart.png)",
		});
		expect(result.error).toBeUndefined();
		expect(t.content()).toBe(`![c](${ref(newer)})`);
	});
});
