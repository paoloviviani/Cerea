import type { z } from "zod";
import type { getScheduleAccessEndpoint } from "#lib/api/v3/schedules.ts";
import { apiV3 } from "#lib/utils/apiV3.ts";

/** `/api/v3/schedules/access`: the user's background access for scheduled chats. */
export type ScheduleGrantStatus = z.output<typeof getScheduleAccessEndpoint.response>;

export async function getScheduleGrant(): Promise<ScheduleGrantStatus> {
	try {
		return await apiV3<ScheduleGrantStatus>("/schedules/access");
	} catch {
		throw new Error("Could not read the background access.");
	}
}

export async function stopScheduleGrant(): Promise<{ disabled: number }> {
	try {
		return await apiV3<{ disabled: number }>("/schedules/access", { method: "DELETE" });
	} catch {
		throw new Error("Could not stop the background access.");
	}
}
