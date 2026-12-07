import { signJwt } from "./jwt";
import { euroOfficeConfig } from "./config";
import { documentKey, mintLink, type FileScope } from "./tokens";
import { officeExtension } from "./store";

export type EditorMode = "edit" | "view";

export interface EditorSession {
	/** The script the page loads, on the public URL of the server. */
	apiUrl: string;
	/** Everything `new DocsAPI.DocEditor(...)` takes, `token` included. */
	config: Record<string, unknown>;
	/** The session's document key (the server's cache key for this version). */
	key: string;
}

const DOCUMENT_TYPE = { docx: "word", xlsx: "cell", pptx: "slide" } as const;

/**
 * The signed editor configuration for one file version.
 *
 * `type: "mobile"` is the server's phone editor (reflowed, with a pencil button to start editing,
 * so a phone opens in reading); `desktop` is the page layout. The file URL and the callback URL
 * are the two links the SERVER calls, so they start at `callbackBase`, not the browser's origin.
 */
export async function buildEditorSession(options: {
	scope: FileScope;
	mode: EditorMode;
	mobile: boolean;
	lang: "en" | "it";
	dark?: boolean;
	user: { id: string; name: string };
	title?: string;
}): Promise<EditorSession | null> {
	const cfg = euroOfficeConfig();
	const ext = officeExtension(options.scope.name);
	if (!cfg || !ext) return null;
	const { scope, mode } = options;
	const key = documentKey(scope);
	const [fileToken, callbackToken] = await Promise.all([
		mintLink("eo-file", scope),
		mintLink("eo-callback", scope),
	]);
	const edit = mode === "edit";
	const config = {
		documentType: DOCUMENT_TYPE[ext],
		type: options.mobile ? "mobile" : "desktop",
		width: "100%",
		height: "100%",
		document: {
			fileType: ext,
			key,
			title: options.title ?? scope.name,
			url: `${cfg.callbackBase}/euro-office/file/${fileToken}`,
			permissions: {
				edit,
				review: edit,
				comment: edit,
				download: true,
				print: true,
				copy: true,
			},
		},
		editorConfig: {
			mode,
			lang: options.lang,
			callbackUrl: `${cfg.callbackBase}/euro-office/callback/${callbackToken}`,
			user: { id: options.user.id, name: options.user.name },
			customization: {
				// The editor saves into its own session as the user types (`autosave`); its Save button is
				// an explicit "keep this as a version" (`forcesave`): see `commitEditorSave`.
				autosave: true,
				forcesave: true,
				compactHeader: true,
				toolbarHideFileName: true,
				hideRightMenu: true,
				uiTheme: options.dark ? "theme-dark" : "theme-light",
				// Reading on a phone, laying out pages on a desktop.
				...(options.mobile ? {} : { zoom: -2 }),
			},
		},
	};
	const token = await signJwt(config, cfg.secret, { expiresInSeconds: 24 * 60 * 60 });
	return {
		apiUrl: `${cfg.publicUrl}/web-apps/apps/api/documents/api.js`,
		config: { ...config, token },
		key,
	};
}
