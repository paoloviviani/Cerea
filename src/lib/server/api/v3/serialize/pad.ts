/**
 * Padding of stream data, so that the length of an event does not show what is in it: the data is
 * brought to the next multiple of `BUCKET` bytes with a `pad` field a client ignores. A field of
 * its own leaves the text exact, and plain ASCII makes a byte of padding one byte on the wire.
 */
export const BUCKET = 128;

export function padded<T extends object>(data: T): T & { pad: string } {
	const length = Buffer.byteLength(JSON.stringify({ ...data, pad: "" }));
	return { ...data, pad: "x".repeat((BUCKET - (length % BUCKET)) % BUCKET) };
}
