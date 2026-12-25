import type {
	createShareEndpoint,
	listSharesEndpoint,
	PublicLinkItem,
} from "#lib/api/v3/account.ts";
import type { listConversationFilesEndpoint } from "#lib/api/v3/files.ts";
import { apiV3 } from "#lib/utils/apiV3.ts";
import { base } from "#lib/utils/base.ts";
import type { z } from "zod";

/** One link as the API lists it (never the token). Administration's list names the owner too. */
export type ShareLink = PublicLinkItem & { ownerId?: string; ownerName?: string };

export type ShareExpiry = 7 | 30 | 90 | null;

async function call<T>(path: string, init?: RequestInit): Promise<T> {
	const res = await fetch(`${base}${path}`, {
		...init,
		headers: init?.body ? { "Content-Type": "application/json" } : undefined,
	});
	if (!res.ok) {
		const body = await res.json().catch(() => null);
		throw new Error(body?.message ?? body?.error ?? `HTTP ${res.status}`);
	}
	return (await res.json()) as T;
}

/** Every page of a v3 list. */
async function allPages<P extends { nextCursor: string | null }>(path: string, limit: number) {
	const pages: P[] = [];
	let cursor: string | null = null;
	do {
		const query = new URLSearchParams({ limit: String(limit), ...(cursor ? { cursor } : {}) });
		const page: P = await apiV3<P>(`${path}?${query}`);
		pages.push(page);
		cursor = page.nextCursor;
	} while (cursor);
	return pages;
}

export async function listShares() {
	type Page = z.input<typeof listSharesEndpoint.response>;
	const pages = await allPages<Page>("/shares", 500);
	return { enabled: pages[0].enabled, data: pages.flatMap((page) => page.items) };
}

/**
 * The ids `createShare` names a produced file by, found by the name and digest the panel holds (a
 * version's `contentKey`). An attached file has no such version to share.
 */
export async function fileShareIds(conversationId: string, name: string, sha256: string) {
	type Page = z.input<typeof listConversationFilesEndpoint.response>;
	const pages = await allPages<Page>(
		`/conversations/${encodeURIComponent(conversationId)}/files`,
		100
	);
	for (const file of pages.flatMap((page) => page.items)) {
		// Only what a run or a tool made can be shared.
		const version = file.versions.find(
			(v) => v.id.startsWith("fver_") && v.name === name && v.contentKey === sha256
		);
		if (version) return { fileId: file.id, versionId: version.id };
	}
	return null;
}

export const createShare = (body: z.input<typeof createShareEndpoint.body>) =>
	apiV3<{ share: ShareLink; url: string }>("/shares", { method: "POST", body });

export const updateShare = (
	id: string,
	body: {
		audience?: "signed_in" | "anyone";
		expiryDays?: ShareExpiry;
		toLatest?: boolean;
		messageId?: string;
		rotate?: boolean;
	}
) =>
	apiV3<{ share: ShareLink; url?: string }>(`/shares/${encodeURIComponent(id)}`, {
		method: "PATCH",
		body,
	});

export const revokeShare = (id: string) =>
	apiV3(`/shares/${encodeURIComponent(id)}`, { method: "DELETE" });

export const listAdminShares = () =>
	call<{ enabled: boolean; envDefault: boolean; onAppOrigin: boolean; data: ShareLink[] }>(
		"/api/v2/admin/shares"
	);

export const setAdminSharing = (enabled: boolean) =>
	call<{ enabled: boolean }>("/api/v2/admin/shares", {
		method: "PATCH",
		body: JSON.stringify({ enabled }),
	});

export const adminRevokeShare = (id: string) =>
	call<{ ok: true }>(`/api/v2/admin/shares/${id}`, { method: "DELETE" });
