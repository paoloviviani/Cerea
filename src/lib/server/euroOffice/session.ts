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

/**
 * What the editor shows around the page. Tried against the v9.3.8 build (docs/dev/euro-office.md):
 * `compactToolbar` folds the toolbar behind the tabs, `hideRulers` works, `layout.leftMenu` and
 * `layout.rightMenu` (`mode: false`) take the side bars away where `hideRightMenu` alone did not, and
 * `toolbarNoTabs` has no effect in this build, so the desktop layout is the tabs in the header row with the
 * toolbar behind them. Reading (`mode: "view"`) is one header row whatever is asked.
 */
export function layoutCustomization(layout: "desktop" | "mobile"): Record<string, unknown> {
	if (layout === "desktop") {
		return {
			compactHeader: true,
			compactToolbar: true,
			toolbarHideFileName: true,
			hideRulers: true,
			hideRightMenu: true,
			// `hideRightMenu` alone left both side bars in the v9.3.8 build; these two take them away.
			layout: { leftMenu: { mode: false }, rightMenu: { mode: false } },
		};
	}
	return {
		compactHeader: true,
		toolbarHideFileName: true,
		hideRightMenu: true,
		// v9.3.8 (api.js `correct_app_type`): without this a "desktop" flag the editor's own desktop-mode
		// button left in the page's localStorage opens every `type: "mobile"` editor as the desktop one.
		// The button itself stays (the mobile bundle shows it whenever the device is not a phone);
		// the page handles its `onSwitchEditorType` event instead.
		mobile: { disableForceDesktop: true },
	};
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
				// No "New: ..." feature tips on first open (v9.3.8: `features.featuresTips`; the flat
				// `featuresTips` is ignored there).
				features: { featuresTips: false },
				uiTheme: options.dark ? "theme-dark" : "theme-light",
				// Reading on a phone, laying out pages on a desktop.
				...(options.mobile ? {} : { zoom: -2 }),
				...layoutCustomization(options.mobile ? "mobile" : "desktop"),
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
