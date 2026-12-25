import { afterEach, describe, expect, it, vi } from "vitest";
import { ArtifactEditLink } from "./artifactEditLink.svelte";

describe("ArtifactEditLink", () => {
	const realFetch = globalThis.fetch;
	afterEach(() => vi.stubGlobal("fetch", realFetch));

	function stub(answer: () => Response) {
		const sent: { url: string; body: Record<string, unknown> }[] = [];
		vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
			sent.push({ url: String(url), body: JSON.parse(String(init?.body)) });
			return answer();
		});
		return sent;
	}

	const save = { messageId: "m1", leafId: "m2", baseVersion: 2, content: "a,b\n", session: "s1" };
	const edit = {
		id: "e1",
		identifier: "t",
		content: "a,b\n",
		createdAt: "2026-01-02T03:04:05.000Z",
	};

	it("saves through the public API and gives the edit back as messages hold one", async () => {
		const sent = stub(() => Response.json({ version: 3, unchanged: false, edit }));
		const saved = await new ArtifactEditLink("c1", "t").save(save);
		expect(sent[0].url).toBe("/api/v3/conversations/c1/documents/versions");
		expect(sent[0].body).toEqual({
			identifier: "t",
			key: "s1",
			messageId: "m1",
			leafId: "m2",
			baseVersion: 2,
			content: "a,b\n",
		});
		const { createdAt, ...rest } = edit;
		expect(saved).toEqual({ ...rest, at: createdAt });
	});

	it("gives no edit for an unchanged save, and throws on a conflict", async () => {
		stub(() => Response.json({ version: 2, unchanged: true, edit }));
		expect(await new ArtifactEditLink("c1", "t").save(save)).toBeNull();
		stub(() => Response.json({ code: "conflict", detail: "It changed." }, { status: 409 }));
		await expect(new ArtifactEditLink("c1", "t").save(save)).rejects.toThrow("409");
	});

	it("says it is there, and that it is gone, to the editor endpoint", async () => {
		const sent = stub(() => Response.json({ locked: false }));
		const link = new ArtifactEditLink("c1", "t", 60_000);
		link.start();
		await link.ack();
		link.stop();
		await vi.waitFor(() => expect(sent).toHaveLength(3));
		expect(sent.map((s) => s.url)).toEqual(
			Array(3).fill("/api/v3/conversations/c1/documents/editor")
		);
		expect(sent.map((s) => s.body.action)).toEqual(["beat", "ack", "close"]);
	});
});
