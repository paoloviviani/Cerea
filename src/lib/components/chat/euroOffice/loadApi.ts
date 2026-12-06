/** The part of the Document Server's `DocsAPI` the pane uses. */
export interface DocEditorHandle {
	destroyEditor: () => void;
}

export interface DocsApiGlobal {
	DocEditor: new (elementId: string, config: Record<string, unknown>) => DocEditorHandle;
}

declare global {
	interface Window {
		DocsAPI?: DocsApiGlobal;
	}
}

const loading = new Map<string, Promise<DocsApiGlobal>>();

/** Load the server's `api.js` once per URL and resolve with its `DocsAPI`. */
export function loadEuroOfficeApi(apiUrl: string): Promise<DocsApiGlobal> {
	const cached = loading.get(apiUrl);
	if (cached) return cached;
	const promise = new Promise<DocsApiGlobal>((resolve, reject) => {
		if (window.DocsAPI) return resolve(window.DocsAPI);
		const script = document.createElement("script");
		script.src = apiUrl;
		script.async = true;
		script.onload = () =>
			window.DocsAPI ? resolve(window.DocsAPI) : reject(new Error("DocsAPI missing"));
		script.onerror = () => reject(new Error("api.js did not load"));
		document.head.appendChild(script);
	});
	// A failed load is tried again on the next open.
	promise.catch(() => loading.delete(apiUrl));
	loading.set(apiUrl, promise);
	return promise;
}
