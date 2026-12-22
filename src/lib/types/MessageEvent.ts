import type { OwnerKey } from "#lib/types/OwnerKey.ts";
import type { Session } from "./Session";
import type { Timestamps } from "./Timestamps";

export interface MessageEvent extends Pick<Timestamps, "createdAt"> {
	userId: OwnerKey | Session["sessionId"];
	ip?: string;
	expiresAt: Date;
	type: "message" | "export";
}
