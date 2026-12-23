/**
 * `/api/v3/workspaces` and `/workspaces/git` against fake machines over a real WebSocket and real
 * Mongo: who gets through, what is answered, and that the old routes and these do and record the
 * same.
 */
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import superjson from "superjson";
import { WebSocketServer } from "ws";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const flags = vi.hoisted(() => ({ access: true, login: true }));
vi.mock("#lib/server/codeEnabled.ts", async (original) => ({
	...(await original<typeof import("#lib/server/codeEnabled.ts")>()),
	codeAgentsEnabled: () => true,
	codeAgentsAllowedFor: async () => flags.access,
	codeFilesEnabled: () => true,
	codeFileWriteEnabled: () => true,
}));
vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	get loginEnabled() {
		return flags.login;
	},
}));
vi.mock("#lib/server/gatewaySession.ts", async (original) => ({
	...(await original<typeof import("#lib/server/gatewaySession.ts")>()),
	gatewaySessionCheck: async () => undefined,
}));

const database = await import("#lib/server/database.ts");
const { ready } = database;
const db = () => database.collections;
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { signIn } = await import("#lib/server/appSignIn/testSignIn.ts");
const { testRequest } = await import("#lib/server/__tests__/testRequest.ts");
const { acceptMachineConnection } = await import("#lib/server/code/machines.ts");
const { confirmPendingDevice } = await import("#lib/server/code/deviceActions.ts");
const { appToken, call, twoUsers } = await import("./apiHarness.ts");
const forwarder = await import("../../../../../routes/api/v2/code/__tests__/forwarder.ts");
const workspaces = await import("../../../../../routes/api/v3/workspaces/+server.ts");
const folders = await import("../../../../../routes/api/v3/workspaces/folders/+server.ts");
const gitStatusRoute = await import("../../../../../routes/api/v3/workspaces/git/+server.ts");
const gitDiffRoute = await import("../../../../../routes/api/v3/workspaces/git/diff/+server.ts");
const gitBranchesRoute =
	await import("../../../../../routes/api/v3/workspaces/git/branches/+server.ts");
const gitStageRoute = await import("../../../../../routes/api/v3/workspaces/git/stage/+server.ts");
const gitCommitRoute =
	await import("../../../../../routes/api/v3/workspaces/git/commit/+server.ts");
const { FakeMachine } = await import("../../../../../../tests/fake-machine");
const { OpError } = await import("#lib/types/machineProtocol.ts");

type Users = Awaited<ReturnType<typeof twoUsers>>;
type User = Users["owner"];
type Machine = InstanceType<typeof FakeMachine>;
type Options = ConstructorParameters<typeof FakeMachine>[2];

let httpServer: Server;
let wss: WebSocketServer;
let port: number;
let owner: User;
let stranger: User;
const principals = new Map<string, Parameters<typeof acceptMachineConnection>[2]>();
const open: Machine[] = [];

beforeAll(async () => {
	await ready;
	wss = new WebSocketServer({ noServer: true });
	httpServer = createServer();
	httpServer.on("upgrade", (req, socket, head) => {
		wss.handleUpgrade(req, socket, head, (ws) => {
			const principal = principals.get(String(req.headers["x-test-machine"]));
			if (principal) acceptMachineConnection(ws, req, principal, "test-token");
		});
	});
	await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
	const address = httpServer.address();
	port = typeof address === "object" && address ? address.port : 0;
}, 30_000);

