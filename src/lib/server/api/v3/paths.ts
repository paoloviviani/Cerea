import { base } from "#lib/utils/base.ts";
import { API_PATH } from "#lib/api/v3/version.ts";

/**
 * Whether a request is for the public API. The route id is checked too, because a percent-encoded
 * path reaches the same route as the plain one.
 */
export function isPublicApiRequest(pathname: string, routeId: string | null): boolean {
	const prefix = `${base}${API_PATH}`;
	return (
		pathname === prefix ||
		pathname.startsWith(`${prefix}/`) ||
		(routeId?.startsWith(`${API_PATH}/`) ?? false)
	);
}
