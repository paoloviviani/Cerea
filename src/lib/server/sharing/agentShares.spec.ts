/* eslint-disable @typescript-eslint/no-non-null-assertion -- specs assert presence first */
/**
 * Share links to a file an agent showed (ADR 0150 item 3): making one from the copy in the file
 * registry (owner only, the version must exist, the admin switch governs), what a viewer is served
 * (a page re-bundled from its kept files under the chat's sandbox, a file as a download), and the
 * links stopping the moment the copy is deleted, by every delete path and, failing closed, at
 * view time even if a path missed its clean-up.
 */
import { createHash } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import type { RequestHandler } from "@sveltejs/kit";

const flags = vi.hoisted(() => ({ agents: "true", failBundle: false, bundleCalls: 0 }));

vi.mock("./bundleInWorker", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./bundleInWorker")>();
	return {
		...actual,
		bundleInWorker: (...args: Parameters<typeof actual.bundleInWorker>) => {
			flags.bundleCalls += 1;
			return flags.failBundle ? Promise.resolve(null) : actual.bundleInWorker(...args);
		},
	};
});

vi.mock("#lib/server/config.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("#lib/server/config.ts")>();
	return {
		...actual,
		config: new Proxy(actual.config, {
			get: (t, k) => (k === "CODE_AGENTS_ENABLED" ? flags.agents : Reflect.get(t, k)),
		}),
	};
});

import { collections, ready } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { findContentBlob, putContentBlob } from "#lib/server/blobs/contentAddressed.ts";
import { countBlobs, removeBlobs } from "#lib/server/blobs/testing.ts";
import {
	deleteDeviceScopes,
	deleteFile,
	deleteScope,
	deleteVersions,
	eraseFileRegistry,
	mergeFileRegistry,
	MAX_VERSIONS_PER_FILE,
	registerVersion,
	sweepTransfer,
} from "#lib/server/transfer/fileRegistry.ts";
import type { FileScope, FileVersion } from "#lib/types/FileRegistry.ts";
import { cleanupTestData, createTestUser } from "#lib/server/api/__tests__/testHelpers.ts";
import { testRequest } from "#lib/server/__tests__/testRequest.ts";
import { forgetSharingSettingsCache, setSharingEnabled } from "./settings";
import { resetShareRateLimit } from "./rateLimit";
import {
	createAgentShare,
	findViewableShare,
	revokeShare,
	ShareError,
	updateShare,
} from "./shares";
import { bundleInWorker, nestingDepth } from "./bundleInWorker";
import { POST as SHARES_POST } from "../../../routes/api/v2/shares/+server";
import { GET as PAGE_ROUTE } from "../../../routes/s/[token]/+server";
import { GET as DOC_ROUTE } from "../../../routes/s/[token]/doc/+server";
import { GET as FILE_ROUTE } from "../../../routes/s/[token]/file/[...name]/+server";
import { writeOwnerKey } from "#lib/server/identity/personKey.ts";

const general = (handler: unknown) => handler as RequestHandler;
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const device = new ObjectId();
const scope = (sessionId = "s1"): FileScope => ({
	kind: "agentSession",
	deviceId: device.toHexString(),
	sessionId,
});

beforeAll(async () => {
	await ready;
	await collections.blobStore.ensureIndexes();
}, 30000);

afterEach(async () => {
	flags.agents = "true";
	flags.failBundle = false;
	flags.bundleCalls = 0;
	vi.restoreAllMocks();
	resetShareRateLimit();
	await removeBlobs();
	await collections.fileRegistry.deleteMany({});
	await collections.fileScopeUsage.deleteMany({});
	await collections.agentScopeMissing.deleteMany({});
	await collections.codeDevices.deleteMany({});
	await collections.sharedArtifacts.deleteMany({});
	await collections.shareSettings.deleteMany({});
	forgetSharingSettingsCache();
	await cleanupTestData();
});

type Owner = Awaited<ReturnType<typeof createTestUser>>;

