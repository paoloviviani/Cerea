/**
 * Padding of stream data, so that the length of an event does not show what is in it: the data is
 * brought to the next multiple of `BUCKET` bytes with a `pad` field a client ignores. The text
 * itself stays exact.
 */
import { wellFormedJson } from "./wellFormedJson.ts";

export const BUCKET = 128;

/** `wellFormed`: as the stream's own option, since the data is measured as it will be written. */
export function padded<T extends object>(
	data: T,
	{ wellFormed = true }: { wellFormed?: boolean } = {}
): T & { pad: string } {
	const json = JSON.stringify({ ...data, pad: "" });
	const length = Buffer.byteLength(wellFormed ? wellFormedJson(json) : json);
	return { ...data, pad: "x".repeat((BUCKET - (length % BUCKET)) % BUCKET) };
}
