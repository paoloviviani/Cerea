import { describe, expect, it, vi } from "vitest";
import { renderWithApp } from "../__tests__/renderWithApp";
import ArtifactCard from "./ArtifactCard.svelte";
import type { ArtifactRegistry, ArtifactVersion } from "#lib/utils/artifacts.ts";
import type { ArtifactsContext } from "#lib/utils/artifactsContext.ts";
import { artifactOpKey } from "#lib/utils/artifacts.ts";
import {
	buildPresentedRegistry,
	presentedIdentifier,
	type PresentedCopies,
} from "#lib/utils/presentedArtifacts.ts";
import type { PresentedFile } from "#lib/utils/presentedFile.ts";

vi.mock("$env/dynamic/public", () => ({
	env: { PUBLIC_APP_ASSETS: "chatui", PUBLIC_APP_NAME: "chat-ui" },
}));

const PATH = "out/a.md";
const shown = { path: PATH, kind: "markdown", callId: "c1", revision: "r1", size: 9 };

async function card(registry: ArtifactRegistry, identifier: string, messageId: string) {
	const { container } = await renderWithApp(
		ArtifactCard,
		{
			op: {
				kind: "create",
				identifier,
				type: "markdown",
				title: "a.md",
				content: "",
				closed: true,
			},
			messageId,
			opIndex: 0,
		} as never,
		{
			artifacts: {
				registry,
				panel: { open: false, identifier: null, version: null },
			} as unknown as ArtifactsContext,
		}
	);
	return container.textContent ?? "";
}

const presentedCard = (
	live: Parameters<typeof buildPresentedRegistry>[1],
	kept?: PresentedCopies
) =>
	card(
		buildPresentedRegistry([shown as unknown as PresentedFile], live, kept),
		presentedIdentifier(PATH),
		"presented:c1"
	);

describe("the card of a file an agent showed", () => {
	it("does not say Generating for a file whose text was not read ahead", async () => {
		const text = await presentedCard({ [PATH]: { state: "ok", revision: "r1" } });
		expect(text).toContain("a.md");
		expect(text).not.toContain("Generating");
	});

	it("does not say Generating for a kept copy that was not opened", async () => {
		const kept = {
			machine: "Studio",
			texts: {},
			notKept: {},
			copies: {
				[PATH]: {
					id: "f1",
					path: PATH,
					versions: [{ sha256: "a1", callId: "c1", callIds: ["c1"], revision: "r1" }],
				},
			},
		} as unknown as PresentedCopies;
		expect(await presentedCard({}, kept)).not.toContain("Generating");
	});

	it("still says Generating for an artifact the assistant is writing", async () => {
		const version = {
			identifier: "x",
			type: "markdown",
			title: "a.md",
			op: "create",
			content: "",
			complete: false,
			version: 1,
			messageId: "m1",
		} as ArtifactVersion;
		const registry: ArtifactRegistry = {
			artifacts: new Map([["x", { identifier: "x", versions: [version] }]]),
			byMessageOp: new Map([[artifactOpKey("m1", 0), { identifier: "x", version: 1 }]]),
		};
		expect(await card(registry, "x", "m1")).toContain("Generating");
	});
});
