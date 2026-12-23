/** A computer as `GET /api/v3/computers?include=agents` lists one that runs agents. */
export const agentComputer = (id: string, more: Record<string, unknown> = {}, detail = {}) => ({
	id,
	name: id,
	machineId: `m-${id}`,
	kind: "computer",
	pending: false,
	enrollAgain: null,
	online: true,
	lastSeenAt: "2026-01-02T00:00:00.000Z",
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-02T00:00:00.000Z",
	agents: {
		used: true,
		neverReview: false,
		detail: {
			machineId: `m-${id}`,
			engines: [{ id: "opencode", version: "1", capabilities: { compact: true } }],
			capabilities: { files: true },
			policy: {
				files: "read",
				fileWrite: "denied",
				terminal: "allowed",
				agentTools: "allowed",
				permissionCeiling: { bash: "ask" },
			},
			credential: "ok",
			...detail,
		},
	},
	...more,
});
