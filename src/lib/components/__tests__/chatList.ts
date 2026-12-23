/** A page of `GET /api/v3/conversations`, from the few fields a spec cares about. */
export const chatListBody = (
	rows: { id: string; title: string; updatedAt: string; [field: string]: unknown }[],
	nextCursor: string | null = null
) => ({
	items: rows.map((row) => ({
		titleByUser: false,
		model: "",
		projectId: null,
		unread: false,
		archivedAt: null,
		lastActivityAt: row.updatedAt,
		...row,
	})),
	nextCursor,
});
