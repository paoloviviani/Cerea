/** Every public endpoint. A route file under `/api/v3` serves one of these, and the reverse. */
import { revokeEndpoint, tokenEndpoint } from "./auth.ts";
import type { Endpoint } from "./define.ts";
import { discoveryEndpoint } from "./discovery.ts";
import { meEndpoint } from "./me.ts";
import { openApiEndpoint } from "./openapi.ts";
// Models, settings and dictation.
import { listBillingAccountsEndpoint, listDocumentReadersEndpoint } from "./billing.ts";
import { listConnectorsEndpoint, updateConnectorEndpoint } from "./connectors.ts";
import {
	createCustomModelEndpoint,
	deleteCustomModelEndpoint,
	getCustomModelEndpoint,
	listCustomModelsEndpoint,
	updateCustomModelEndpoint,
} from "./customModels.ts";
import { listModelsEndpoint } from "./models.ts";
import { listProjectsEndpoint } from "./projects.ts";
import { getSettingsEndpoint, updateSettingsEndpoint } from "./settings.ts";
import { createTranscriptionEndpoint } from "./transcriptions.ts";

export const ENDPOINTS: readonly Endpoint[] = [
	discoveryEndpoint,
	meEndpoint,
	openApiEndpoint,
	tokenEndpoint,
	revokeEndpoint,
	// Models, settings and dictation.
	listModelsEndpoint,
	listCustomModelsEndpoint,
	createCustomModelEndpoint,
	getCustomModelEndpoint,
	updateCustomModelEndpoint,
	deleteCustomModelEndpoint,
	getSettingsEndpoint,
	updateSettingsEndpoint,
	listBillingAccountsEndpoint,
	listDocumentReadersEndpoint,
	createTranscriptionEndpoint,
	// Connectors and projects.
	listConnectorsEndpoint,
	updateConnectorEndpoint,
	listProjectsEndpoint,
];
