/** A computer's terminal, as `/api/v3/terminals` answers it. */
import type { TerminalItem } from "#lib/api/v3/terminals.ts";
import type { Terminal } from "#lib/types/machineProtocol.ts";

/* Every wire field is sent or named here as left out, so that a new one fails `npm run check`.
 * `pid` means nothing away from the computer; `offset` and `viewers` change with every byte and
 * attach, and a client learns its offset from the socket. `title` is sent as `name`. */
type AssertNever<T extends never> = T;
export type TerminalIsMapped = AssertNever<
	Exclude<keyof Terminal, keyof TerminalItem | "title" | "pid" | "offset" | "viewers">
>;

export function terminalItem(t: Terminal): TerminalItem {
	return {
		id: t.id,
		workspaceId: t.workspaceId,
		name: t.title,
		cwd: t.cwd,
		shell: t.shell,
		cols: t.cols,
		rows: t.rows,
		createdAt: t.createdAt,
		state: t.state,
		...(t.exitCode !== undefined ? { exitCode: t.exitCode } : {}),
		...(t.signal ? { signal: t.signal } : {}),
	};
}
