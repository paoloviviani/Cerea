/** Every public endpoint. A route file under `/api/v3` serves one of these, and the reverse. */
import { revokeEndpoint, tokenEndpoint } from "./auth.ts";
import type { Endpoint } from "./define.ts";
import { discoveryEndpoint } from "./discovery.ts";
import {
	getConversationFileEndpoint,
	getFileVersionContentEndpoint,
	listConversationFilesEndpoint,
} from "./files.ts";
import { meEndpoint } from "./me.ts";
import { openApiEndpoint } from "./openapi.ts";
import {
	appendUploadEndpoint,
	createUploadEndpoint,
	deleteUploadEndpoint,
	getUploadEndpoint,
	headUploadEndpoint,
} from "./uploads.ts";

export const ENDPOINTS: readonly Endpoint[] = [
	discoveryEndpoint,
	meEndpoint,
	openApiEndpoint,
	tokenEndpoint,
	revokeEndpoint,
	// Files and uploads.
	listConversationFilesEndpoint,
	getConversationFileEndpoint,
	getFileVersionContentEndpoint,
	createUploadEndpoint,
	getUploadEndpoint,
	headUploadEndpoint,
	appendUploadEndpoint,
	deleteUploadEndpoint,
];