afterAll(async () => {
	wss.close();
	await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

beforeEach(async () => {
	flags.access = true;
	({ owner, stranger } = await twoUsers());
});

afterEach(async () => {
	for (const m of open.splice(0)) m.close();
	await new Promise((r) => setTimeout(r, 100));
	principals.clear();
	await cleanupTestData();
});

const POLICY = { workspaceRoots: [], allowFreeModels: false };
const GIT: Options = {
	machine: { capabilities: { files: true, fileWrite: true, git: true } },
	policy: { ...POLICY, files: "read", fileWrite: "allowed" },
};

async function machine(options: Options = GIT) {
	const id = randomUUID();
	principals.set(id, {
		userId: owner.user._id,
		sub: owner.user.hfUserId,
		iss: "http://fake-issuer.invalid",
		exp: Math.floor(Date.now() / 1000) + 3600,
		machineId: id,
		machineName: "Fake",
	});
	const m = new FakeMachine(
		`ws://127.0.0.1:${port}/api/v2/code/machine`,
		{ "x-test-machine": id },
		options
	);
	open.push(m);
	const { deviceId } = await m.hello();
	const row = await db().codeDevices.findOne({ _id: new ObjectId(deviceId) });
	if (row && row.status === "pending") await confirmPendingDevice(row);
	return { m, computerId: deviceId };
}

const app = () => appToken(owner);

/** A request of the web interface's to an old route, as `git-routes.spec.ts` makes them. */
async function oldPost(path: string, body: unknown): Promise<Response> {
	flags.login = false;
	try {
		return await testRequest(forwarder.POST, {
			method: "POST",
			path,
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
			locals: owner.locals,
		});
	} finally {
		flags.login = true;
	}
}
const q = (values: Record<string, string>) => new URLSearchParams(values).toString();

/** A computer with one git workspace on it. */
async function withWorkspace(options: Options = GIT) {
	const found = await machine(options);
	const res = await call(workspaces.POST, await app(), {
		body: { computerId: found.computerId, path: "/repo", title: "repo" },
	});
	expect(res.status).toBe(201);
	return { ...found, workspaceId: res.body.id as string };
}

/** What a galopin answers for a workspace that is not its own. */
function ownWorkspacesOnly(m: Machine, ops: string[], mine: () => string[], answer: unknown) {
	for (const op of ops) {
		m.onOp(op, (args: { workspaceId: string }) => {
			if (!mine().includes(args.workspaceId)) throw new OpError("not_found", "workspace not found");
			return answer;
		});
	}
}

const audit = async (computerId: string) =>
	(
		await db()
			.codeAudit.find({ deviceId: new ObjectId(computerId) })
			.toArray()
	).map((row) => ({
		action: row.action,
		outcome: row.outcome,
		workspaceId: row.workspaceId,
	}));

/** Every endpoint of the two groups, with input that passes its schema. */
function every(computerId: string, workspaceId: string) {
	const ids = { computerId, workspaceId };
	return {
		listWorkspaces: [workspaces.GET, { query: q({ computerId }) }],
		openWorkspace: [workspaces.POST, { body: { computerId, path: "/x" } }],
		updateWorkspace: [workspaces.PATCH, { body: { ...ids, name: "n" } }],
		archiveWorkspace: [workspaces.DELETE, { query: q(ids) }],
		folders: [folders.GET, { query: q({ computerId }) }],
		status: [gitStatusRoute.GET, { query: q(ids) }],
		diff: [gitDiffRoute.GET, { query: q({ ...ids, path: "a.ts" }) }],
		branches: [gitBranchesRoute.GET, { query: q(ids) }],
		changeBranch: [gitBranchesRoute.POST, { body: { ...ids, action: "switch", name: "main" } }],
		stage: [gitStageRoute.POST, { body: { ...ids, paths: ["a.ts"], staged: true } }],
		commit: [gitCommitRoute.POST, { body: { ...ids, message: "m" } }],
	} as const;
}

describe("who may call", () => {
	it("refuses signed out, an old sign-in, another user, no agents right and connectors only", async () => {
		const { computerId, workspaceId } = await withWorkspace();
		const files = await machine({ machine: { mode: "connectors", capabilities: { mcp: true } } });
		const stale = {
			token: (
				await signIn(owner.user._id, {
					boundUntil: new Date(Date.now() + 3_600_000),
					authTime: new Date(Date.now() - 8 * 24 * 3_600_000),
				})
			).accessToken,
		};
		await db().users.updateOne({ _id: stranger.user._id }, { $set: { isAdmin: true } });
		const admin = await appToken(stranger);
		const mine = await app();

		for (const [name, [handler, input]] of Object.entries(every(computerId, workspaceId))) {
			expect((await call(handler, "signedOut", input)).status, name).toBe(401);
			expect((await call(handler, stale, input)).body.code, name).toBe("reauth_required");
			const other = await call(handler, admin, input);
			expect([other.status, other.body.code], name).toEqual([404, "not_found"]);
		}
		for (const [name, [handler, input]] of Object.entries(every(files.computerId, workspaceId))) {
			expect((await call(handler, mine, input)).status, name).toBe(404);
		}
		flags.access = false;
		for (const [name, [handler, input]] of Object.entries(every(computerId, workspaceId))) {
			expect((await call(handler, mine, input)).status, name).toBe(404);
		}
	});

	it("does not find another computer's workspace", async () => {
		const a = await withWorkspace();
		const b = await machine();
		const mine = () => [] as string[];
		ownWorkspacesOnly(
			b.m,
			[
				"git.status",
				"git.diff",
				"git.stage",
				"git.commit",
				"git.branch",
				"workspace.rename",
				"workspace.archive",
			],
			mine,
			{}
		);
		const handlers = every(b.computerId, a.workspaceId);
		for (const name of [
			"updateWorkspace",
			"archiveWorkspace",
			"status",
			"diff",
			"branches",
			"changeBranch",
			"stage",
			"commit",
		] as const) {
			const [handler, input] = handlers[name];
			const res = await call(handler, await app(), input);
			expect([res.status, res.body.code], name).toEqual([404, "not_found"]);
		}
	});
});

describe("workspaces", () => {
	it("opens a folder and a worktree, lists them by pages, renames and archives", async () => {
		const { computerId, workspaceId } = await withWorkspace();
		const made = await call(workspaces.POST, await app(), {
			body: { computerId, worktree: { from: workspaceId, branch: "feature" } },
		});
		expect(made.body).toMatchObject({
			worktreeOf: workspaceId,
			branch: "feature",
			path: "/repo.worktrees/feature",
		});
		const first = await call(workspaces.GET, await app(), {
			query: q({ computerId, limit: "1" }),
		});
		expect(first.body.items.map((w: { id: string }) => w.id)).toEqual([workspaceId]);
		expect(first.body.items[0]).toMatchObject({ name: "repo", createdAt: expect.any(String) });
		const second = await call(workspaces.GET, await app(), {
			query: q({ computerId, limit: "1", cursor: first.body.nextCursor }),
		});
		expect(second.body.items.map((w: { id: string }) => w.id)).toEqual([made.body.id]);
		expect(second.body.nextCursor).toBeNull();

		const renamed = await call(workspaces.PATCH, await app(), {
			body: { computerId, workspaceId, name: "  Other  " },
		});
		expect(renamed.body.name).toBe("Other");

		const gone = await call(workspaces.DELETE, await app(), {
			query: q({ computerId, workspaceId }),
		});
		expect(gone.status).toBe(204);
		const left = await call(workspaces.GET, await app(), { query: q({ computerId }) });
		expect(left.body.items).toHaveLength(1);
	});

	it("takes one of a path and a worktree, and only an absolute path", async () => {
		const { computerId, workspaceId } = await withWorkspace();
		for (const extra of [
			{},
			{ path: "/a", worktree: { from: workspaceId, branch: "b" } },
			{ path: "../a" },
		]) {
			const res = await call(workspaces.POST, await app(), { body: { computerId, ...extra } });
			expect([res.status, res.body.code], JSON.stringify(extra)).toEqual([400, "invalid_request"]);
		}
	});

	it("suggests folders", async () => {
		const { m, computerId } = await machine();
		m.onOp("workspace.suggest", ({ prefix }: { prefix: string }) => ({
			directories: [{ path: `${prefix}/a`, name: "a", isGitRepo: true, leadsToRoot: true }],
		}));
		const res = await call(folders.GET, await app(), {
			query: q({ computerId, prefix: "/home" }),
		});
		expect(res.body).toEqual({
			items: [{ path: "/home/a", name: "a", isGitRepo: true, leadsToRoot: true }],
		});
	});

	it("refuses a title for a worktree and values git would read as options", async () => {
		const { m, computerId, workspaceId } = await withWorkspace();
		let asked = 0;
		for (const op of ["workspace.create", "git.branch"]) m.onOp(op, () => (asked += 1));
		const from = workspaceId;
		for (const [body, field] of [
			[{ worktree: { from, branch: "b" }, title: "t" }, "body.title"],
			[{ worktree: { from, branch: "b", base: " --force" } }, "body.worktree.base"],
			[{ worktree: { from, branch: "-b" } }, "body.worktree.branch"],
		] as const) {
			const res = await call(workspaces.POST, await app(), { body: { computerId, ...body } });
			expect([res.status, res.body.code, res.body.fields], field).toEqual([
				400,
				"invalid_request",
				[field],
			]);
		}
		for (const action of ["create", "switch"]) {
			const res = await call(gitBranchesRoute.POST, await app(), {
				body: { computerId, workspaceId, action, name: "-f" },
			});
			expect([res.body.code, res.body.fields], action).toEqual(["invalid_request", ["body.name"]]);
		}
		expect(asked).toBe(0);
	});

	const DIRTY =
		"git worktree remove: fatal: '/repo.worktrees/x' contains modified or untracked files, use --force to delete it";

	it("keeps a worktree with unsaved work unless told to force it, as the old route does", async () => {
		const { m, computerId, workspaceId } = await withWorkspace();
		const seen: Array<Record<string, unknown>> = [];
		m.onOp("workspace.archive", (args: Record<string, unknown>) => {
			seen.push(args);
			if (args.removeWorktree && !args.force) throw new OpError("backend", DIRTY);
			return {};
		});
		const refused = await call(workspaces.DELETE, await app(), {
			query: q({ computerId, workspaceId, removeWorktree: "true" }),
		});
		expect([refused.status, refused.body.code]).toEqual([409, "worktree_has_changes"]);
		// git's own words, which the web's dialog shows.
		expect(refused.body.details).toEqual({ output: DIRTY });

		const old = await oldPost(
			`/api/v2/code/v1/workspaces/${workspaceId}/archive?device=${computerId}`,
			{ removeWorktree: true }
		);
		expect(old.status).toBe(502);
		expect(await old.text()).toContain("contains modified or untracked files");

		const forced = await call(workspaces.DELETE, await app(), {
			query: q({ computerId, workspaceId, removeWorktree: "true", force: "true" }),
		});
		expect(forced.status).toBe(204);
		expect(seen).toEqual([
			{ workspaceId, removeWorktree: true },
			{ workspaceId, removeWorktree: true },
			{ workspaceId, removeWorktree: true, force: true },
		]);
		expect(await audit(computerId)).toEqual([]);
	});

	it("does not call another failure unsaved work, and says when the computer may have done it", async () => {
		const { m, computerId, workspaceId } = await withWorkspace();
		m.onOp("workspace.archive", () => {
			throw new OpError("backend", "git worktree remove: fatal: it is locked");
		});
		const query = q({ computerId, workspaceId, removeWorktree: "true" });
		const res = await call(workspaces.DELETE, await app(), { query });
		expect(res.body.code).toBe("upstream_error");

		let asked = () => {};
		const received = new Promise<void>((resolve) => (asked = resolve));
		m.onOp("workspace.archive", () => {
			asked();
			return new Promise(() => {});
		});
		const pending = call(workspaces.DELETE, await app(), { query });
		await received;
		m.close();
		expect((await pending).body.code).toBe("computer_did_not_answer");
		await vi.waitFor(async () =>
			expect((await call(workspaces.DELETE, await app(), { query })).body.code).toBe(
				"computer_offline"
			)
		);
	});
});

describe("git", () => {
	it("says what changed without marks to read", async () => {
		const { m, computerId, workspaceId } = await withWorkspace();
		m.onOp("git.status", () => ({
			branch: "(detached)",
			head: "abc",
			detached: true,
			entries: [
				{ path: "m", x: "M", y: "." },
				{ path: "both", x: "A", y: "M" },
				{ path: "new", x: "?", y: "?" },
				{ path: "to", origPath: "from", x: "R", y: "." },
				{ path: "clash", x: "U", y: "U" },
				{ path: "added twice", x: "A", y: "A" },
				{ path: "gone", x: ".", y: "D" },
			],
			truncated: true,
		}));
		const res = await call(gitStatusRoute.GET, await app(), {
			query: q({ computerId, workspaceId }),
		});
		expect(res.body).toEqual({
			detached: true,
			head: "abc",
			truncated: true,
			changes: [
				{ path: "m", staged: "modified", conflicted: false },
				{ path: "both", staged: "added", unstaged: "modified", conflicted: false },
				{ path: "new", unstaged: "untracked", conflicted: false },
				{ path: "to", origPath: "from", staged: "renamed", conflicted: false },
				{ path: "clash", conflicted: true },
				{ path: "added twice", conflicted: true },
				{ path: "gone", unstaged: "deleted", conflicted: false },
			],
		});
	});

	it("gives a file's two sides, and says when it is too large to compare", async () => {
		const { m, computerId, workspaceId } = await withWorkspace();
		const asked: unknown[] = [];
		m.onOp("git.diff", (args: { path: string }) => {
			asked.push(args);
			if (args.path === "big") {
				throw new OpError("too_large", "a file is compared up to 1048576 bytes");
			}
			return {
				path: "a.ts",
				base: "a\n",
				current: "b\n",
				staged: true,
				binary: false,
				newFile: false,
				deleted: false,
				baseName: "HEAD",
			};
		});
		const ids = { computerId, workspaceId };
		const small = await call(gitDiffRoute.GET, await app(), {
			query: q({ ...ids, path: "a.ts", staged: "true" }),
		});
		expect(small.body).toMatchObject({
			before: "a\n",
			after: "b\n",
			comparedWith: "head",
			large: false,
		});
		const big = await call(gitDiffRoute.GET, await app(), {
			query: q({ ...ids, path: "big" }),
		});
		expect(big.body).toMatchObject({ large: true, before: "", after: "", comparedWith: "index" });
		expect(big.body.reason).toContain("a file is compared up to 1048576 bytes");
		expect(asked).toEqual([
			{ workspaceId, path: "a.ts", staged: true },
			{ workspaceId, path: "big", staged: false },
		]);
	});

	it("does not send the computer a path that tries to leave the workspace", async () => {
		const { m, computerId, workspaceId } = await withWorkspace();
		let asked = 0;
		for (const op of ["git.diff", "git.stage"]) m.onOp(op, () => (asked += 1));
		for (const path of ["../secret", "a/../../secret", "/etc/passwd", "..\\secret"]) {
			const diff = await call(gitDiffRoute.GET, await app(), {
				query: q({ computerId, workspaceId, path }),
			});
			expect(diff.body.code, path).toBe("invalid_request");
			const stage = await call(gitStageRoute.POST, await app(), {
				body: { computerId, workspaceId, paths: ["ok", path], staged: true },
			});
			expect(stage.body.code, path).toBe("invalid_request");
		}
		expect(asked).toBe(0);
	});

	it("lists, switches and creates branches", async () => {
		const { m, computerId, workspaceId } = await withWorkspace();
		const seen: unknown[] = [];
		m.onOp("git.branch", (args: unknown) => {
			seen.push(args);
			return { current: "", detached: true, branches: [{ name: "main", current: false }] };
		});
		const list = await call(gitBranchesRoute.GET, await app(), {
			query: q({ computerId, workspaceId }),
		});
		expect(list.body).toEqual({ detached: true, branches: [{ name: "main", current: false }] });
		const made = await call(gitBranchesRoute.POST, await app(), {
			body: { computerId, workspaceId, action: "create", name: "x" },
		});
		expect(made.status).toBe(200);
		expect(seen).toEqual([
			{ workspaceId, action: "list" },
			{ workspaceId, action: "create", name: "x" },
		]);
	});

	it("names why a computer cannot, will not or did not", async () => {
		const older = await withWorkspace({
			machine: { capabilities: { files: true, fileWrite: true } },
			policy: GIT?.policy,
		});
		const denied = await withWorkspace({
			...GIT,
			policy: { ...POLICY, files: "read", fileWrite: "denied" },
		});
		const status = async (ids: { computerId: string; workspaceId: string }) =>
			(
				await call(gitStatusRoute.GET, await app(), {
					query: q({ computerId: ids.computerId, workspaceId: ids.workspaceId }),
				})
			).body.code;
		expect(await status(older)).toBe("not_supported_by_computer");
		const commit = await call(gitCommitRoute.POST, await app(), {
			body: { computerId: denied.computerId, workspaceId: denied.workspaceId, message: "m" },
		});
		expect(commit.body.code).toBe("refused_by_computer");
		denied.m.close();
		await vi.waitFor(async () => expect(await status(denied)).toBe("computer_offline"));
	});
});

describe("the old routes and these", () => {
	const old = (ids: { computerId: string; workspaceId: string }, sub: string, body: unknown) =>
		oldPost(
			`/api/v2/code/v1/workspaces/${ids.workspaceId}/git/${sub}?device=${ids.computerId}`,
			body
		);

	async function both(
		ids: { computerId: string; workspaceId: string },
		sub: string,
		oldBody: unknown,
		handler: typeof gitStageRoute.POST,
		newBody: object
	) {
		await db().codeAudit.deleteMany({});
		const before = await old(ids, sub, oldBody);
		const oldRows = await audit(ids.computerId);
		await db().codeAudit.deleteMany({});
		const after = await call(handler, await app(), {
			body: { computerId: ids.computerId, workspaceId: ids.workspaceId, ...newBody },
		});
		const newRows = await audit(ids.computerId);
		expect(newRows).toEqual(oldRows);
		return { before, after, rows: newRows };
	}

	it("write the same audit rows and ask the computer the same", async () => {
		const ids = await withWorkspace();
		const seen: Array<[string, unknown]> = [];
		let mode: "ok" | "hook" | "nothing" = "ok";
		for (const op of ["git.stage", "git.unstage", "git.commit", "git.branch"]) {
			ids.m.onOp(op, (args: unknown) => {
				seen.push([op, args]);
				if (op === "git.commit" && mode === "hook") {
					throw new OpError("invalid", "the commit did not happen", {
						reason: "timeout",
						output: "style: bad",
					});
				}
				if (op === "git.commit" && mode === "nothing") {
					throw new OpError("invalid", "nothing is staged");
				}
				if (op === "git.commit") return { commit: "abc", summary: "s", output: "lint ok\n" };
				if (op === "git.branch") return { current: "main", detached: false, branches: [] };
				return {};
			});
		}
		const paths = ["a.ts"];
		for (const staged of [true, false]) {
			const { before, after, rows } = await both(
				ids,
				staged ? "stage" : "unstage",
				{ paths },
				gitStageRoute.POST,
				{ paths, staged }
			);
			expect([before.status, after.status]).toEqual([200, 204]);
			expect(rows).toEqual([
				{
					action: staged ? "git.stage" : "git.unstage",
					outcome: "ok",
					workspaceId: ids.workspaceId,
				},
			]);
		}
		const branch = { action: "switch", name: "main" };
		await both(ids, "branch", branch, gitBranchesRoute.POST, branch);

		const message = { message: "m" };
		const ok = await both(ids, "commit", message, gitCommitRoute.POST, message);
		expect(ok.after.body).toEqual({ commit: "abc", summary: "s", output: "lint ok\n" });

		mode = "hook";
		const hook = await both(ids, "commit", message, gitCommitRoute.POST, message);
		expect(hook.before.status).toBe(400);
		expect(superjson.parse(await hook.before.text())).toMatchObject({
			reason: "timeout",
			output: "style: bad",
		});
		expect([hook.after.status, hook.after.body.code]).toEqual([409, "commit_failed"]);
		expect(hook.after.body.details).toEqual({ reason: "timeout", output: "style: bad" });
		expect(hook.rows).toEqual([
			{ action: "git.commit", outcome: "invalid", workspaceId: ids.workspaceId },
		]);

		mode = "nothing";
		const nothing = await both(ids, "commit", message, gitCommitRoute.POST, message);
		expect([nothing.before.status, nothing.after.status]).toEqual([400, 400]);
		expect(nothing.after.body.detail).toBe("nothing is staged");

		for (let i = 0; i < seen.length; i += 2) expect(seen[i + 1]).toEqual(seen[i]);
	});

	it("record a refusal by the computer's galopin the same way", async () => {
		const ids = await withWorkspace({
			machine: { capabilities: { files: true, fileWrite: true } },
			policy: GIT?.policy,
		});
		const body = { message: "m" };
		const { before, after, rows } = await both(ids, "commit", body, gitCommitRoute.POST, body);
		expect([before.status, after.status]).toEqual([403, 409]);
		expect(rows.map((row) => row.action)).toEqual(["git.refused"]);
	});
});