/** A copy of a shown file: the registry's row and blobs, as the copy route leaves them. */
async function keep(
	owner: Owner,
	path: string,
	versions: {
		body: string | Buffer;
		files?: Record<string, string>;
		turn?: string;
		mime?: string;
	}[],
	sessionId = "s1"
) {
	for (const v of versions) {
		await putContentBlob(
			collections.blobStore,
			await writeOwnerKey(owner.user._id),
			Buffer.from(v.body)
		);
		const files = [];
		for (const [relPath, body] of Object.entries(v.files ?? {})) {
			await putContentBlob(
				collections.blobStore,
				await writeOwnerKey(owner.user._id),
				Buffer.from(body)
			);
			files.push({ relPath, sha256: sha(body), size: body.length });
		}
		const version: FileVersion = {
			sha256: sha(v.body),
			size: v.body.length,
			mime: v.mime ?? "text/markdown",
			author: "agent",
			at: new Date(),
			...(v.turn ? { turn: v.turn } : {}),
			...(files.length ? { files } : {}),
		};
		await registerVersion({
			userId: owner.user._id,
			scope: scope(sessionId),
			path,
			provenance: { kind: "upload" },
			version,
			replaceSameTurn: true,
		});
	}
	return (await collections.fileRegistry.findOne({ userId: owner.user._id, path }))!;
}

const share = (owner: Owner, file: { _id: ObjectId }, body: string, type = "markdown") =>
	createAgentShare(owner.user, {
		fileId: file._id,
		sha256: sha(body),
		type,
		audience: "anyone",
	});

const tokenOf = (made: { token: string }) => made.token;
const shareCount = () => collections.sharedArtifacts.countDocuments({});

describe("making a link to an agent's copy", () => {
	it("pins the version, labels it with the computer and lists it as an agent link", async () => {
		const owner = await createTestUser();
		await collections.codeDevices.insertOne({
			_id: device,
			userId: owner.user._id,
			machineId: "m",
			name: "Studio",
			status: "paired",
		} as never);
		const file = await keep(owner, "out/notes.md", [{ body: "# one" }, { body: "# two" }]);
		const made = await share(owner, file, "# one");
		expect(made.listing).toMatchObject({
			source: "agent",
			title: "notes.md",
			type: "markdown",
			kind: "text",
			version: 1,
			conversationTitle: "Studio",
			artifactId: file._id.toHexString(),
		});
		expect(made.listing.conversationId).toBeUndefined();
		const viewed = await findViewableShare(tokenOf(made));
		expect(viewed?.snapshot).toMatchObject({ kind: "text", type: "markdown", content: "# one" });
		// "Update to latest version" follows the copy's newest version.
		await updateShare(owner.user, new ObjectId(made.id), { toLatest: true });
		expect((await findViewableShare(tokenOf(made)))?.snapshot).toMatchObject({
			content: "# two",
			version: 2,
		});
	});

	it("is for the owner's own copy only, and a 404 says nothing more", async () => {
		const owner = await createTestUser();
		const stranger = await createTestUser();
		const file = await keep(owner, "out/notes.md", [{ body: "# one" }]);
		await expect(share(stranger, file, "# one")).rejects.toMatchObject({ status: 404 });
		// A version that does not exist, and a kind the path cannot be shared as.
		await expect(
			createAgentShare(owner.user, { fileId: file._id, sha256: sha("nope"), type: "markdown" })
		).rejects.toMatchObject({ status: 404 });
		await expect(share(owner, file, "# one", "file")).rejects.toMatchObject({ status: 404 });
		await expect(share(owner, file, "# one", "bogus")).rejects.toMatchObject({ status: 404 });
		expect(await shareCount()).toBe(0);
	});

	it("refuses when the administrator has turned sharing off, and the links stop resolving", async () => {
		const owner = await createTestUser();
		const file = await keep(owner, "out/notes.md", [{ body: "# one" }]);
		const made = await share(owner, file, "# one");
		await setSharingEnabled(false);
		await expect(share(owner, file, "# one")).rejects.toMatchObject({ status: 403 });
		expect(await findViewableShare(tokenOf(made))).toBeNull();
		await setSharingEnabled(true);
		expect(await findViewableShare(tokenOf(made))).not.toBeNull();
	});

	it("allows one live link per copied file, as the chat allows one per artifact", async () => {
		const owner = await createTestUser();
		const file = await keep(owner, "out/notes.md", [{ body: "# one" }, { body: "# two" }]);
		await share(owner, file, "# one");
		await expect(share(owner, file, "# two")).rejects.toBeInstanceOf(ShareError);
		await expect(share(owner, file, "# two")).rejects.toMatchObject({ status: 409 });
	});
});

