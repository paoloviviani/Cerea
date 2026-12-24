/** Every public endpoint. A route file under `/api/v3` serves one of these, and the reverse. */
import { answerApprovalEndpoint, listApprovalsEndpoint } from "./approvals.ts";
import { answerCodeRunEndpoint, pauseCodeRunEndpoint } from "./codeRuns.ts";
import { revokeEndpoint, tokenEndpoint } from "./auth.ts";
import {
	createConversationEndpoint,
	deleteAllConversationsEndpoint,
	deleteConversationEndpoint,
	deleteMessageEndpoint,
	getConversationEndpoint,
	listConversationsEndpoint,
	messageCostEndpoint,
	regenerateTitleEndpoint,
	updateConversationEndpoint,
} from "./conversations.ts";
import type { Endpoint } from "./define.ts";
import { discoveryEndpoint } from "./discovery.ts";
import {
	getConversationFileEndpoint,
	getFileVersionContentEndpoint,
	listConversationFilesEndpoint,
} from "./files.ts";
import { meEndpoint } from "./me.ts";
import { listMessagesEndpoint } from "./messages.ts";
import { sendMessageEndpoint, stopReplyEndpoint, wakeReplyEndpoint } from "./send.ts";
import { openApiEndpoint } from "./openapi.ts";
import { messageEventsEndpoint, messageToolUpdatesEndpoint } from "./replyEvents.ts";
import {
	appendUploadEndpoint,
	createUploadEndpoint,
	deleteUploadEndpoint,
	getUploadContentEndpoint,
	getUploadEndpoint,
	headUploadEndpoint,
} from "./uploads.ts";
import {
	addWaitingMessageEndpoint,
	listWaitingMessagesEndpoint,
	withdrawWaitingMessageEndpoint,
} from "./waitingMessages.ts";
import { getEventsEndpoint } from "./events.ts";
// Models, settings and dictation.
import { listBillingAccountsEndpoint, listDocumentReadersEndpoint } from "./billing.ts";
import {
	listBrowserComputersEndpoint,
	openBrowserEndpoint,
	setDefaultBrowserEndpoint,
} from "./browser.ts";
import {
	checkConnectorEndpoint,
	createConnectorEndpoint,
	deleteConnectorEndpoint,
	getConnectorEndpoint,
	listConnectorsEndpoint,
	putConnectorKeyEndpoint,
	signInConnectorEndpoint,
	signOutConnectorEndpoint,
	updateConnectorEndpoint,
} from "./connectors.ts";
import {
	confirmComputerEndpoint,
	listComputersEndpoint,
	removeComputerEndpoint,
	updateComputerEndpoint,
	upgradeComputerEndpoint,
} from "./computers.ts";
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
import {
	backgroundSubAgentEndpoint,
	cancelTaskEndpoint,
	deleteSubAgentEndpoint,
	deleteTaskEndpoint,
	getSubAgentEndpoint,
	getTaskEndpoint,
	listSubAgentsEndpoint,
	listTasksEndpoint,
	updateSubAgentEndpoint,
	updateTaskEndpoint,
} from "./tasks.ts";
// Agents and what belongs to them: each list is its group's own file, filled there.
import { agentApprovalEndpoints } from "./agentApprovals.ts";
import { agentSessionEndpoints } from "./agentSessions.ts";
import { agentSettingsEndpoints } from "./agentSettings.ts";
import { agentTimelineEndpoints } from "./agentTimeline.ts";
import { cloudEnvironmentEndpoints } from "./cloudEnvironments.ts";
import { gitEndpoints } from "./git.ts";
import { scheduleEndpoints } from "./schedules.ts";
import { terminalEndpoints } from "./terminals.ts";
import { workspaceFileEndpoints } from "./workspaceFiles.ts";
import { workspaceEndpoints } from "./workspaces.ts";
// Documents, projects and the rest: each list is its group's own file, filled there.
import { accountEndpoints } from "./account.ts";
import { artifactEndpoints } from "./artifacts.ts";
import { fileEditEndpoints } from "./fileEdits.ts";
import { knowledgeEndpoints } from "./knowledge.ts";
import { memorySkillsEndpoints } from "./memorySkills.ts";
import { projectContentEndpoints } from "./projectContent.ts";
import { toolEndpoints } from "./tools.ts";

export const ENDPOINTS: readonly Endpoint[] = [
	discoveryEndpoint,
	meEndpoint,
	openApiEndpoint,
	tokenEndpoint,
	revokeEndpoint,
	// A chat's messages and replies.
	listMessagesEndpoint,
	messageEventsEndpoint,
	messageToolUpdatesEndpoint,
	listWaitingMessagesEndpoint,
	addWaitingMessageEndpoint,
	withdrawWaitingMessageEndpoint,
	getUploadContentEndpoint,
	sendMessageEndpoint,
	stopReplyEndpoint,
	wakeReplyEndpoint,
	// Code a reply asked an app to run.
	answerCodeRunEndpoint,
	pauseCodeRunEndpoint,
	// Files and uploads.
	listConversationFilesEndpoint,
	getConversationFileEndpoint,
	getFileVersionContentEndpoint,
	createUploadEndpoint,
	getUploadEndpoint,
	headUploadEndpoint,
	appendUploadEndpoint,
	deleteUploadEndpoint,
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
	// Connector settings and the choice of browser.
	getConnectorEndpoint,
	createConnectorEndpoint,
	deleteConnectorEndpoint,
	checkConnectorEndpoint,
	signInConnectorEndpoint,
	signOutConnectorEndpoint,
	putConnectorKeyEndpoint,
	listBrowserComputersEndpoint,
	setDefaultBrowserEndpoint,
	openBrowserEndpoint,
	// The user's computers.
	listComputersEndpoint,
	updateComputerEndpoint,
	removeComputerEndpoint,
	confirmComputerEndpoint,
	upgradeComputerEndpoint,
	// Conversations, approvals, helpers and the event stream.
	listConversationsEndpoint,
	createConversationEndpoint,
	deleteAllConversationsEndpoint,
	getConversationEndpoint,
	updateConversationEndpoint,
	deleteConversationEndpoint,
	regenerateTitleEndpoint,
	deleteMessageEndpoint,
	messageCostEndpoint,
	listApprovalsEndpoint,
	answerApprovalEndpoint,
	listSubAgentsEndpoint,
	getSubAgentEndpoint,
	backgroundSubAgentEndpoint,
	listTasksEndpoint,
	getTaskEndpoint,
	cancelTaskEndpoint,
	updateSubAgentEndpoint,
	deleteSubAgentEndpoint,
	updateTaskEndpoint,
	deleteTaskEndpoint,
	getEventsEndpoint,
	// Agents and what belongs to them.
	...agentSessionEndpoints,
	...agentTimelineEndpoints,
	...agentApprovalEndpoints,
	...agentSettingsEndpoints,
	...workspaceEndpoints,
	...workspaceFileEndpoints,
	...gitEndpoints,
	...terminalEndpoints,
	...cloudEnvironmentEndpoints,
	...scheduleEndpoints,
	// Documents, projects and the rest.
	...projectContentEndpoints,
	...knowledgeEndpoints,
	...memorySkillsEndpoints,
	...toolEndpoints,
	...accountEndpoints,
	...fileEditEndpoints,
	...artifactEndpoints,
];
