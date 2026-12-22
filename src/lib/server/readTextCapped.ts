/**
 * The body as text, or null when it is larger than `maxBytes` or cannot be read. It is counted as it
 * arrives, whatever `Content-Length` says, and the rest of a larger one is never read.
 *
 * The stream is left, not cancelled: cancelling it destroys the connection in SvelteKit's Node
 * adapter, so the answer would never arrive. The adapter discards the rest once it has answered.
 */
export async function readTextCapped(request: Request, maxBytes: number): Promise<string | null> {
	const declared = Number(request.headers.get("content-length") ?? 0);
	if (declared > maxBytes) return null;
	if (!request.body) return "";
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > maxBytes) {
				reader.releaseLock();
				return null;
			}
			chunks.push(value);
		}
	} catch {
		return null;
	}
	return new TextDecoder().decode(Buffer.concat(chunks));
}