describe("the POST route", () => {
	const post = (owner: Owner, body: unknown) =>
		testRequest(general(SHARES_POST), {
			path: "/api/v2/shares",
			method: "POST",
			locals: owner.locals,
			body: JSON.stringify(body),
			headers: { "content-type": "application/json" },
		});

	it("makes the owner's link, 404s for another user, and 403s with the switch off", async () => {
		const owner = await createTestUser();
		const stranger = await createTestUser();
		const file = await keep(owner, "out/notes.md", [{ body: "# one" }]);
		const body = {
			kind: "agent",
			fileId: file._id.toHexString(),
			sha256: sha("# one"),
			type: "markdown",
		};
		const other = await post(stranger, body);
		expect(other.status).toBe(404);
		const ok = await post(owner, body);
		expect(ok.status).toBe(201);
		const made = await ok.json();
		expect(made.share).toMatchObject({ source: "agent", title: "notes.md" });
		expect(made.url).toMatch(/\/s\/[A-Za-z0-9_-]{22}$/);
		await collections.sharedArtifacts.deleteMany({});
		await setSharingEnabled(false);
		expect((await post(owner, body)).status).toBe(403);
	});

	it("needs a real registry id and a digest", async () => {
		const owner = await createTestUser();
		expect(
			(await post(owner, { kind: "agent", fileId: "x", sha256: sha("a"), type: "code" })).status
		).toBe(400);
		expect(
			(
				await post(owner, {
					kind: "agent",
					fileId: new ObjectId().toHexString(),
					sha256: "x",
					type: "code",
				})
			).status
		).toBe(400);
	});
});

describe("what a viewer is served", () => {
	const page = (token: string) =>
		testRequest(general(PAGE_ROUTE), {
			path: `/s/${token}`,
			routeId: "/s/[token]",
			params: { token },
		});
	const doc = (token: string) =>
		testRequest(general(DOC_ROUTE), {
			path: `/s/${token}/doc`,
			routeId: "/s/[token]/doc",
			params: { token },
		});
	const file = (token: string, name: string) =>
		testRequest(general(FILE_ROUTE), {
			path: `/s/${token}/file/${encodeURIComponent(name)}`,
			routeId: "/s/[token]/file/[...name]",
			params: { token, name },
		});

	it("re-bundles a page from the files kept with it, in the chat's sandbox", async () => {
		const owner = await createTestUser();
		const html =
			'<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body><h1>Hi</h1><img src="logo.svg"></body></html>';
		const kept = await keep(owner, "site/index.html", [
			{
				body: html,
				mime: "text/html",
				files: { "site/style.css": "h1{color:rgb(1,2,3)}", "site/logo.svg": "<svg/>" },
			},
		]);
		const made = await share(owner, kept, html, "html");
		const viewed = await findViewableShare(tokenOf(made));
		const content = viewed?.snapshot.kind === "text" ? viewed.snapshot.content : "";
		expect(content).toContain("rgb(1,2,3)");
		expect(content).toContain("data:image/svg+xml;base64,");
		expect(content).not.toContain('href="style.css"');
		const wrapper = await page(made.token);
		expect(wrapper.status).toBe(200);
		expect(await wrapper.text()).toContain('sandbox="allow-scripts"');
		const framed = await doc(made.token);
		expect(framed.status).toBe(200);
		expect(framed.headers.get("content-security-policy")).toBe("sandbox allow-scripts");
		expect(await framed.text()).toContain("rgb(1,2,3)");
	});

	it("serves a Markdown copy in the read-only viewer, with a download of the copy", async () => {
		const owner = await createTestUser();
		const kept = await keep(owner, "out/notes.md", [{ body: "# Hello" }]);
		const made = await share(owner, kept, "# Hello");
		const res = await page(made.token);
		expect(res.status).toBe(200);
		expect(await res.text()).toContain("Hello");
		const dl = await file(made.token, "notes.md");
		expect(dl.status).toBe(200);
		expect(dl.headers.get("content-disposition")).toContain("attachment");
	});

	it("serves an Office, PDF or image copy as a download, from the owner's blob", async () => {
		const owner = await createTestUser();
		const bytes = Buffer.from("%PDF-1.4 fake");
		const kept = await keep(owner, "out/report.pdf", [{ body: bytes, mime: "application/pdf" }]);
		const made = await createAgentShare(owner.user, {
			fileId: kept._id,
			sha256: sha(bytes),
			type: "file",
			audience: "anyone",
		});
		expect(made.listing).toMatchObject({ kind: "file", type: "application/pdf" });
		const res = await file(made.token, "report.pdf");
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("application/pdf");
		expect(res.headers.get("content-security-policy")).toContain("sandbox");
		expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
	});
});

