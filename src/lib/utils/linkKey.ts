/**
 * The form two spellings of one web page share, so that the server (which decides what a chat saw)
 * and the page (which marks the links) compare addresses the same way. See docs/dev/link-check.md.
 */

export const TRACKING =
	/^(?:utm_.*|gclid|dclid|gbraid|wbraid|fbclid|msclkid|yclid|igshid|mc_cid|mc_eid)$/i;
const RESERVED =
	/(?:^|\.)(?:example\.(?:com|org|net)|example|test|invalid|local|localhost|internal)$/;
const PRIVATE_IPV4 =
	/^(?:0|10|127)(?:\.\d+){3}$|^169\.254(?:\.\d+){2}$|^192\.168(?:\.\d+){2}$|^172\.(?:1[6-9]|2\d|3[01])(?:\.\d+){2}$|^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.\d+){2}$/;
const PLAIN = /[A-Za-z0-9\-._~!'()*,:@]/;

/** `%7E` and `~` are one character; other escapes are upper-cased. Malformed ones stay. */
const normalised = (text: string): string =>
	text.replace(/%[0-9a-f]{2}/gi, (escape) => {
		const char = String.fromCharCode(parseInt(escape.slice(1), 16));
		return PLAIN.test(char) ? char : escape.toUpperCase();
	});

/** In a query these are spelled either way. `%26`, `%3D`, `%2B` and `%23` are not `&=+#`. */
const queryPair = (pair: string): string =>
	normalised(pair.replaceAll("+", "%20")).replace(/%(?:2F|3B|24|5B|5D)/g, decodeURIComponent);

/** The address a `【…】` chip names, for the page that draws it and the server that checks it. */
export function chipUrl(inner: string): string | undefined {
	const url = /https?:\/\/[^\s†|】]+/i.exec(inner)?.[0];
	if (!url) return undefined;
	let end = url.length;
	while (end > 0 && ".,;".includes(url[end - 1])) end -= 1;
	return url.slice(0, end);
}

function decoded(text: string): string {
	try {
		return decodeURIComponent(text);
	} catch {
		return text;
	}
}

function withoutTrailingSlashes(path: string): string {
	let end = path.length;
	while (end > 0 && path[end - 1] === "/") end -= 1;
	return path.slice(0, end);
}

const arxivKey = (id: string) =>
	`https://arxiv.org/abs/${id.replace(/\.pdf$/i, "").replace(/v\d+$/i, "")}`;

/** A YouTube video by any of its addresses; other parameters, such as a time, are dropped. */
function videoKey(host: string, path: string, query: URLSearchParams): string | undefined {
	let id: string | null | undefined;
	if (host === "youtu.be") id = path.slice(1);
	else if (host === "youtube.com" || host === "m.youtube.com") {
		id = path === "/watch" ? query.get("v") : /^\/(?:embed|shorts)\/([^/]+)$/.exec(path)?.[1];
	}
	// `/embed/videoseries` is a playlist.
	return id && /^[\w-]{11}$/.test(id) && id !== "videoseries"
		? `https://youtube.com/watch?v=${id}`
		: undefined;
}

/** Null for what is not judged: not a web page on the public internet. */
export function linkKey(href: string): string | null {
	if (!/^\s*https?:\/\//i.test(href)) return null;
	let url: URL;
	try {
		url = new URL(href);
	} catch {
		return null;
	}
	let host = url.hostname.replace(/\.$/, "").replace(/^www\./, "");
	if (!host.includes(".") || RESERVED.test(host) || PRIVATE_IPV4.test(host)) return null;
	if (host === "dx.doi.org") host = "doi.org";
	let path = withoutTrailingSlashes(normalised(url.pathname));
	const video = videoKey(host, path, url.searchParams);
	if (video) return video;
	if (host === "doi.org") {
		// A DOI is not case-sensitive, and is written with its characters escaped or not.
		path = decoded(path).toLowerCase();
		if (path.startsWith("/10.48550/arxiv.")) return arxivKey(path.slice(16));
	}
	if (host === "arxiv.org" || host === "export.arxiv.org") {
		const paper = /^\/(?:abs|pdf|html)\/(.+)$/.exec(path);
		if (paper) return arxivKey(paper[1]);
	}
	const query = url.search
		.slice(1)
		.split("&")
		.filter((pair) => pair && !TRACKING.test(pair.split("=", 1)[0]))
		.map(queryPair)
		.join("&");
	const port = url.port ? `:${url.port}` : "";
	return `https://${host}${port}${path}${query ? `?${query}` : ""}`;
}
