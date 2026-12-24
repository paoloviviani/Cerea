import { describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import { OpError } from "#lib/types/machineProtocol.ts";
import type { MachineLink } from "#lib/server/code/machines.ts";
import { collections } from "#lib/server/database.ts";
import { deleteCodeSession, deleteCodeSessionForPanel, isDeleteUnconfirmed } from "./deleteSession";

const device = (...ids: string[]) => ({
	_id: new ObjectId(),
	userId: new ObjectId(),
	backends: ids.map((id) => ({ id })) as never,
});

const link = (sessionDelete: () => Promise<unknown>) =>
	({ sessionDelete: vi.fn(sessionDelete) }) as unknown as MachineLink;

describe("deleteCodeSession", () => {
	it("takes a confirmed answer on any engine", async () => {
		const outcome = await deleteCodeSession(
			link(async () => ({ confirmed: true })),
			device("acp:goose"),
			"s1"
		);
		expect(outcome).toBe("deleted");
	});

	it("forgets the session's chat and connectors, for a next session under the same id", async () => {
		const goose = device("acp:goose");
		const row = (sessionId: string) => ({
			_id: new ObjectId(),
			userId: goose.userId,
			deviceId: goose._id.toHexString(),
			sessionId,
			off: ["x"],
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		await collections.codeSessionConnectors.insertMany([row("s1"), row("s2")] as never);
		await collections.agentSessionChats.insertMany([row("s1"), row("s2")] as never);
		await deleteCodeSession(
			link(async () => ({ confirmed: true })),
			goose,
			"s1"
		);
		const mine = { deviceId: goose._id.toHexString() };
		const left = [
			...(await collections.codeSessionConnectors.find(mine).toArray()),
			...(await collections.agentSessionChats.find(mine).toArray()),
		];
		expect(left.map((r) => r.sessionId)).toEqual(["s2", "s2"]);
	});

	it("takes an older galopin's empty answer on opencode only", async () => {
		const empty = link(async () => ({}));
		expect(await deleteCodeSession(empty, device("opencode"), "s1")).toBe("deleted");
		for (const ids of [["acp:goose"], ["opencode", "acp:x"], []]) {
			const err = await deleteCodeSession(empty, device(...ids), "s1").catch((e) => e);
			expect(isDeleteUnconfirmed(err)).toBe(true);
			expect((err as Error).message).toContain("may come back");
		}
	});

	it("says in plain words to the panel that a lost answer says nothing", async () => {
		const lost = link(async () => {
			throw new OpError("unavailable", "Timed out waiting for session.delete to answer.", {
				linkLost: true,
			});
		});
		await expect(deleteCodeSessionForPanel(lost, device("opencode"), "s1")).rejects.toThrow(
			"not known whether the session was deleted"
		);
	});

	it("tells the panel nothing was deleted when the session could not be looked up", async () => {
		const unlisted = link(async () => {
			throw new OpError("unavailable", "not all listed", { reason: "listing_incomplete" });
		});
		await expect(deleteCodeSessionForPanel(unlisted, device("opencode"), "s1")).rejects.toThrow(
			"so it was not deleted"
		);
	});
});
