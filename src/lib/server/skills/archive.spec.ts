import { describe, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import { parseSkillZip } from "./archive";
import { SKILL_MAX_FILE_BYTES, SKILL_MAX_FILE_COUNT } from "./parse";

const skillMd = strToU8("---\nname: s\ndescription: D.\n---\nBody.");

/**
 * Give the named entry a compression method nothing reads, so that a parse which unpacks it
 * answers "not a valid zip archive".
 */
function unreadable(zip: Uint8Array, name: string): Uint8Array {
	const out = Buffer.from(zip);
	for (let at = 0; at + 46 < out.length; at++) {
		if (out.readUInt32LE(at) !== 0x02014b50) continue;
		const length = out.readUInt16LE(at + 28);
		if (out.toString("utf8", at + 46, at + 46 + length) === name) out.writeUInt16LE(99, at + 10);
	}
	return out;
}

const reasonOf = (zip: Uint8Array) => (parseSkillZip(zip) as { reason: string }).reason;

describe("parseSkillZip", () => {
	it("does not unpack an entry it drops", () => {
		const zip = zipSync({ "SKILL.md": skillMd, "LICENSE.txt": strToU8("x"), ".DS_Store": skillMd });
		const parsed = parseSkillZip(unreadable(unreadable(zip, "LICENSE.txt"), ".DS_Store"));
		expect(parsed).toMatchObject({ files: [] });
	});

	it("refuses an entry over a limit by its size, without unpacking it", () => {
		const big = new Uint8Array(SKILL_MAX_FILE_BYTES + 1);
		for (const name of ["SKILL.md", "assets/big.bin"]) {
			const zip = zipSync({ "SKILL.md": skillMd, [name]: big });
			expect(reasonOf(unreadable(zip, name))).toMatch(/exceeds the 2000000-byte per-file limit/);
		}
	});

	it("refuses too many files and too much in all, without unpacking them", () => {
		const many = Object.fromEntries(
			Array.from({ length: SKILL_MAX_FILE_COUNT + 1 }, (_, i) => [`assets/${i}`, strToU8("x")])
		);
		const count = zipSync({ "SKILL.md": skillMd, ...many });
		expect(reasonOf(unreadable(count, "assets/0"))).toMatch(/at most 200 files/);
		const heavy = Object.fromEntries(
			Array.from({ length: 5 }, (_, i) => [`assets/${i}`, new Uint8Array(SKILL_MAX_FILE_BYTES)])
		);
		const total = zipSync({ "SKILL.md": skillMd, ...heavy });
		expect(reasonOf(unreadable(total, "assets/0"))).toMatch(/8000000-byte total limit/);
	});

	it("counts a stored entry at the size the archive holds, whatever it declares", () => {
		const zip = Buffer.from(
			zipSync(
				{ "SKILL.md": skillMd, "assets/big.bin": new Uint8Array(SKILL_MAX_FILE_BYTES + 1) },
				{ level: 0 }
			)
		);
		for (let at = 0; at + 46 < zip.length; at++) {
			if (zip.readUInt32LE(at) === 0x02014b50) zip.writeUInt32LE(1, at + 24);
		}
		expect(reasonOf(zip)).toMatch(/per-file limit/);
	});

	it("reads a wrapped skill folder as before", () => {
		const zip = zipSync({
			"s/SKILL.md": skillMd,
			"s/scripts/a.py": strToU8("print(1)"),
			"s/LICENSE.txt": strToU8("x"),
		});
		expect(parseSkillZip(zip)).toEqual({
			content: Buffer.from(skillMd).toString("utf8"),
			files: [{ path: "scripts/a.py", content: "print(1)" }],
		});
	});
});
