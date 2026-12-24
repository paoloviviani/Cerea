import { beforeAll, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { createOrReuseSession } from "#lib/server/code/agentSessions.ts";
import type { MachineLink } from "#lib/server/code/machines.ts";
import { collections, ready } from "#lib/server/database.ts";

describe("a new session under an earlier session's id", () => {
	beforeAll(async () => {
		await ready;
	});

	it("starts with neither that session's chat nor its connectors", async () => {
		const userId = new ObjectId();
		const deviceId = new ObjectId().toHexString();
		const row = (sessionId: string) => ({
			_id: new ObjectId(),
			userId,
			deviceId,
			sessionId,
			off: ["x"],
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		await collections.codeSessionConnectors.insertMany([row("s1"), row("s2")] as never);
		await collections.agentSessionChats.insertMany([row("s1"), row("s2")] as never);
		const link = { sessionCreate: async () => ({ session: { id: "s1" } }) };
		await createOrReuseSession(link as unknown as MachineLink, {
			owner: { userId, deviceId },
			workspaceId: "ws1",
			title: "New",
		});
		const left = [
			...(await collections.codeSessionConnectors.find({ deviceId }).toArray()),
			...(await collections.agentSessionChats.find({ deviceId }).toArray()),
		];
		expect(left.map((r) => r.sessionId)).toEqual(["s2", "s2"]);
	});
});
