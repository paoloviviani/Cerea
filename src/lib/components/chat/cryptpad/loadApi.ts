/** The part of CryptPad's integration API (`cryptpad-api.js`, MIT) the pane uses. */
export type CryptpadApi = (
	cryptpadUrl: string,
	containerId: string,
	config: Record<string, unknown>
) => Promise<unknown>;

interface ApiWindow {
	CryptPadAPI?: CryptpadApi;
	DocsAPI?: unknown;
}

const loading = new Map<string, Promise<CryptpadApi>>();

function pick(): CryptpadApi | undefined {
	const w = window as unknown as ApiWindow;
	return (
		w.CryptPadAPI ?? (typeof w.DocsAPI === "function" ? (w.DocsAPI as CryptpadApi) : undefined)
	);
}

/** Load CryptPad's `cryptpad-api.js` once per URL and resolve with its entry function. */
export function loadCryptpadApi(apiUrl: string): Promise<CryptpadApi> {
	const cached = loading.get(apiUrl);
	if (cached) return cached;
	const promise = new Promise<CryptpadApi>((resolve, reject) => {
		const existing = pick();
		if (existing) return resolve(existing);
		const script = document.createElement("script");
		script.src = apiUrl;
		script.async = true;
		script.onload = () => {
			const api = pick();
			api ? resolve(api) : reject(new Error("CryptPad API missing"));
		};
		script.onerror = () => reject(new Error("cryptpad-api.js did not load"));
		document.head.appendChild(script);
	});
	promise.catch(() => loading.delete(apiUrl));
	loading.set(apiUrl, promise);
	return promise;
}
