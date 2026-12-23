import { describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import { OpError } from "#lib/types/machineProtocol.ts";
import type { MachineLink } from "#lib/server/code/machines.ts";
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
