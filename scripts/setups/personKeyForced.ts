/**
 * A server test run with the person-key re-key forced on (ADR 0161), to find what breaks before it is
 * turned on:
 *
 *   PERSON_KEY_FORCE=running npx vitest run --project=server src/lib/server src/routes
 *   PERSON_KEY_FORCE=done    npx vitest run --project=server src/lib/server src/routes
 *
 * Specs that manage the re-key's state themselves (`*PersonKey*`, `rekey*`, `planCoverage`) are left
 * alone, as are specs that replace the database with a stub. For the others:
 * - every user a spec or helper inserts gets a gateway id (so that they are mappable);
 * - in `done`, the owner fields of the rows a spec or helper inserts are written as the person key,
 *   which is what a finished migration leaves;
 * - a spec's own filter by account id matches the person key too, so that what a spec reads back to
 *   check is found under either: this run looks for what the *application* fails to find;
 * - application writes of an account id into an owner field are collected and written to
 *   `$PERSON_KEY_FORCE_LOG` (default `/tmp/person-key-writes.log`).
 *
 * Loaded by `vitest-setup-server.ts` only. The switches it uses refuse outside a test run.
 */
import { appendFileSync } from "node:fs";
import { basename } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect } from "vitest";
import { ObjectId, type Db, type Document } from "mongodb";

const OWN_STATE = /personKey|PersonKey|rekey|planCoverage|ownerWriteGuard/;
/** Specs about who has which gateway id: what they leave out of a user is the point of the test. */
const OWN_IDENTITIES =
	/^(gatewayLogin|gatewaySession|erasure|mergeChatUsers|updateUser\.gateway)\./;

export function forcePersonKey(state: "running" | "done"): void {
	const log = process.env.PERSON_KEY_FORCE_LOG ?? "/tmp/person-key-writes.log";
	let personKey: typeof import("../../src/lib/server/identity/personKey") | undefined;
	let guard: import("../../src/lib/server/identity/ownerWriteGuard.testHelpers").OwnerWriteGuard;
	/** Hex `_id` -> gateway id of every user a spec inserted: filters are rewritten without a read. */
	const keys = new Map<string, string>();

	function onSpecFilter(_name: string, fields: ReadonlySet<string>, filter: unknown): unknown {
		if (!filter || typeof filter !== "object") return filter;
		const out: Document = { ...(filter as Document) };
		for (const [field, value] of Object.entries(out)) {
			if ((field === "$or" || field === "$and") && Array.isArray(value)) {
				out[field] = value.map((f) => onSpecFilter(_name, fields, f));
			} else if (fields.has(field) && value instanceof ObjectId && field !== "_id") {
				const key = keys.get(value.toHexString());
				if (key) out[field] = { $in: [value, key] };
			}
		}
		return out;
	}

	async function onSeed(name: string, docs: Document[], db: Db): Promise<void> {
		const { PERSON_KEY_PLAN } = await import("../../src/lib/server/identity/personKeyPlan");
		for (const doc of docs) {
			if (name === "users") {
				const own = OWN_IDENTITIES.test(basename(expect.getState().testPath ?? ""));
				if (!own && !doc.gatewayUserId && !doc.mergedInto) {
					doc._id ??= new ObjectId();
					doc.gatewayUserId = `gw-${doc._id}`;
				}
				if (doc.gatewayUserId) {
					doc._id ??= new ObjectId();
					keys.set(String(doc._id), doc.gatewayUserId as string);
				}
				continue;
			}
			if (state !== "done") continue;
			for (const entry of Object.values(PERSON_KEY_PLAN)) {
				if (!Array.isArray(entry)) continue;
				for (const t of entry) {
					if (t.collection !== name || t.blob || t.cas || t.idKeyed || t.type !== "objectId") {
						continue;
					}
					const path = t.field.split(".");
					const last = path.pop() as string;
					const at = path.reduce<Document | undefined>((o, k) => o?.[k], doc);
					if (!(at?.[last] instanceof ObjectId)) continue;
					const user = await db.collection("users").findOne({ _id: at[last] });
					if (user?.gatewayUserId) at[last] = user.gatewayUserId;
				}
			}
		}
	}

	/** False for a spec that replaces `database.ts` with a stub: nothing there to force. */
	async function hasRealDatabase(): Promise<boolean> {
		try {
			const database = await import("../../src/lib/server/database");
			await database.ready;
			return Boolean(database.collections.users?.collectionName);
		} catch {
			// A mock without that export throws on reading it.
			return false;
		}
	}

	let forced = 0;
	afterAll(() => {
		appendFileSync(`${log}.count`, `${forced}\t${expect.getState().testPath}\n`);
	});

	const install = async () => {
		if (OWN_STATE.test(basename(expect.getState().testPath ?? ""))) return;
		if (!(await hasRealDatabase())) return;
		personKey = await import("../../src/lib/server/identity/personKey");
		personKey.forcePersonKeyStateForTests(state);
		if (guard) return;
		const { installOwnerWriteGuard } =
			await import("../../src/lib/server/identity/ownerWriteGuard.testHelpers");
		guard = installOwnerWriteGuard({
			active: () => personKey?.forcedPersonKeyStateForTests() !== undefined,
			onSeed,
			onSpecFilter,
			upsertTakes: state === "done" ? "personKey" : "userId",
		});
	};
	beforeAll(install);
	beforeEach(install);
	afterEach(() => {
		if (!guard) return;
		if (personKey?.forcedPersonKeyStateForTests()) forced++;
		for (const violation of guard.violations) {
			appendFileSync(
				log,
				`${violation}\t${expect.getState().testPath}\t${expect.getState().currentTestName}\n`
			);
		}
		guard.violations.clear();
	});
}
