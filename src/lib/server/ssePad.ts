/**
 * Padding of stream data, so that the length of an event does not show what is in it: the data is
 * brought to the next multiple of `BUCKET` bytes with a `pad` field a client ignores. The text
 * itself stays exact.
 */
import { wellFormedJson } from "./wellFormedJson.ts";

export const BUCKET = 128;

export function padded<T extends object>(data: T): T & { pad: string } {
	// Measured as it is sent by a stream that writes half a pair as U+FFFD.
	const length = Buffer.byteLength(wellFormedJson(JSON.stringify({ ...data, pad: "" })));
	return { ...data, pad: "x".repeat((BUCKET - (length % BUCKET)) % BUCKET) };
}