describe("the link stops working when the copy is deleted", () => {
	async function linked(...bodies: string[]) {
		const owner = await createTestUser();
		const file = await keep(
			owner,
			"out/notes.md",
			bodies.map((body) => ({ body }))
		);
		const links = [];
		// One link per file is the rule, so the pinned versions are tried one file at a time.
		links.push(await share(owner, file, bodies[0]));
		return { owner, file, link: links[0] };
	}
	const gone = async (token: string) => {
		expect(await findViewableShare(token)).toBeNull();
		const res = await testRequest(general(PAGE_ROUTE), {
			path: `/s/${token}`,
			routeId: "/s/[token]",
			params: { token },
		});
		expect(res.status).toBe(404);
	};

	it("deleteVersions: the deleted version's link goes, the others' stay", async () => {
		const { owner, file, link } = await linked("# one", "# two");
		await deleteVersions(owner.user._id, file._id, [sha("# two")]);
		expect(await findViewableShare(link.token)).not.toBeNull();
		await deleteVersions(owner.user._id, file._id, [sha("# one")]);
		// The entry went with its last version.
		await gone(link.token);
		expect(await shareCount()).toBe(0);
	});

	it("deleteVersions of the pinned older version", async () => {
		const { owner, file, link } = await linked("# one", "# two");
		await deleteVersions(owner.user._id, file._id, [sha("# one")]);
		await gone(link.token);
		expect(await shareCount()).toBe(0);
	});

	it("deleteFile", async () => {
		const { owner, file, link } = await linked("# one");
		await deleteFile(owner.user._id, file._id);
		await gone(link.token);
		expect(await shareCount()).toBe(0);
	});

	it("deleteScope (the session was deleted) and only that session's links", async () => {
		const owner = await createTestUser();
		const a = await keep(owner, "out/a.md", [{ body: "# a" }], "s1");
		const b = await keep(owner, "out/b.md", [{ body: "# b" }], "s2");
		const la = await share(owner, a, "# a");
		const lb = await share(owner, b, "# b");
		await deleteScope(owner.user._id, scope("s1"));
		await gone(la.token);
		expect(await findViewableShare(lb.token)).not.toBeNull();
		expect(await shareCount()).toBe(1);
	});

	it("deleteDeviceScopes (the computer was removed)", async () => {
		const { owner, link } = await linked("# one");
		await deleteDeviceScopes(owner.user._id, device.toHexString());
		await gone(link.token);
		expect(await shareCount()).toBe(0);
	});

	it("erasure of the account", async () => {
		const { owner, link } = await linked("# one");
		await eraseFileRegistry(owner.user._id);
		await gone(link.token);
		expect(await shareCount()).toBe(0);
	});

	it("a merge that folds the entry into the target's own", async () => {
		const stray = await createTestUser();
		const target = await createTestUser();
		const theirs = await keep(stray, "out/notes.md", [{ body: "# stray" }]);
		await keep(target, "out/notes.md", [{ body: "# target" }]);
		const link = await share(stray, theirs, "# stray");
		await mergeFileRegistry(stray.user._id, target.user._id);
		// The accounts' own merge moves the link row with its owner; the entry it points at is gone.
		await collections.sharedArtifacts.updateMany(
			{ ownerId: stray.user._id },
			{ $set: { ownerId: target.user._id } }
		);
		await gone(link.token);
		expect(await shareCount()).toBe(0);
	});

	it("a merge that moves the entry keeps the link working under the new owner", async () => {
		const stray = await createTestUser();
		const target = await createTestUser();
		const file = await keep(stray, "out/notes.md", [{ body: "# stray" }]);
		const link = await share(stray, file, "# stray");
		await mergeFileRegistry(stray.user._id, target.user._id);
		await collections.sharedArtifacts.updateMany(
			{ ownerId: stray.user._id },
			{ $set: { ownerId: target.user._id } }
		);
		expect((await findViewableShare(link.token))?.snapshot).toMatchObject({ content: "# stray" });
	});

	it("a version dropped to keep the newest 20 takes its link with it", async () => {
		const owner = await createTestUser();
		const bodies = Array.from({ length: MAX_VERSIONS_PER_FILE + 1 }, (_, i) => `# v${i}`);
		const file = await keep(owner, "out/notes.md", [{ body: bodies[0] }]);
		const link = await share(owner, file, bodies[0]);
		await keep(
			owner,
			"out/notes.md",
			bodies.slice(1).map((body) => ({ body }))
		);
		await gone(link.token);
		expect(await shareCount()).toBe(0);
	});

	it("a version replaced in its own turn hands its link to the new one", async () => {
		const owner = await createTestUser();
		const file = await keep(owner, "out/notes.md", [{ body: "# draft", turn: "t1" }]);
		const link = await share(owner, file, "# draft");
		await keep(owner, "out/notes.md", [{ body: "# final", turn: "t1" }]);
		expect((await findViewableShare(link.token))?.snapshot).toMatchObject({ content: "# final" });
		expect(await shareCount()).toBe(1);
	});

	it("fails closed at view time even if a delete path missed its clean-up", async () => {
		const { owner, file, link } = await linked("# one");
		// Remove the registry row without the helpers: the row stays, the link still 404s.
		await collections.fileRegistry.deleteOne({ _id: file._id });
		expect(await shareCount()).toBe(1);
		await gone(link.token);
		// And a version swapped out of the row.
		const again = await keep(owner, "out/notes.md", [{ body: "# one" }]);
		await collections.sharedArtifacts.updateOne(
			{ _id: new ObjectId(link.id) },
			{ $set: { "agent.fileId": again._id, "snapshot.sha256": sha("# other") } }
		);
		await gone(link.token);
	});

	it("releases the bytes too: nothing is left of a deleted copy", async () => {
		const { owner, file } = await linked("# one");
		await deleteFile(owner.user._id, file._id);
		expect(await countBlobs()).toBe(0);
	});
});

