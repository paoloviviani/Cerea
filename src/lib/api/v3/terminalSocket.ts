/**
 * The terminal's WebSocket (`docs/dev/public-api-terminals.md`): its address and its JSON
 * messages. Shared code: no server imports. Terminal bytes are binary frames, not described here.
 */
import { z } from "zod";

/** `${base}` + this + `?ticket=…&from=…`. The old `/api/v2/code/terminal` speaks the same. */
export const TERMINAL_CONNECT_PATH = "/api/v3/terminals/connect";

/** The close code when the access behind an open socket ends. */
export const TERMINAL_CLOSE_ACCESS_ENDED = 4403;

/**
 * The close code when an app's socket has had its time: get a new ticket and connect again with
 * `from`. Asking for the ticket checks the access anew.
 */
export const TERMINAL_CLOSE_RECONNECT = 4408;

const size = z.number().int().min(1).max(2000);

/** App to server. Unknown fields are ignored, and so is a message that does not fit. */
export const terminalClientMessage = z.object({
	t: z.literal("resize"),
	cols: size,
	rows: size,
	claim: z.boolean().optional().catch(undefined),
});

/** Server to app. Kinds may be added: an app ignores a `t` it does not know. */
export const terminalServerMessage = z.discriminatedUnion("t", [
	z.object({ t: z.literal("reset"), prelude: z.string() }),
	z.object({ t: z.literal("exit"), code: z.number().int() }),
	z.object({ t: z.literal("machine-offline") }),
	z.object({ t: z.literal("machine-online") }),
]);

export type TerminalServerMessage = z.infer<typeof terminalServerMessage>;
