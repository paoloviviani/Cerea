import type { MongoClient } from "mongodb";
import { Database } from "#lib/server/database.ts";
import { activeMigrations } from "./routines";
import { acquireLock, releaseLock, isDBLocked, refreshLock } from "./lock";
import { Semaphores } from "#lib/types/Semaphore.ts";
import { onExit } from "#lib/server/exitHandler.ts";
import { logger } from "#lib/server/logger.ts";

export async function checkAndRunMigrations() {
	const migrations = activeMigrations();
	// make sure all GUIDs are unique
	if (new Set(migrations.map((m) => m._id.toString())).size !== migrations.length) {
		throw new Error("Duplicate migration GUIDs found.");
	}

	logger.debug("[MIGRATIONS] Begin check...");

	// connect to the database
	const connectedClient = await (await Database.getInstance()).getClient().connect();

	// The lock may be held by a live instance, or left behind by a killed one until its TTL removes
	// it. Either way: wait for it to go, then take it and look at what is left to run. A healthy
	// holder leaves nothing behind, so the second instance finds the work done; after a killed one,
	// the restarted process runs what it did not.
	const heldLock = await waitForLock();
	if (!heldLock) return;

	// once here, we have the lock
	// make sure to refresh it regularly while it's running
	const refreshInterval = setInterval(async () => {
		await refreshLock(Semaphores.MIGRATION, heldLock).catch((err) =>
			logger.error(err, "[MIGRATIONS] Could not refresh the lock")
		);
	}, 1000 * 10);

	try {
		await runMigrations(migrations, connectedClient);
	} finally {
		clearInterval(refreshInterval);
		await releaseLock(Semaphores.MIGRATION, heldLock);
	}
}

/**
 * The migrations lock, once it is free, or null when the server stops first. A database error is
 * logged and the wait goes on.
 */
async function waitForLock() {
	let waiting = false;
	let stopped = false;
	const stopListening = onExit(() => {
		stopped = true;
	});
	try {
		while (!stopped) {
			const lockId = await tryLock();
			if (lockId) return lockId;
			await new Promise((resolve) => setTimeout(resolve, 1000));
		}
		return null;
	} finally {
		stopListening();
	}

	async function tryLock() {
		try {
			if (!waiting || !(await isDBLocked(Semaphores.MIGRATION))) {
				const lockId = await acquireLock(Semaphores.MIGRATION);
				if (lockId) return lockId;
				if (!waiting) {
					logger.info(
						"[MIGRATIONS] Another instance already has the lock. Waiting for DB to be unlocked."
					);
					waiting = true;
				}
			}
		} catch (err) {
			if (!stopped) logger.error(err, "[MIGRATIONS] Could not take the lock; trying again");
		}
		return null;
	}
}

/** Runs what has no result yet (and what runs every time). Call it only while holding the lock. */
async function runMigrations(
	migrations: ReturnType<typeof activeMigrations>,
	connectedClient: MongoClient
) {
	// Read under the lock: another instance may have run them since this one started.
	const migrationResults = await (
		await Database.getInstance()
	)
		.getCollections()
		.migrationResults.find()
		.toArray();

	// iterate over all migrations
	for (const migration of migrations) {
		// check if the migration has already been applied
		const shouldRun =
			migration.runEveryTime ||
			!migrationResults.find((m) => m._id.toString() === migration._id.toString());

		// check if the migration has already been applied
		if (!shouldRun) {
			logger.debug(`[MIGRATIONS] "${migration.name}" already applied. Skipping...`);
		} else {
			// otherwise all is good and we can run the migration
			logger.debug(
				`[MIGRATIONS] "${migration.name}" ${
					migration.runEveryTime ? "should run every time" : "not applied yet"
				}. Applying...`
			);

			await (await Database.getInstance()).getCollections().migrationResults.updateOne(
				{ _id: migration._id },
				{
					$set: {
						name: migration.name,
						status: "ongoing",
					},
				},
				{ upsert: true }
			);

			const session = connectedClient.startSession();
			let result = false;

			try {
				await session.withTransaction(async () => {
					result = await migration.up(await Database.getInstance());
				});
			} catch (e) {
				logger.error(e, `[MIGRATIONS]  "${migration.name}" failed!`);
			} finally {
				await session.endSession();
			}

			await (await Database.getInstance()).getCollections().migrationResults.updateOne(
				{ _id: migration._id },
				{
					$set: {
						name: migration.name,
						status: result ? "success" : "failure",
					},
				},
				{ upsert: true }
			);
		}
	}

	logger.debug("[MIGRATIONS] All migrations applied. Releasing lock");
}