describe("bundling a page: once, off the request path, stored", () => {
	const html =
		'<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body><h1>Hi</h1></body></html>';
	const withStyle = (owner: Owner, body = html) =>
		keep(owner, "site/index.html", [
			{ body, mime: "text/html", files: { "site/style.css": "h1{color:rgb(1,2,3)}" } },
		]);
	const get = (handler: unknown, path: string, token: string, extra: object = {}) =>
		testRequest(general(handler), {
			path: `/s/${token}${path}`,
			routeId: `/s/[token]${path}` as never,
			params: { token },
			...extra,
		});
	const bundleOf = async (id: string) =>
		(await collections.sharedArtifacts.findOne({ _id: new ObjectId(id) }))?.agent?.bundleSha256;

	it("stores the bundled page at create time, and a view serves it without bundling", async () => {
		const owner = await createTestUser();
		const kept = await withStyle(owner);
		const made = await share(owner, kept, html, "html");
		const stored = await bundleOf(made.id);
		expect(stored).toMatch(/^[0-9a-f]{64}$/);
		expect(
			await findContentBlob(collections.blobStore, await writeOwnerKey(owner.user._id), stored!)
		).not.toBeNull();
		// The manifest is dropped from the registry: a view that bundled again would lose the style.
		await collections.fileRegistry.updateOne(
			{ _id: kept._id },
			{ $unset: { "versions.0.files": "" } }
		);
		const framed = await get(DOC_ROUTE, "/doc", made.token);
		expect(await framed.text()).toContain("rgb(1,2,3)");
	});

	it("keeps the blob through a sweep, and deletes it with the link", async () => {
		const owner = await createTestUser();
		const kept = await withStyle(owner);
		const made = await share(owner, kept, html, "html");
		const stored = (await bundleOf(made.id))!;
		await sweepTransfer(new Date(Date.now() + 3 * 3_600_000));
		expect(
			await findContentBlob(collections.blobStore, await writeOwnerKey(owner.user._id), stored)
		).not.toBeNull();
		await deleteFile(owner.user._id, kept._id);
		expect(
			await findContentBlob(collections.blobStore, await writeOwnerKey(owner.user._id), stored)
		).toBeNull();
		expect(await countBlobs()).toBe(0);
	});

	// The sweep leaves blobs alone while the re-key's window is open.
	it.skipIf(process.env.PERSON_KEY_FORCE === "running")(
		"lets the sweep collect the bundle of a link that has expired",
		async () => {
			const owner = await createTestUser();
			const kept = await withStyle(owner);
			const made = await share(owner, kept, html, "html");
			const stored = (await bundleOf(made.id))!;
			const later = new Date(Date.now() + 3 * 3_600_000);
			// Not yet expired at the sweep's time: kept. Expired by then: collected (the row stays).
			await collections.sharedArtifacts.updateOne(
				{ _id: new ObjectId(made.id) },
				{ $set: { expiresAt: new Date(later.getTime() + 60_000) } }
			);
			await sweepTransfer(later);
			expect(
				await findContentBlob(collections.blobStore, await writeOwnerKey(owner.user._id), stored)
			).not.toBeNull();
			await collections.sharedArtifacts.updateOne(
				{ _id: new ObjectId(made.id) },
				{ $set: { expiresAt: new Date(later.getTime() - 60_000) } }
			);
			await sweepTransfer(later);
			expect(
				await findContentBlob(collections.blobStore, await writeOwnerKey(owner.user._id), stored)
			).toBeNull();
			expect(await shareCount()).toBe(1);
		}
	);

	it("releases the bundle when the link is revoked", async () => {
		const owner = await createTestUser();
		const kept = await withStyle(owner);
		const made = await share(owner, kept, html, "html");
		const stored = (await bundleOf(made.id))!;
		await revokeShare({ id: owner.user._id }, new ObjectId(made.id));
		expect(
			await findContentBlob(collections.blobStore, await writeOwnerKey(owner.user._id), stored)
		).toBeNull();
		expect(await bundleOf(made.id)).toBeUndefined();
	});

	it("bundles again when the link moves to the latest version or follows a same-turn replacement", async () => {
		const owner = await createTestUser();
		const second = html.replace("Hi", "Second");
		const files = { "site/style.css": "h1{color:rgb(1,2,3)}" };
		const kept = await keep(owner, "site/index.html", [
			{ body: html, mime: "text/html", files, turn: "t1" },
		]);
		const made = await share(owner, kept, html, "html");
		const first = (await bundleOf(made.id))!;
		await keep(owner, "site/index.html", [{ body: second, mime: "text/html", files, turn: "t2" }]);
		await updateShare(owner.user, new ObjectId(made.id), { toLatest: true });
		const latest = (await bundleOf(made.id))!;
		expect(latest).not.toBe(first);
		expect(await findContentBlob(collections.blobStore, owner.user._id, first)).toBeNull();
		await keep(owner, "site/index.html", [
			{ body: second.replace("Second", "Third"), mime: "text/html", files, turn: "t2" },
		]);
		const third = (await bundleOf(made.id))!;
		expect(third).not.toBe(latest);
		expect(await findContentBlob(collections.blobStore, owner.user._id, latest)).toBeNull();
		const framed = await get(DOC_ROUTE, "/doc", made.token);
		const text = await framed.text();
		expect(text).toContain("Third");
		expect(text).toContain("rgb(1,2,3)");
	});

	it("bundles a page at most once per repoint, even when it fails and several links follow", async () => {
		const owner = await createTestUser();
		const second = html.replace("Hi", "Second");
		const kept = await keep(owner, "site/index.html", [
			{ body: html, mime: "text/html", turn: "t1" },
		]);
		const a = await share(owner, kept, html, "html");
		// A second link on the same copy (one link per artifact is enforced on creation, so clone the row).
		const row = (await collections.sharedArtifacts.findOne({ _id: new ObjectId(a.id) }))!;
		const b = { id: new ObjectId().toHexString() };
		await collections.sharedArtifacts.insertOne({
			...row,
			_id: new ObjectId(b.id),
			tokenHash: `${row.tokenHash}b`,
			artifactId: `${row.artifactId}-b`,
		});
		flags.failBundle = true;
		flags.bundleCalls = 0;
		await keep(owner, "site/index.html", [{ body: second, mime: "text/html", turn: "t1" }]);
		expect(flags.bundleCalls).toBe(1);
		for (const id of [a.id, b.id]) {
			const moved = await collections.sharedArtifacts.findOne({ _id: new ObjectId(id) });
			expect((moved?.snapshot as { sha256?: string }).sha256).toBe(sha(second));
			expect(moved?.agent?.bundleSha256).toBeUndefined();
		}
	});

	it("refuses a page nested too deeply before parsing, and serves it as it is", async () => {
		const owner = await createTestUser();
		const deep = `<!doctype html><html><body>${"<div>".repeat(100_000)}x${"</div>".repeat(100_000)}</body></html>`;
		expect(deep.length).toBeGreaterThan(500_000);
		expect(nestingDepth(deep)).toBeGreaterThan(256);
		const kept = await keep(owner, "site/deep.html", [{ body: deep, mime: "text/html" }]);
		const started = Date.now();
		const made = await share(owner, kept, deep, "html");
		expect(Date.now() - started).toBeLessThan(3000);
		expect(await bundleOf(made.id)).toBeUndefined();
		const framed = await get(DOC_ROUTE, "/doc", made.token);
		expect(framed.status).toBe(200);
		expect(framed.headers.get("content-security-policy")).toBe("sandbox allow-scripts");
		expect(await framed.text()).toContain("<div><div>");
	});

	it("stops a bundling that takes too long, without blocking the event loop", async () => {
		// Shallow, within the caps, and big: parsing it takes far longer than the limit given here.
		const heavy = `<!doctype html><html><body>${'<p class="a" id="b" data-x="y">text <b>bold</b></p>'.repeat(30_000)}</body></html>`;
		expect(nestingDepth(heavy)).toBeLessThan(10);
		let worst = 0;
		let last = Date.now();
		const timer = setInterval(() => {
			const now = Date.now();
			worst = Math.max(worst, now - last);
			last = now;
		}, 5);
		const warn = vi.spyOn(logger, "warn");
		const started = Date.now();
		const out = await bundleInWorker({ html: heavy, path: "a.html", deck: false, files: {} }, 30);
		const took = Date.now() - started;
		clearInterval(timer);
		expect(out).toBeNull();
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("timed out"));
		expect(took).toBeLessThan(1500);
		expect(worst).toBeLessThan(400);
	});

	it("checks who may see the link before it reads anything, in every route", async () => {
		const owner = await createTestUser();
		const kept = await withStyle(owner);
		const made = await createAgentShare(owner.user, {
			fileId: kept._id,
			sha256: sha(html),
			type: "html",
			audience: "signed_in",
		});
		const open = vi.spyOn(collections.blobStore, "open");
		for (const [handler, path] of [
			[PAGE_ROUTE, ""],
			[DOC_ROUTE, "/doc"],
		] as const) {
			const res = await get(handler, path, made.token);
			expect(res.status).toBeGreaterThanOrEqual(302);
			expect(res.status).toBeLessThan(500);
		}
		const dl = await testRequest(general(FILE_ROUTE), {
			path: `/s/${made.token}/file/index.html`,
			routeId: "/s/[token]/file/[...name]",
			params: { token: made.token, name: "index.html" },
		});
		expect(dl.status).toBe(404);
		expect(open).not.toHaveBeenCalled();
	});

	it("reads no content for the wrapper of a page that runs, only /doc does", async () => {
		const owner = await createTestUser();
		const kept = await withStyle(owner);
		const made = await share(owner, kept, html, "html");
		const open = vi.spyOn(collections.blobStore, "open");
		const wrapper = await get(PAGE_ROUTE, "", made.token);
		expect(wrapper.status).toBe(200);
		expect(open).not.toHaveBeenCalled();
		expect((await get(DOC_ROUTE, "/doc", made.token)).status).toBe(200);
		expect(open).toHaveBeenCalled();
	});

	it("the download is the file as it was kept, not the bundled page", async () => {
		const owner = await createTestUser();
		const kept = await withStyle(owner);
		const made = await share(owner, kept, html, "html");
		const dl = await testRequest(general(FILE_ROUTE), {
			path: `/s/${made.token}/file/index.html`,
			routeId: "/s/[token]/file/[...name]",
			params: { token: made.token, name: "index.html" },
		});
		expect(await dl.text()).toBe(html);
	});
});

describe("the limits of what a link may point at", () => {
	it("derives the kind from the path and refuses a mismatch", async () => {
		const owner = await createTestUser();
		const file = await keep(owner, "out/notes.md", [{ body: "# one" }]);
		await expect(share(owner, file, "# one", "html")).rejects.toMatchObject({ status: 404 });
		await expect(share(owner, file, "# one", "slides")).rejects.toMatchObject({ status: 404 });
		await expect(share(owner, file, "# one", "svg")).rejects.toMatchObject({ status: 404 });
		// Shown as source is allowed for a path with a language.
		expect((await share(owner, file, "# one", "code")).listing.type).toBe("code");
	});

	it("reports the version's place now, not the one it had when the link was made", async () => {
		const owner = await createTestUser();
		const file = await keep(owner, "out/notes.md", [{ body: "# one" }, { body: "# two" }]);
		const made = await share(owner, file, "# two");
		await deleteVersions(owner.user._id, file._id, [sha("# one")]);
		expect((await findViewableShare(made.token))?.snapshot).toMatchObject({ version: 1 });
	});

	it("fails closed beyond the text cap, at view time and when a link would be moved onto it", async () => {
		const owner = await createTestUser();
		const file = await keep(owner, "out/notes.md", [{ body: "# one", turn: "t1" }]);
		const made = await share(owner, file, "# one");
		const big = "x".repeat(4 * 1024 * 1024 + 1);
		await keep(owner, "out/notes.md", [{ body: big, turn: "t1" }]);
		// The same-turn replacement is over the cap: the link goes rather than follow.
		expect(await shareCount()).toBe(0);
		expect(await findViewableShare(made.token)).toBeNull();
		// View time: a copy that grew past the cap behind the link's back is not served.
		const second = await keep(owner, "out/other.md", [{ body: "# two" }]);
		const other = await share(owner, second, "# two");
		await collections.fileRegistry.updateOne(
			{ _id: second._id },
			{ $set: { "versions.0.size": 5 * 1024 * 1024 } }
		);
		expect(await findViewableShare(other.token)).toBeNull();
	});

	it("a version dropped by the merge's trim takes the target's link with it", async () => {
		const stray = await createTestUser();
		const target = await createTestUser();
		const bodies = Array.from({ length: MAX_VERSIONS_PER_FILE }, (_, i) => `# t${i}`);
		const mine = await keep(
			target,
			"out/notes.md",
			bodies.map((body) => ({ body }))
		);
		const link = await share(target, mine, bodies[0]);
		await keep(stray, "out/notes.md", [{ body: "# stray" }]);
		await mergeFileRegistry(stray.user._id, target.user._id);
		expect(await findViewableShare(link.token)).toBeNull();
		expect(await shareCount()).toBe(0);
	});

	it("deletes a link whose version was deleted while it was being made", async () => {
		const owner = await createTestUser();
		const file = await keep(owner, "out/notes.md", [{ body: "# one" }, { body: "# two" }]);
		const insert = collections.sharedArtifacts.insertOne.bind(collections.sharedArtifacts);
		vi.spyOn(collections.sharedArtifacts, "insertOne").mockImplementationOnce(async (doc) => {
			// The delete paths run before the row exists: they find no link to delete.
			await deleteVersions(owner.user._id, file._id, [sha("# one")]);
			return insert(doc);
		});
		await expect(share(owner, file, "# one")).rejects.toMatchObject({ status: 404 });
		expect(await shareCount()).toBe(0);
	});

	it("is closed when coding agents are off for the deployment", async () => {
		const owner = await createTestUser();
		const file = await keep(owner, "out/notes.md", [{ body: "# one" }]);
		const made = await share(owner, file, "# one");
		expect(await findViewableShare(made.token)).not.toBeNull();
		flags.agents = "false";
		expect(await findViewableShare(made.token)).toBeNull();
		const res = await testRequest(general(PAGE_ROUTE), {
			path: `/s/${made.token}`,
			routeId: "/s/[token]",
			params: { token: made.token },
		});
		expect(res.status).toBe(404);
	});
});
