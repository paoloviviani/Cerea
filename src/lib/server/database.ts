import type { CodeRunToken } from "#lib/server/runTools/runToken.ts";
import {
	CONVERSATION_TEXT_INDEX_KEYS,
	CONVERSATION_TEXT_INDEX_OPTIONS,
} from "./conversationTextIndex";
import { MongoClient, ReadPreference, type Collection, type Document } from "mongodb";
import type { Conversation } from "#lib/types/Conversation.ts";
import type {
	KnowledgeConfig,
	KnowledgeConfigChange,
	KnowledgeDocument,
	VectorStore,
} from "#lib/types/VectorStore.ts";
import type { VoiceConfig } from "#lib/types/VoiceConfig.ts";
import type {
	AgentReviewLogEntry,
	AgentReviewSettings,
	UserAgentReviewSettings,
} from "#lib/types/AgentReview.ts";
import type { ImageConfig } from "#lib/types/ImageConfig.ts";
import type { ChatToolAutoConfig } from "#lib/types/ChatToolReview.ts";
import type { Project } from "#lib/types/Project.ts";
import type {
	LocalConnectorOauth,
	McpConnector,
	ConnectorModeRow,
	ConnectorSwitchesRow,
	McpOauthPending,
	McpToken,
	WithheldDownloadToken,
} from "#lib/types/McpConnector.ts";
import type { AbortedGeneration } from "#lib/types/AbortedGeneration.ts";
import type { Generation, GenerationEvent } from "#lib/types/Generation.ts";
import type { TurnState } from "#lib/types/TurnState.ts";
import type { McpElicitation } from "#lib/types/McpElicitation.ts";
import type { ParkedCall } from "#lib/types/ParkedCall.ts";
import type { NestedAgentCall } from "#lib/types/NestedAgentCall.ts";
import type { SubAgentRun } from "#lib/types/SubAgentRun.ts";
import type { SubAgentTranscript } from "#lib/types/SubAgentTranscript.ts";
import type { Settings } from "#lib/types/Settings.ts";
import type { User } from "#lib/types/User.ts";
import type { MessageEvent } from "#lib/types/MessageEvent.ts";
import type { Session } from "#lib/types/Session.ts";
import type { ConversationStats } from "#lib/types/ConversationStats.ts";
import type { MigrationResult } from "#lib/types/MigrationResult.ts";
import type { PersonKeyMigration } from "#lib/types/PersonKeyMigration.ts";
import type { ErasureRecord } from "#lib/types/Erasure.ts";
import type { Semaphore } from "#lib/types/Semaphore.ts";
import type { CodeExecutionOutput } from "#lib/types/CodeExecutionOutput.ts";
import type { ArtifactEditorRecord, ArtifactEditRow } from "#lib/types/ArtifactEditor.ts";
import type { LiveDocument } from "#lib/types/LiveDocument.ts";
import type { CodeRunFiles } from "#lib/types/CodeRunFiles.ts";
import type { WebFetchCacheEntry } from "#lib/types/WebFetchCache.ts";
import { MongoMemoryServer } from "mongodb-memory-server";
import { mongoMemoryVersion } from "./mongoMemoryVersion";
import { ensureLegacyOpenssl } from "./legacyOpenssl";
import { env as privateEnv } from "$env/dynamic/private";
import { blobStoreFromEnv } from "./blobs";
import type { SharedArtifact, ShareSettings } from "#lib/types/SharedArtifact.ts";
import { logger } from "#lib/server/logger.ts";
import { building } from "$app/env";
import { onExit } from "./exitHandler";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { existsSync, mkdirSync } from "fs";
import { findRepoRoot } from "./findRepoRoot";
import type { ConfigKey } from "#lib/types/ConfigKey.ts";
import type { Skill } from "#lib/types/Skill.ts";
import type { Memory } from "#lib/types/Memory.ts";
import { dropPerModelPrompts } from "#lib/server/dropPerModelPrompts.ts";
import { dropProjectAgentProfiles } from "#lib/server/dropProjectAgentProfiles.ts";
import type { Schedule, ScheduleCount, ScheduleGrant, ScheduleRun } from "#lib/types/Schedule.ts";
import type { ToolRun } from "#lib/types/ToolRun.ts";
import type { PushSubscriptionRow } from "#lib/types/PushSubscription.ts";
import type { CustomModel } from "#lib/types/CustomModel.ts";
import type { ProjectMemory } from "#lib/types/ProjectMemory.ts";
import type { CodeSessionConnectorsRow } from "#lib/types/CodeSessionConnectors.ts";
import type { CodeReviewMarkRow } from "#lib/types/CodeReviewMark.ts";
import type { CodeMessageOriginRow } from "#lib/types/CodeMessageOrigin.ts";
import type { AgentSessionRemoval } from "#lib/types/AgentSessionRemoval.ts";
import type { CodeApprovalRow } from "#lib/types/CodeApproval.ts";
import type { AgentSessionChat, ChatWake } from "#lib/types/AgentWake.ts";
import type {
	FileScopeUsage,
	AgentScopeMissing,
	RegisteredFile,
	TransferChunk,
	TransferTicket,
} from "#lib/types/FileRegistry.ts";
import type { BackgroundTask } from "#lib/types/BackgroundTask.ts";
import type { SubChatRun } from "#lib/types/SubChatRun.ts";
import type { ProjectDocument } from "#lib/types/ProjectDocument.ts";
import type { CodeAuditEntry, CodeDevice } from "#lib/types/CodeAgent.ts";
import type { CodeAppPairing } from "#lib/server/code/appPairing.ts";
import type { CodePairingCode } from "#lib/server/code/pairingCodes.ts";
import type { AppSignIn, AppSignInRequest } from "#lib/types/AppSignIn.ts";
import type { MessageSendClaim } from "#lib/types/MessageSendClaim.ts";
import type { WaitingMessage } from "#lib/types/WaitingMessage.ts";
import type { ScheduleStepRestore } from "#lib/types/ScheduleStepRestore.ts";
import type { CloudEnvironment, CloudEnvToken, CloudRemoval } from "#lib/types/CloudEnvironment.ts";
import type { CodeRelayEvent, CodeRelayLedgerRow, CodeRelayTicket } from "#lib/types/CodeRelay.ts";
import { appConfig } from "#lib/server/appConfig.ts";

export const CONVERSATION_STATS_COLLECTION = "conversations.stats";

/**
 * Make `{ createdAt: 1 }` a plain index on a collection whose earlier versions
 * gave it a TTL (`expireAfterSeconds`). MongoDB 4.4 cannot turn a TTL index
 * into a plain one in place, so it is dropped and recreated; two pods doing
 * this at once only make one of them log a harmless "index not found" or
 * "already exists".
 */
export async function replaceTtlIndex<T extends Document>(
	collection: Collection<T>,
	label: string
): Promise<void> {
	try {
		const indexes = await collection.indexes().catch(() => []);
		const ttl = indexes.find(
			(index) =>
				index.expireAfterSeconds !== undefined &&
				JSON.stringify(index.key) === JSON.stringify({ createdAt: 1 })
		);
		if (ttl?.name) {
			await collection.dropIndex(ttl.name);
			logger.info({ collection: label }, "dropped the createdAt TTL index; retention is swept");
		}
		await collection.createIndex({ createdAt: 1 });
	} catch (e) {
		logger.error(e, `Error replacing the createdAt TTL index for ${label}`);
	}
}

/**
 * Give an existing TTL index another delay. `createIndex` refuses to change one, so it is dropped
 * first; two pods doing this at once only make one of them log a harmless error.
 */
export async function retimeTtlIndex<T extends Document>(
	collection: Collection<T>,
	key: Record<string, 1>,
	seconds: number
): Promise<void> {
	try {
		const indexes = await collection.indexes().catch(() => []);
		const old = indexes.find(
			(index) =>
				JSON.stringify(index.key) === JSON.stringify(key) && index.expireAfterSeconds !== seconds
		);
		if (old?.name) await collection.dropIndex(old.name);
		await collection.createIndex(key, { expireAfterSeconds: seconds });
	} catch (e) {
		logger.error(e, `Error setting the TTL index for ${collection.collectionName}`);
	}
}

export class Database {
	private client?: MongoClient;
	private mongoServer?: MongoMemoryServer;

	private static instance: Database;

	private async init() {
		const DB_FOLDER =
			appConfig.MONGO_STORAGE_PATH ||
			join(findRepoRoot(dirname(fileURLToPath(import.meta.url))), "db");

		if (!appConfig.MONGODB_URL) {
			logger.warn("No MongoDB URL found, using in-memory server");

			// Every spec file that boots this module starts its own server, one after
			// the other. On one shared folder the next mongod meets the previous one
			// still holding the lock (it dies with the worker, a moment later) and
			// exits with code 100, so a test gets its own temporary directory, which
			// the memory server removes when it stops.
			const isTest = import.meta.env.MODE === "test";
			if (!isTest) {
				logger.info(`Using database path: ${DB_FOLDER}`);
				// Create db directory if it doesn't exist
				if (!existsSync(DB_FOLDER)) {
					logger.info(`Creating database directory at ${DB_FOLDER}`);
					mkdirSync(DB_FOLDER, { recursive: true });
				}
			}

			// mongod 4.4 (what a CPU without AVX gets) needs OpenSSL 1.1. Done here,
			// not only in the server test setup: the client test project and a
			// development server start this in-memory MongoDB in their own process.
			ensureLegacyOpenssl();
			this.mongoServer = await MongoMemoryServer.create({
				instance: {
					dbName: appConfig.MONGODB_DB_NAME + (isTest ? "-test" : ""),
					...(isTest ? {} : { dbPath: DB_FOLDER }),
				},
				binary: {
					version: mongoMemoryVersion(),
				},
			});
			this.client = new MongoClient(this.mongoServer.getUri(), {
				directConnection: appConfig.MONGODB_DIRECT_CONNECTION,
			});
		} else {
			this.client = new MongoClient(appConfig.MONGODB_URL, {
				directConnection: appConfig.MONGODB_DIRECT_CONNECTION,
			});
		}

		try {
			logger.info("Connecting to database");
			await this.client.connect();
			logger.info("Connected to database");
			this.client.db(appConfig.MONGODB_DB_NAME + (import.meta.env.MODE === "test" ? "-test" : ""));
			await this.initDatabase();
		} catch (err) {
			logger.error(err, "Error connecting to database");
			process.exit(1);
		}

		// Disconnect DB on exit. Registered `last` so other exit handlers (e.g. the
		// reaper finalizing in-flight generations) finish their writes before the
		// client is force-closed.
		onExit(
			async () => {
				logger.info("Closing database connection");
				await this.client?.close(true);
				await this.mongoServer?.stop();
			},
			{ last: true }
		);
	}

	public static async getInstance(): Promise<Database> {
		if (!Database.instance) {
			Database.instance = new Database();
			await Database.instance.init();
		}

		return Database.instance;
	}

	/**
	 * A collection by name, untyped: for data this code no longer models
	 * (see `RETIRED_COLLECTIONS` in identity/userKeyedCollections.ts).
	 */
	public rawCollection(name: string): Collection<Document> {
		return this.getClient()
			.db(appConfig.MONGODB_DB_NAME + (import.meta.env.MODE === "test" ? "-test" : ""))
			.collection(name);
	}

	/**
	 * Return mongoClient
	 */
	public getClient(): MongoClient {
		if (!this.client) {
			throw new Error("Database not initialized");
		}

		return this.client;
	}

	/**
	 * Return map of database's collections
	 */
	public getCollections() {
		if (!this.client) {
			throw new Error("Database not initialized");
		}

		const db = this.client.db(
			appConfig.MONGODB_DB_NAME + (import.meta.env.MODE === "test" ? "-test" : "")
		);

		// Collections with default readPreference (primary) - critical for read-after-write consistency
		const conversations = db.collection<Conversation>("conversations");
		const settings = db.collection<Settings>("settings");
		const users = db.collection<User>("users");
		const sessions = db.collection<Session>("sessions");
		const messageEvents = db.collection<MessageEvent>("messageEvents");
		const abortedGenerations = db.collection<AbortedGeneration>("abortedGenerations");
		const generations = db.collection<Generation>("generations");
		const generationEvents = db.collection<GenerationEvent>("generationEvents");
		const turnStates = db.collection<TurnState>("turnStates");
		const mcpElicitations = db.collection<McpElicitation>("mcpElicitations");
		const parkedCalls = db.collection<ParkedCall>("parkedCalls");
		const nestedAgentCalls = db.collection<NestedAgentCall>("nestedAgentCalls");
		const subAgentRuns = db.collection<SubAgentRun>("subAgentRuns");
		const subAgentTranscripts = db.collection<SubAgentTranscript>("subAgentTranscripts");
		const messageSendClaims = db.collection<MessageSendClaim>("messageSendClaims");
		const waitingMessages = db.collection<WaitingMessage>("waitingMessages");
		const semaphores = db.collection<Semaphore>("semaphores");
		const configCollection = db.collection<ConfigKey>("config");
		const migrationResults = db.collection<MigrationResult>("migrationResults");
		// The person-key re-key's own progress record (ADR 0161): not a `migrationResults` row, which
		// the runner never retries once written.
		const personKeyMigration = db.collection<PersonKeyMigration>("personKeyMigration");
		// One row per erasure run (ADR 0093 §9.3), _id the gateway's own
		// erasure_id — the idempotency and resume key across a retried
		// delivery or a crash mid-run.
		const erasures = db.collection<ErasureRecord>("erasures");
		// Primary read preference, like conversations: the redirect after a
		// create reads the project back immediately, and secondary lag there
		// shows as a 404 on a project that does exist.
		const projects = db.collection<Project>("projects");
		// The knowledge pipeline, chat-side since ADR 0070: bases and their
		// documents here, passages and vectors in the chat's own Postgres.
		const vectorStores = db.collection<VectorStore>("vectorStores");
		const knowledgeDocuments = db.collection<KnowledgeDocument>("knowledgeDocuments");
		const knowledgeConfig = db.collection<KnowledgeConfig>("knowledgeConfig");
		const voiceConfig = db.collection<VoiceConfig>("voiceConfig");
		// Agent auto-approval (ADR 0107): the administrator's one settings document, and the
		// reviewer's log (user-keyed, kept 90 days).
		const agentReviewConfig = db.collection<AgentReviewSettings>("agentReviewConfig");
		const agentReviewLog = db.collection<AgentReviewLogEntry>("agentReviewLog");
		const agentReviewUserSettings =
			db.collection<UserAgentReviewSettings>("agentReviewUserSettings");
		const imageConfig = db.collection<ImageConfig>("imageConfig");
		// Auto for the chat's tools (ADR 0147): the administrator's one settings document.
		const chatToolAutoConfig = db.collection<ChatToolAutoConfig>("chatToolAutoConfig");
		// Append-only: every change to that configuration, kept because
		// "which model was this base built with, and who moved the default"
		// gets asked long after the change (ADR 0070).
		const knowledgeConfigHistory = db.collection<KnowledgeConfigChange>("knowledgeConfigHistory");
		// Connector definitions, one person's authorisations, and in-flight
		// flows (ADR 0064). Primary read preference throughout: a callback
		// reads back the state it just wrote, and secondary lag there is an
		// expired sign-in for something that worked.
		// User skills, owner-only with no sharing (ADR 0072), plus the
		// deployment-scope rows the admin panel manages in the same collection
		// (readable by all, writable only by an administrator): one document
		// per skill, code seeds bootstrapped as rows on first read.
		const skills = db.collection<Skill>("skills");
		// Standing personal facts, owner-only with no sharing at all. Read on
		// every turn and tiny per user, so it stays on the primary: a stale
		// read here would drop a fact somebody just saved out of the very next
		// prompt, which reads as the feature not working.
		const memories = db.collection<Memory>("memories");
		// A person's own named variants of catalogue models, owner-only like
		// `settings`. Resolved on every turn of a conversation that uses one, so
		// primary reads: a model just edited must not run on its old prompt.
		const customModels = db.collection<CustomModel>("customModels");
		// Shared notes a project's members keep for each other, read whole on
		// every turn in that project's chats; primary for the same reason as
		// `memories` (see `ProjectMemory`).
		const projectMemories = db.collection<ProjectMemory>("projectMemories");
		// The index of a project's context documents; the bytes and the text are
		// in the bucket under `project:<id>` (see `ProjectDocument`).
		const projectDocuments = db.collection<ProjectDocument>("projectDocuments");
		// The Tools history: one row per upload to Transcription / Document extraction, owning the
		// file and results in the bucket under `tool:<id>` (see `ToolRun`).
		const toolRuns = db.collection<ToolRun>("toolRuns");
		// Which chat a coding-agent session was started or last prompted from, and the queue of
		// pick-ups for when it ends (ADR 0106 amendment).
		const agentSessionChats = db.collection<AgentSessionChat>("agentSessionChats");
		const chatWakes = db.collection<ChatWake>("chatWakes");
		// Sessions of deleted chats still to be deleted on their computers.
		const agentSessionRemovals = db.collection<AgentSessionRemoval>("agentSessionRemovals");
		// The file registry (ADR 0152): one row per owner, scope and path, naming content-addressed
		// blobs; and the transfer tickets and staged chunks that move bytes in and out of it.
		const fileRegistry = db.collection<RegisteredFile>("fileRegistry");
		const fileScopeUsage = db.collection<FileScopeUsage>("fileScopeUsage");
		const agentScopeMissing = db.collection<AgentScopeMissing>("agentScopeMissing");
		const transferTickets = db.collection<TransferTicket>("transferTickets");
		const transferChunks = db.collection<TransferChunk>("transferChunks");
		// Sub-agents of a chat that run past its turns (ADR 0143), with their threads.
		const backgroundTasks = db.collection<BackgroundTask>("backgroundTasks");
		// Work chats handed to their sub-chats, and its queue (ADR 0174).
		const subChatRuns = db.collection<SubChatRun>("subChatRuns");
		const mcpConnectors = db.collection<McpConnector>("mcpConnectors");
		// How the deployment offers its own connectors (`.env` servers and the administrator's):
		// off, on or locked, and whether it is always loaded (ADR 0104). A missing row means on.
		// See `mcp/deploymentModes.ts`.
		const connectorModes = db.collection<ConnectorModeRow>("connectorModes");
		// One person's own connector switches (ADR 0104), one row per person.
		const connectorSwitches = db.collection<ConnectorSwitchesRow>("connectorSwitches");
		const mcpTokens = db.collection<McpToken>("mcpTokens");
		// Public share links to a frozen artifact version (ADR 0120), and the deployment's one on/off row.
		const sharedArtifacts = db.collection<SharedArtifact>("sharedArtifacts");
		const shareSettings = db.collection<ShareSettings>("shareSettings");
		const mcpOauthPending = db.collection<McpOauthPending>("mcpOauthPending");
		// One-time tokens for the owner's download of a privacy-withheld file.
		const withheldDownloadTokens = db.collection<WithheldDownloadToken>("withheldDownloadTokens");
		// A local connector's sign-in in flight (ADR 0102): who started it, for which device and
		// server. No token or verifier: those stay on the machine.
		const localConnectorOauth = db.collection<LocalConnectorOauth>("localConnectorOauth");
		// Paired coding-agent devices for the `/code` panel (one person's
		// machines running galopin). The machine owns every live
		// thing — workspaces, sessions, transcripts — so these rows are the
		// only agent state this app persists: who paired what, and whether
		// the pairing completed.
		const codeDevices = db.collection<CodeDevice>("codeDevices");
		// One-time pairings the desktop app asks for for its own galopin (appPairing.ts).
		const codeAppPairings = db.collection<CodeAppPairing>("codeAppPairings");
		// The one-time codes that pair a computer with no Confirm (code/pairingCodes.ts), by hash, TTL.
		const codePairingCodes = db.collection<CodePairingCode>("codePairingCodes");
		// Hosted agent environments (ADR 0130): several per user, and the access tokens handed to them.
		const cloudEnvironments = db.collection<CloudEnvironment>("cloudEnvironments");
		const cloudEnvTokens = db.collection<CloudEnvToken>("cloudEnvTokens");
		// Machines still to be removed for erased or merged accounts; no TTL, never erased with one.
		const cloudRemovals = db.collection<CloudRemoval>("cloudRemovals");
		const appSignIns = db.collection<AppSignIn>("appSignIns");
		const appSignInRequests = db.collection<AppSignInRequest>("appSignInRequests");
		// What people did through /code's machine powers (ADR 0090): the
		// explorer's raw reads and refusals, later terminals and writes.
		// Never content. Kept 90 days.
		const codeAudit = db.collection<CodeAuditEntry>("codeAudit");
		// Relayed coordination (ADR 0121): approval tickets, the hop and depth ledger, and the
		// counters of calls, lists and cards. All in Mongo with a TTL; none holds content beyond
		// the short-lived card facts of a pending ticket.
		const codeRelayTickets = db.collection<CodeRelayTicket>("codeRelayTickets");
		const codeRelayLedger = db.collection<CodeRelayLedgerRow>("codeRelayLedger");
		const codeRelayEvents = db.collection<CodeRelayEvent>("codeRelayEvents");
		// Which connectors a coding-agent session may use (ADR 0108); default none.
		const codeSessionConnectors = db.collection<CodeSessionConnectorsRow>("codeSessionConnectors");
		// The bearer tokens of agent sessions' run tool endpoint (ADR 0166 step 4), by hash, TTL.
		const codeRunTokens = db.collection<CodeRunToken>("codeRunTokens");
		// Keep and Revert marks of the change review, per user (server/code/reviewMarks.ts).
		const codeReviewMarks = db.collection<CodeReviewMarkRow>("codeReviewMarks");
		// Which kind of sender wrote each prompt sent to a coding-agent session, by `clientMessageId`;
		// never the text (ADR 0156, server/code/messageOrigins.ts).
		const codeMessageOrigins = db.collection<CodeMessageOriginRow>("codeMessageOrigins");
		// Fingerprints of the commands a user allowed on a session's cards, for its reviewer (ADR 0156,
		// server/code/approvalRecords.ts).
		const codeApprovals = db.collection<CodeApprovalRow>("codeApprovals");
		// Scheduled actions (`server/schedules/`): the timetable a person set, and
		// one row per occurrence considered — fired or not — which is the record.
		const schedules = db.collection<Schedule>("schedules");
		const scheduleRuns = db.collection<ScheduleRun>("scheduleRuns");
		// What a scheduled run changed on a reused session, to put back (`code/scheduleStepRestore.ts`).
		const scheduleStepRestores = db.collection<ScheduleStepRestore>("scheduleStepRestores");
		// One `{ _id: userId, count }` row per user: the atomic count behind the per-user cap.
		const scheduleCounts = db.collection<ScheduleCount>("scheduleCounts");
		// Each person's background grant for scheduled chats (`schedules/grants.ts`).
		const scheduleGrants = db.collection<ScheduleGrant>("scheduleGrants");
		// Browsers a person turned Web Push on for (`server/push/`).
		const pushSubscriptions = db.collection<PushSubscriptionRow>("pushSubscriptions");
		// Every stored file (attachments, deliverables, knowledge uploads,
		// previews) goes through the blob store: GridFS by default, an
		// S3-compatible bucket when CHAT_BLOB_STORE=s3. See `blobs/types.ts`.
		const blobStore = (() => {
			try {
				return blobStoreFromEnv(db, (key) => privateEnv[key]);
			} catch (err) {
				logger.error(err, "[blobs] Invalid blob store configuration; refusing to start");
				throw err;
			}
		})();
		// Computed `execute_code` deliverables (ADR 0073's amendment): a separate
		// bucket from message attachments so a conversation's deliverables can be
		// listed and wiped as a unit (deletion, TTL sweep) without a collection
		// scan over unrelated attachment bytes.
		const codeExecutionOutputs = db.collection<CodeExecutionOutput>("codeExecutionOutputs");
		// Which message a code block's or an artifact cell's stored files belong
		// to (see CodeRunFiles.ts); the bytes stay in `codeOutputs`.
		const codeRunFiles = db.collection<CodeRunFiles>("codeRunFiles");
		// The working copy of each editable Office file (ADR 0135); versions stay in `codeExecutionOutputs`.
		const liveDocuments = db.collection<LiveDocument>("liveDocuments");
		// Editors open on a text document of a conversation, and the assistant's turn lock on them
		// (native documents; `server/artifactEdits`). Rows expire by themselves (TTL on `beatAt`).
		const artifactEditors = db.collection<ArtifactEditorRecord>("artifactEditors");
		// A user's hand edits of text artifacts, off the messages (see `ArtifactEditRow`).
		const artifactEdits = db.collection<ArtifactEditRow>("artifactEdits");
		// Text web_fetch extracted, per conversation (see WebFetchCache.ts).
		const webFetchCache = db.collection<WebFetchCacheEntry>("webFetchCache");

		// Collections with secondaryPreferred - heavy reads, can tolerate slight replication lag
		const secondaryPreferred = ReadPreference.SECONDARY_PREFERRED;
		const conversationStats = db.collection<ConversationStats>(CONVERSATION_STATS_COLLECTION, {
			readPreference: secondaryPreferred,
		});
		return {
			conversations,
			projects,
			skills,
			memories,
			customModels,
			projectMemories,
			projectDocuments,
			toolRuns,
			agentSessionChats,
			agentSessionRemovals,
			chatWakes,
			fileRegistry,
			fileScopeUsage,
			agentScopeMissing,
			transferTickets,
			transferChunks,
			backgroundTasks,
			subChatRuns,
			vectorStores,
			knowledgeDocuments,
			knowledgeConfig,
			voiceConfig,
			agentReviewConfig,
			agentReviewLog,
			agentReviewUserSettings,
			imageConfig,
			chatToolAutoConfig,
			knowledgeConfigHistory,
			mcpConnectors,
			connectorModes,
			connectorSwitches,
			sharedArtifacts,
			shareSettings,
			mcpTokens,
			mcpOauthPending,
			withheldDownloadTokens,
			localConnectorOauth,
			codeDevices,
			codeAppPairings,
			codePairingCodes,
			cloudEnvironments,
			cloudEnvTokens,
			cloudRemovals,
			appSignIns,
			appSignInRequests,
			codeAudit,
			codeRelayTickets,
			codeRelayLedger,
			codeRelayEvents,
			codeSessionConnectors,
			codeRunTokens,
			codeReviewMarks,
			codeMessageOrigins,
			codeApprovals,
			schedules,
			scheduleRuns,
			scheduleStepRestores,
			scheduleCounts,
			scheduleGrants,
			pushSubscriptions,
			conversationStats,
			abortedGenerations,
			generations,
			generationEvents,
			turnStates,
			mcpElicitations,
			parkedCalls,
			nestedAgentCalls,
			subAgentRuns,
			subAgentTranscripts,
			messageSendClaims,
			waitingMessages,
			settings,
			users,
			sessions,
			messageEvents,
			blobStore,
			codeExecutionOutputs,
			codeRunFiles,
			liveDocuments,
			artifactEditors,
			artifactEdits,
			webFetchCache,
			migrationResults,
			personKeyMigration,
			semaphores,
			config: configCollection,
			erasures,
		};
	}

	/**
	 * Init database once connected: Index creation
	 * @private
	 */
	private async initDatabase() {
		const {
			conversations,
			projects,
			knowledgeDocuments,
			skills,
			memories,
			customModels,
			projectMemories,
			projectDocuments,
			toolRuns,
			agentSessionChats,
			agentSessionRemovals,
			chatWakes,
			fileRegistry,
			fileScopeUsage,
			agentScopeMissing,
			transferTickets,
			transferChunks,
			backgroundTasks,
			subChatRuns,
			mcpConnectors,
			connectorModes,
			connectorSwitches,
			sharedArtifacts,
			mcpTokens,
			mcpOauthPending,
			withheldDownloadTokens,
			localConnectorOauth,
			codeDevices,
			codeAppPairings,
			codePairingCodes,
			cloudEnvironments,
			cloudEnvTokens,
			appSignIns,
			appSignInRequests,
			codeAudit,
			codeRelayTickets,
			codeRelayLedger,
			codeRelayEvents,
			codeSessionConnectors,
			codeRunTokens,
			codeReviewMarks,
			codeMessageOrigins,
			codeApprovals,
			agentReviewLog,
			agentReviewUserSettings,
			schedules,
			scheduleRuns,
			scheduleStepRestores,
			scheduleGrants,
			pushSubscriptions,
			conversationStats,
			abortedGenerations,
			generations,
			generationEvents,
			turnStates,
			mcpElicitations,
			parkedCalls,
			nestedAgentCalls,
			subAgentRuns,
			subAgentTranscripts,
			messageSendClaims,
			waitingMessages,
			settings,
			users,
			sessions,
			messageEvents,
			semaphores,
			config,
			codeExecutionOutputs,
			codeRunFiles,
			liveDocuments,
			artifactEditors,
			artifactEdits,
			webFetchCache,
			blobStore,
			erasures,
		} = this.getCollections();

		// Refuse to boot on an unusable blob store, with the reason in the log.
		try {
			await blobStore.selfCheck();
		} catch (err) {
			logger.error(err, "[blobs] The blob store is not usable; refusing to start");
			throw err;
		}
		logger.info({ backend: blobStore.kind }, "[blobs] Blob store ready");

		conversations
			.createIndex(
				{ sessionId: 1, updatedAt: -1 },
				{ partialFilterExpression: { sessionId: { $exists: true } } }
			)
			.catch((e) =>
				logger.error(e, "Error creating index for conversations by sessionId and updatedAt")
			);
		// The sidebar sorts by `lastActivityAt` (real chat activity), then `updatedAt`.
		conversations
			.createIndex(
				{ userId: 1, lastActivityAt: -1, updatedAt: -1 },
				{ partialFilterExpression: { userId: { $exists: true } } }
			)
			.catch((e) =>
				logger.error(e, "Error creating index for conversations by userId and lastActivityAt")
			);
		conversations
			.createIndex(
				{ sessionId: 1, lastActivityAt: -1 },
				{ partialFilterExpression: { sessionId: { $exists: true } } }
			)
			.catch((e) =>
				logger.error(e, "Error creating index for conversations by sessionId and lastActivityAt")
			);
		// The conversation list, and the /chats search over it. An unanchored,
		// accent-folded regex on `title` cannot use an index for its bounds, but
		// with `title` as a trailing key Mongo tests it against the index entries
		// and fetches only the conversations that match, rather than every
		// document the caller owns, messages and all. Measured on 3,000 of one
		// user's conversations with ~24 KB of messages each: 2,959 documents
		// fetched became 31, and a search with no match fetched none.
		//
		// This replaces `{ userId, updatedAt }`, which is a prefix of it, and the
		// old one has to go: given both, the planner keeps choosing the narrower
		// index (same keys examined, so it sees no difference) and the search never
		// gets the benefit. The unfiltered list costs the same on either. The old
		// one is dropped only once the new one is built, so the list is never
		// unindexed; an older release rolled back onto this database recreates it.
		conversations
			.createIndex(
				{ userId: 1, updatedAt: -1, title: 1 },
				{ partialFilterExpression: { userId: { $exists: true } } }
			)
			.then(() => conversations.dropIndex("userId_1_updatedAt_-1").catch(() => undefined))
			.catch((e) =>
				logger.error(e, "Error creating index for conversations by userId, updatedAt and title")
			);
		// The Archived tab on /chats: only archived chats are in it, newest first.
		conversations
			.createIndex(
				{ userId: 1, archivedAt: -1 },
				{ partialFilterExpression: { archivedAt: { $type: "date" } } }
			)
			.catch((e) => logger.error(e, "Error creating index for conversations by archivedAt"));
		// The event stream of `/api/v3` reads the ids, titles, projects and archived dates of all of
		// a user's conversations: this covers it, so no document, messages and all, is fetched.
		// `parentConversationId` is there so that the sub-chats can be left out in code: a filter on
		// `null` would fetch the documents. This index replaces the ones without `projectId` and without
		// `parentConversationId`, dropped only once this one is built.
		conversations
			.createIndex(
				{
					userId: 1,
					sessionId: 1,
					archivedAt: 1,
					title: 1,
					projectId: 1,
					_id: 1,
					parentConversationId: 1,
				},
				{ partialFilterExpression: { userId: { $exists: true } } }
			)
			.then(() =>
				Promise.all(
					[
						"userId_1_sessionId_1_archivedAt_1_title_1__id_1",
						"userId_1_sessionId_1_archivedAt_1_title_1_projectId_1__id_1",
					].map((name) => conversations.dropIndex(name).catch(() => undefined))
				)
			)
			.catch((e) => logger.error(e, "Error creating the covering index for conversation lists"));
		// A chat's sub-chats, newest first. Only sub-chats are in it, so what counts or finds them
		// reads nothing else.
		conversations
			.createIndex(
				{ parentConversationId: 1, createdAt: -1 },
				{ partialFilterExpression: { parentConversationId: { $exists: true } } }
			)
			.catch((e) =>
				logger.error(e, "Error creating index for conversations by parentConversationId")
			);
		// Message-content search on /chats (`$text`). Built once at startup, in
		// the background (MongoDB 4.2+ builds without blocking reads and writes):
		// minutes on a large install, and until it finishes the search answers
		// from titles alone. See `conversationTextIndex.ts`.
		conversations
			.createIndex(CONVERSATION_TEXT_INDEX_KEYS, CONVERSATION_TEXT_INDEX_OPTIONS)
			.catch((e) => logger.error(e, "Error creating the text index for conversations"));
		conversations
			.createIndex(
				{ "message.id": 1, "message.ancestors": 1 },
				{ partialFilterExpression: { userId: { $exists: true } } }
			)
			.catch((e) =>
				logger.error(e, "Error creating index for conversations by messageId and ancestors")
			);
		connectorSwitches
			.createIndex({ userId: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for connectorSwitches"));
		// A link is found by the hash of its token; its owner lists theirs; a deleted
		// conversation finds its links. An expired link stays 30 days (the owner sees it
		// as expired, and can extend it) and is then removed.
		sharedArtifacts
			.createIndex({ tokenHash: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for sharedArtifacts by tokenHash"));
		sharedArtifacts
			.createIndex({ ownerId: 1, createdAt: -1 })
			.catch((e) => logger.error(e, "Error creating index for sharedArtifacts by ownerId"));
		sharedArtifacts
			.createIndex({ conversationId: 1 })
			.catch((e) => logger.error(e, "Error creating index for sharedArtifacts by conversationId"));
		// The links of a file an agent showed are found by its registry entry when a copy is deleted.
		sharedArtifacts
			.createIndex(
				{ ownerId: 1, "agent.fileId": 1 },
				{ partialFilterExpression: { agent: { $exists: true } } }
			)
			.catch((e) => logger.error(e, "Error creating index for sharedArtifacts by agent file"));
		sharedArtifacts
			.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 })
			.catch((e) => logger.error(e, "Error creating index for sharedArtifacts by expiresAt"));
		connectorModes
			.createIndex({ key: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for connectorModes"));
		mcpConnectors
			.createIndex({ userId: 1, updatedAt: -1 })
			.catch((e) => logger.error(e, "Error creating index for mcpConnectors by userId"));
		// One authorisation per person per connector, and the uniqueness is the
		// point rather than an optimisation: two rows would mean two tokens and
		// no rule for which one a call uses.
		mcpTokens
			.createIndex({ connectorId: 1, userId: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for mcpTokens"));
		// Everything one user holds, which the event feed reads at each look.
		mcpTokens
			.createIndex({ userId: 1 })
			.catch((e) => logger.error(e, "Error creating index for mcpTokens by userId"));
		mcpOauthPending
			.createIndex({ state: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for mcpOauthPending by state"));
		// A TTL, so an abandoned consent screen does not leave a usable state
		// behind. `expiresAfterSeconds: 0` means "when the date in the field
		// passes", which is what the flow already sets.
		mcpOauthPending
			.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
			.catch((e) => logger.error(e, "Error creating TTL index for mcpOauthPending"));
		withheldDownloadTokens
			.createIndex({ tokenHash: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for withheldDownloadTokens"));
		withheldDownloadTokens
			.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
			.catch((e) => logger.error(e, "Error creating TTL index for withheldDownloadTokens"));
		localConnectorOauth
			.createIndex({ state: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for localConnectorOauth by state"));
		// Kept a day past `expiresAt`, which alone says whether the flow may still finish: until
		// then a late callback can tell whose page it belongs on.
		void retimeTtlIndex(localConnectorOauth, { expiresAt: 1 }, 24 * 60 * 60);
		projects
			.createIndex({ userId: 1, updatedAt: -1 })
			.catch((e) => logger.error(e, "Error creating index for projects by userId"));
		// Skill names are unique per (scope, owner), not per owner: a personal
		// skill and a deployment skill may share a name — prompt assembly
		// already prefers the personal one, and the service's explicit
		// pre-checks keep each namespace itself collision-free with readable
		// errors. The previous {userId, name} key could not express that: a
		// deployment row stores its creating admin's userId, so an admin
		// importing a deployment skill named like one of their own user
		// skills hit a duplicate key.
		//
		// Awaited — unlike every other index op in this function, which floats:
		// a migration has ordering requirements (writes after `ready` must see
		// the new key and never the old one), while a missing secondary index
		// elsewhere merely costs a query plan until its build lands.
		await skills
			.createIndex({ scope: 1, userId: 1, name: 1 }, { unique: true })
			.then(() =>
				// The retired key, dropped only after its replacement exists —
				// sequencing matters, not just ordering: firing the drop while
				// the create's hybrid build is still running on this collection
				// fails the drop, and a failure here must keep the old guard
				// rather than leaving none. Absent on fresh databases (nothing
				// to migrate) and already gone on re-runs — either way not an
				// error worth logging.
				skills.dropIndex("userId_1_name_1").catch(() => undefined)
			)
			.catch((e) => logger.error(e, "Error creating index for skills by scope, userId and name"));
		skills
			.createIndex({ userId: 1, updatedAt: -1 })
			.catch((e) => logger.error(e, "Error creating index for skills by userId"));
		// One name per owner, case-insensitively. Two partial indexes because an
		// owner is a user *or* a session; the API checks first for a readable
		// error and these close the race between two saves.
		customModels
			.createIndex(
				{ userId: 1, nameKey: 1 },
				{ unique: true, partialFilterExpression: { userId: { $exists: true } } }
			)
			.catch((e) => logger.error(e, "Error creating index for customModels by userId and name"));
		customModels
			.createIndex(
				{ sessionId: 1, nameKey: 1 },
				{ unique: true, partialFilterExpression: { sessionId: { $exists: true } } }
			)
			.catch((e) => logger.error(e, "Error creating index for customModels by sessionId and name"));
		// Memory is read whole, per user, on every turn, and written rarely —
		// so one compound index serves both the prompt build and the screen.
		// The sort is ascending because oldest-first is the order the block
		// renders in and the end the budget drops from (see memory/service).
		memories
			.createIndex({ userId: 1, createdAt: 1 })
			.catch((e) => logger.error(e, "Error creating index for memories by userId"));
		// The same read, keyed by project: the prompt build and the project's
		// Memory tab both want every note of one project, oldest first.
		projectMemories
			.createIndex({ projectId: 1, createdAt: 1 })
			.catch((e) => logger.error(e, "Error creating index for projectMemories by projectId"));
		// A project's documents, read whole on every turn in its chats and listed
		// on its page: both by project, oldest first.
		projectDocuments
			.createIndex({ projectId: 1, createdAt: 1 })
			.catch((e) => logger.error(e, "Error creating index for projectDocuments by projectId"));
		// The Tools history, listed per user and tool, newest first.
		toolRuns
			.createIndex({ userId: 1, tool: 1, _id: -1 })
			.catch((e) => logger.error(e, "Error creating index for toolRuns by user"));
		// One row per (user, machine, session). A row with an owning chat lives as long as it; one
		// without expires (`expiresAt`, 30 days after the last prompt).
		//
		// Awaited: the old TTL on `updatedAt` would take owned rows too, so it goes first. Codes 26
		// and 27: a new database, and an index already gone.
		await agentSessionChats.dropIndex("updatedAt_1").catch((e) => {
			const code = (e as { code?: number }).code;
			if (code !== 26 && code !== 27) throw e;
		});
		agentSessionChats
			.createIndex({ userId: 1, deviceId: 1, sessionId: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for agentSessionChats"));
		agentSessionChats
			.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
			.catch((e) => logger.error(e, "Error creating TTL index for agentSessionChats"));
		agentSessionRemovals
			.createIndex({ userId: 1, deviceId: 1, sessionId: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for agentSessionRemovals"));
		agentSessionRemovals
			.createIndex({ deviceId: 1, nextTryAt: 1 })
			.catch((e) => logger.error(e, "Error creating index for agentSessionRemovals by due"));
		// At most one queued pick-up per chat (a second session ending joins it); the runner's sweep
		// and the hourly cap read the rest.
		chatWakes
			.createIndex(
				{ conversationId: 1 },
				{ unique: true, partialFilterExpression: { state: "queued" } }
			)
			.catch((e) => logger.error(e, "Error creating index for chatWakes by conversation"));
		chatWakes
			.createIndex({ state: 1, dueAt: 1 })
			.catch((e) => logger.error(e, "Error creating index for chatWakes by due"));
		chatWakes
			.createIndex({ conversationId: 1, ranAt: -1 })
			.catch((e) => logger.error(e, "Error creating index for chatWakes by ranAt"));
		chatWakes
			.createIndex({ userId: 1 })
			.catch((e) => logger.error(e, "Error creating index for chatWakes by userId"));
		chatWakes
			.createIndex({ createdAt: 1 }, { expireAfterSeconds: 2 * 24 * 60 * 60 })
			.catch((e) => logger.error(e, "Error creating TTL index for chatWakes"));
		// The file registry (ADR 0152): one row per owner, scope and path; a scope's files by owner.
		fileRegistry
			.createIndex({ userId: 1, scopeKey: 1, path: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for fileRegistry by path"));
		fileRegistry
			.createIndex({ userId: 1, "versions.sha256": 1 })
			.catch((e) => logger.error(e, "Error creating index for fileRegistry by digest"));
		fileRegistry
			.createIndex({ userId: 1, "versions.files.sha256": 1 })
			.catch((e) => logger.error(e, "Error creating index for fileRegistry by manifest digest"));
		fileRegistry
			.createIndex({ userId: 1, "scope.deviceId": 1 })
			.catch((e) => logger.error(e, "Error creating index for fileRegistry by device"));
		fileRegistry
			.createIndex({ "scope.kind": 1 })
			.catch((e) => logger.error(e, "Error creating index for fileRegistry by scope kind"));
		// What a scope has copied, for the caller's caps; one row per owner and scope.
		fileScopeUsage
			.createIndex({ userId: 1, scopeKey: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for fileScopeUsage by scope"));
		fileScopeUsage
			.createIndex({ userId: 1, "scope.deviceId": 1 })
			.catch((e) => logger.error(e, "Error creating index for fileScopeUsage by device"));
		// The 7-day sweep's clock: one row per owner and scope.
		agentScopeMissing
			.createIndex({ userId: 1, scopeKey: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for agentScopeMissing by scope"));
		agentScopeMissing
			.createIndex({ userId: 1, "scope.deviceId": 1 })
			.catch((e) => logger.error(e, "Error creating index for agentScopeMissing by device"));
		// Transfer tickets: looked up by the hash of the secret; gone shortly after they expire.
		transferTickets
			.createIndex({ tokenHash: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for transferTickets by token"));
		transferTickets
			.createIndex({ userId: 1 })
			.catch((e) => logger.error(e, "Error creating index for transferTickets by userId"));
		transferTickets
			.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 60 * 60 })
			.catch((e) => logger.error(e, "Error creating TTL index for transferTickets"));
		transferChunks
			.createIndex({ uploadId: 1, start: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for transferChunks by upload"));
		transferChunks
			.createIndex({ userId: 1 })
			.catch((e) => logger.error(e, "Error creating index for transferChunks by userId"));
		transferChunks
			.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 60 * 60 })
			.catch((e) => logger.error(e, "Error creating TTL index for transferChunks"));
		// A chat's tasks, and a user's running ones (the concurrency cap).
		backgroundTasks
			.createIndex({ conversationId: 1, createdAt: 1 })
			.catch((e) => logger.error(e, "Error creating index for backgroundTasks by conversation"));
		backgroundTasks
			.createIndex({ userId: 1, state: 1 })
			.catch((e) => logger.error(e, "Error creating index for backgroundTasks by user"));
		// The queue, oldest first; a user's running ones (the limit); a parent's and a sub-chat's rows.
		// At most one row of a sub-chat runs, and one call makes one row.
		for (const [keys, options] of [
			[{ state: 1, createdAt: 1 }, {}],
			[{ userId: 1, state: 1 }, {}],
			[{ parentConversationId: 1, createdAt: 1 }, {}],
			[{ subChatId: 1, createdAt: 1 }, {}],
			[{ subChatId: 1 }, { unique: true, partialFilterExpression: { state: "running" } }],
			[{ toolUuid: 1 }, { unique: true, partialFilterExpression: { toolUuid: { $exists: true } } }],
		] as const) {
			subChatRuns
				.createIndex(keys, options)
				.catch((e) => logger.error(e, "Error creating index for subChatRuns"));
		}
		// Deployment-scope names are unique across the deployment: two
		// administrators must not publish two different procedures under one
		// `@name`. Partial, so the per-owner user rows above are untouched.
		skills
			.createIndex(
				{ scope: 1, name: 1 },
				{ unique: true, partialFilterExpression: { scope: "deployment" } }
			)
			.catch((e) => logger.error(e, "Error creating index for deployment skills by name"));
		// Serves "which projects are shared with me", which is a query by the
		// viewer's own email or one of their group names — both of them values
		// inside the same array, which is why one multikey index covers it.
		projects
			.createIndex({ "shares.email": 1 }, { sparse: true })
			.catch((e) => logger.error(e, "Error creating index for projects by share email"));
		projects
			.createIndex({ "shares.name": 1 }, { sparse: true })
			.catch((e) => logger.error(e, "Error creating index for projects by share group"));
		// A project page lists its conversations newest first. The trailing keys answer the ids of a
		// user's past chats in a project from the index alone (`searchPastChats`). It replaces the one
		// without them, dropped only once this one is built.
		conversations
			.createIndex(
				{ projectId: 1, updatedAt: -1, userId: 1, _id: 1, parentConversationId: 1 },
				{ partialFilterExpression: { projectId: { $exists: true } } }
			)
			.then(() => conversations.dropIndex("projectId_1_updatedAt_-1").catch(() => undefined))
			.catch((e) => logger.error(e, "Error creating index for conversations by projectId"));
		// Not strictly necessary, could use _id, but more convenient. Also for stats
		// To do stats on conversation messages
		conversations
			.createIndex({ "messages.createdAt": 1 }, { sparse: true })
			.catch((e) =>
				logger.error(e, "Error creating index for conversations by messages createdAt")
			);
		// Unique index for stats
		conversationStats
			.createIndex(
				{
					type: 1,
					"date.field": 1,
					"date.span": 1,
					"date.at": 1,
					distinct: 1,
				},
				{ unique: true }
			)
			.catch((e) =>
				logger.error(
					e,
					"Error creating index for conversationStats by type, date.field and date.span"
				)
			);
		// Allow easy check of last computed stat for given type/dateField
		conversationStats
			.createIndex({
				type: 1,
				"date.field": 1,
				"date.at": 1,
			})
			.catch((e) => logger.error(e, "Error creating index for abortedGenerations by updatedAt"));
		abortedGenerations
			.createIndex({ updatedAt: 1 }, { expireAfterSeconds: 30 })
			.catch((e) =>
				logger.error(
					e,
					"Error creating index for abortedGenerations by updatedAt and expireAfterSeconds"
				)
			);
		abortedGenerations
			.createIndex({ conversationId: 1 }, { unique: true })
			.catch((e) =>
				logger.error(e, "Error creating index for abortedGenerations by conversationId")
			);
		generations
			.createIndex({ generationId: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for generations by generationId"));
		generations
			.createIndex({ conversationId: 1, startedAt: -1 })
			.catch((e) =>
				logger.error(e, "Error creating index for generations by conversationId and startedAt")
			);
		generations
			.createIndex(
				{ userId: 1, updatedAt: -1 },
				{ partialFilterExpression: { userId: { $exists: true } } }
			)
			.catch((e) => logger.error(e, "Error creating index for generations by userId"));
		generations
			.createIndex(
				{ sessionId: 1, updatedAt: -1 },
				{ partialFilterExpression: { sessionId: { $exists: true } } }
			)
			.catch((e) => logger.error(e, "Error creating index for generations by sessionId"));
		// Serves the reaper's query: still-running runs ordered by heartbeat age.
		generations
			.createIndex({ status: 1, lastHeartbeatAt: 1 })
			.catch((e) =>
				logger.error(e, "Error creating index for generations by status and lastHeartbeatAt")
			);
		generations
			.createIndex(
				{ endedAt: 1 },
				{
					expireAfterSeconds: 7 * 24 * 60 * 60,
					partialFilterExpression: { endedAt: { $exists: true } },
				}
			)
			.catch((e) => logger.error(e, "Error creating TTL index for generations by endedAt"));

		// Unique so a retried insert is idempotent, and compound so it is also the
		// exact index the replay/tail range scan uses.
		generationEvents
			.createIndex({ generationId: 1, seq: 1 }, { unique: true })
			.catch((e) =>
				logger.error(e, "Error creating index for generationEvents by generationId and seq")
			);
		// The turn-scoped replay/tail scan, and the max-seq read a resumed producer
		// seeds its counter from. Not unique: legacy events lack the keys, and the
		// parked-call lease is what guarantees a single writer.
		generationEvents
			.createIndex({ conversationId: 1, messageId: 1, seq: 1 })
			.catch((e) => logger.error(e, "Error creating turn-scoped index for generationEvents"));
		generationEvents
			.createIndex({ createdAt: 1 }, { expireAfterSeconds: 24 * 60 * 60 })
			.catch((e) => logger.error(e, "Error creating TTL index for generationEvents by createdAt"));

		// Expired on the same 24h clock as generationEvents.
		nestedAgentCalls
			.createIndex({ conversationId: 1, messageId: 1, createdAt: 1 })
			.catch((e) => logger.error(e, "Error creating turn-scoped index for nestedAgentCalls"));
		nestedAgentCalls
			.createIndex({ createdAt: 1 }, { expireAfterSeconds: 24 * 60 * 60 })
			.catch((e) => logger.error(e, "Error creating TTL index for nestedAgentCalls by createdAt"));

		// One state document per turn; the unique key is what makes the upsert in
		// turnState.ts race-safe. Ended turns expire like ended generations do.
		turnStates
			.createIndex({ conversationId: 1, messageId: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating unique turn index for turnStates"));
		turnStates
			.createIndex({ endedAt: 1 }, { expireAfterSeconds: 7 * 24 * 60 * 60 })
			.catch((e) => logger.error(e, "Error creating TTL index for turnStates by endedAt"));
		// Serve the live feed's per-tick owner scan, like the same pair on `generations`.
		turnStates
			.createIndex(
				{ userId: 1, updatedAt: -1 },
				{ partialFilterExpression: { userId: { $exists: true } } }
			)
			.catch((e) => logger.error(e, "Error creating index for turnStates by userId"));
		turnStates
			.createIndex(
				{ sessionId: 1, updatedAt: -1 },
				{ partialFilterExpression: { sessionId: { $exists: true } } }
			)
			.catch((e) => logger.error(e, "Error creating index for turnStates by sessionId"));

		// One claim per reply a client sends: the unique key is what makes a repeat safe.
		messageSendClaims
			.createIndex({ conversationId: 1, replyId: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating unique index for messageSendClaims"));
		messageSendClaims
			.createIndex({ createdAt: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 })
			.catch((e) => logger.error(e, "Error creating TTL index for messageSendClaims"));

		// Messages waiting for a reply to end (ADR 0172). The client's id makes a repeat safe, and the
		// one `leader` row per chat makes sure only one batch is being sent.
		waitingMessages
			.createIndex({ conversationId: 1, id: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating unique index for waitingMessages"));
		waitingMessages
			.createIndex(
				{ conversationId: 1 },
				{ unique: true, partialFilterExpression: { leader: true } }
			)
			.catch((e) => logger.error(e, "Error creating leader index for waitingMessages"));
		waitingMessages
			.createIndex({ state: 1, leaseUntil: 1 })
			.catch((e) => logger.error(e, "Error creating index for waitingMessages by state"));
		waitingMessages
			.createIndex({ userId: 1 }, { partialFilterExpression: { userId: { $exists: true } } })
			.catch((e) => logger.error(e, "Error creating index for waitingMessages by userId"));
		waitingMessages
			.createIndex({ sessionId: 1 })
			.catch((e) => logger.error(e, "Error creating index for waitingMessages by sessionId"));
		waitingMessages
			.createIndex({ doneAt: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 })
			.catch((e) => logger.error(e, "Error creating TTL index for waitingMessages"));
		waitingMessages
			.createIndex({ keptUntil: 1 }, { partialFilterExpression: { keptUntil: { $exists: true } } })
			.catch((e) => logger.error(e, "Error creating index for waitingMessages by keptUntil"));

		parkedCalls
			.createIndex({ parkedCallId: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for parkedCalls by parkedCallId"));
		// The sweep itself: due rows, oldest first. Compound so a waiting row that is
		// not yet due costs nothing to skip.
		parkedCalls
			.createIndex({ status: 1, resumeAt: 1 })
			.catch((e) => logger.error(e, "Error creating index for parkedCalls by status and resumeAt"));
		parkedCalls
			.createIndex({ conversationId: 1 })
			.catch((e) => logger.error(e, "Error creating index for parkedCalls by conversationId"));
		// Rows outlive their usefulness once resumed; a week is long enough to debug a
		// run and short enough that the collection stays small.
		parkedCalls
			.createIndex({ createdAt: 1 }, { expireAfterSeconds: 7 * 24 * 60 * 60 })
			.catch((e) => logger.error(e, "Error creating TTL index for parkedCalls by createdAt"));

		// Paused sub-agent runs (ADR 0147): found by id, and by the turn they belong to.
		subAgentRuns
			.createIndex({ runId: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for subAgentRuns by runId"));
		subAgentRuns
			.createIndex({ conversationId: 1, messageId: 1, status: 1 })
			.catch((e) => logger.error(e, "Error creating index for subAgentRuns by turn"));
		subAgentRuns
			.createIndex({ createdAt: 1 }, { expireAfterSeconds: 7 * 24 * 60 * 60 })
			.catch((e) => logger.error(e, "Error creating TTL index for subAgentRuns by createdAt"));

		// A sub-agent's transcript: one per call, kept as long as the conversation.
		subAgentTranscripts
			.createIndex({ conversationId: 1, uuid: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for subAgentTranscripts"));

		mcpElicitations
			.createIndex({ elicitationId: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for mcpElicitations by elicitationId"));
		// Keyed off expiry, not creation: MCP_ELICITATION_TIMEOUT_MS is unbounded, and a row
		// swept while its form is still on screen makes answering it 404.
		mcpElicitations
			.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 24 * 60 * 60 })
			.catch((e) => logger.error(e, "Error creating TTL index for mcpElicitations by expiresAt"));

		// What is waiting in one user's conversations (`GET /api/v3/approvals` and its feed).
		mcpElicitations
			.createIndex({ conversationId: 1, status: 1 })
			.catch((e) => logger.error(e, "Error creating index for mcpElicitations by conversationId"));

		// Answers nothing has queued, newest first (`backfillApprovalResumes`): looked for across all
		// conversations on every approval sweep.
		mcpElicitations
			.createIndex({ status: 1, resolvedAt: -1 })
			.catch((e) => logger.error(e, "Error creating index for mcpElicitations by resolvedAt"));

		// The Needs-you inbox's browse asks (ADR 0116): one user's pending rows, sparse because
		// only the browse approver stores a `userId`.
		mcpElicitations
			.createIndex({ userId: 1, status: 1, expiresAt: 1 }, { sparse: true })
			.catch((e) => logger.error(e, "Error creating index for mcpElicitations by userId"));

		settings
			.createIndex({ sessionId: 1 }, { unique: true, sparse: true })
			.catch((e) => logger.error(e, "Error creating index for settings by sessionId"));
		settings
			.createIndex({ userId: 1 }, { unique: true, sparse: true })
			.catch((e) => logger.error(e, "Error creating index for settings by userId"));
		// Rows keyed by a bare sessionId belong to a visitor who never signed in (login moves
		// the row to the user and unsets `sessionId`). Where sign-in is configured nothing writes
		// them any more (audit M2); on an anonymous deployment they are live settings, so
		// `touchAnonymousSettings` refreshes `updatedAt` (daily) while the visitor returns, and
		// only a row unused for 7 days is swept.
		settings
			.createIndex(
				{ updatedAt: 1 },
				{
					expireAfterSeconds: 7 * 24 * 60 * 60,
					partialFilterExpression: { sessionId: { $exists: true } },
				}
			)
			.catch((e) => logger.error(e, "Error creating TTL index for anonymous settings"));
		// Per-model system prompts are gone; drop what is still stored. Floats
		// like the index builds around it: it only has to land eventually, since
		// nothing reads the fields any more.
		dropPerModelPrompts(settings)
			.then((n) => n > 0 && logger.info({ n }, "[settings] Dropped stored per-model prompts"))
			.catch((e) => logger.error(e, "Error dropping stored per-model prompts"));
		// The project agent profile is gone (ADR 0106, 2026-12-14); drop what is still stored.
		// Floats like the build above: nothing reads the collection any more.
		dropProjectAgentProfiles(this.getClient().db(settings.dbName))
			.then((dropped) => dropped && logger.info("[projects] Dropped the old agent profiles"))
			.catch((e) => logger.error(e, "Error dropping the old project agent profiles"));
		// Not unique any more (ADR 0093 §3.3): with resolution keyed on
		// `gatewayUserId`, one `(issuer, hfUserId)` can legitimately appear on a
		// stale record and on the record it will merge into — the old unique
		// index on `hfUserId` alone would refuse the second row outright.
		// Sequenced like the `skills` key change above, and done here rather than
		// through a `Migration` routine: Mongo refuses index DDL inside the
		// multi-document transaction every routine runs in (`migrations.ts`'s
		// `session.withTransaction`). Awaited for the same ordering reason as
		// `skills`: a write racing this build must not see a duplicate key
		// refused by an index that is on its way out.
		await users
			.createIndex({ issuer: 1, hfUserId: 1 })
			.then(() =>
				// The gateway's own id, once resolution moves onto it: unique, but
				// only over documents that have one, since not every account has
				// been backfilled yet (§4.3's lazy adoption on first post-upgrade
				// login).
				users.createIndex(
					{ gatewayUserId: 1 },
					{ unique: true, partialFilterExpression: { gatewayUserId: { $type: "string" } } }
				)
			)
			.then(() =>
				// Absent on a fresh install (never created), and already gone on a
				// re-run — either way not an error worth logging.
				users.dropIndex("hfUserId_1").catch(() => undefined)
			)
			.catch((e) => logger.error(e, "Error migrating the users hfUserId index (ADR 0093)"));
		users
			.createIndex({ sessionId: 1 }, { unique: true, sparse: true })
			.catch((e) => logger.error(e, "Error creating index for users by sessionId"));
		// No unicity because due to renames & outdated info from oauth provider, there may be the same username on different users
		users
			.createIndex({ username: 1 })
			.catch((e) => logger.error(e, "Error creating index for users by username"));
		// For stats queries filtering users by creation date
		users
			.createIndex({ createdAt: 1 })
			.catch((e) => logger.error(e, "Error creating index for users by createdAt"));
		// The generic preset's own migration match (§4.5), and the eventual
		// gateway-preset link-by-email if this app ever needs to look accounts
		// up by address; sparse since not every row has been touched since the
		// field started being written.
		users
			.createIndex({ emailNormalized: 1 }, { sparse: true })
			.catch((e) => logger.error(e, "Error creating index for users by emailNormalized"));
		// The ids a user carried before (ADR 0161): looked up when an owner key matches no current one,
		// and to see that no other account claims it.
		users
			.createIndex({ personKeyFormer: 1 }, { sparse: true })
			.catch((e) => logger.error(e, "Error creating index for users by personKeyFormer"));
		messageEvents
			.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 1 })
			.catch((e) => logger.error(e, "Error creating index for messageEvents by expiresAt"));
		sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }).catch((e) => logger.error(e));
		sessions
			.createIndex({ sessionId: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for sessions by sessionId"));

		// One document per (base, handle): `addText` finds-then-inserts, and two
		// turns of one conversation racing there would otherwise leave two
		// transcripts. Partial, because file documents carry no `sourceRef`.
		// A base that already holds duplicates refuses the build; that is
		// logged rather than fatal, and the race stays possible there until
		// the extras are removed.
		knowledgeDocuments
			.createIndex(
				{ storeId: 1, sourceRef: 1 },
				{ unique: true, partialFilterExpression: { sourceRef: { $type: "string" } } }
			)
			.catch((e) =>
				logger.error(
					e,
					"Error creating unique index for knowledgeDocuments by storeId and sourceRef " +
						"(duplicate transcripts already exist?)"
				)
			);
		knowledgeDocuments
			.createIndex({ storeId: 1, createdAt: -1 })
			.catch((e) => logger.error(e, "Error creating index for knowledgeDocuments by storeId"));
		// The other direction: deleting a conversation finds its transcript in
		// whichever base holds it, by handle alone.
		knowledgeDocuments
			.createIndex(
				{ sourceRef: 1 },
				{ partialFilterExpression: { sourceRef: { $type: "string" } } }
			)
			.catch((e) => logger.error(e, "Error creating index for knowledgeDocuments by sourceRef"));

		// Unique index for semaphore and migration results
		semaphores.createIndex({ key: 1 }, { unique: true }).catch((e) => logger.error(e));
		semaphores
			.createIndex({ deleteAt: 1 }, { expireAfterSeconds: 1 })
			.catch((e) => logger.error(e, "Error creating index for semaphores by deleteAt"));
		conversations
			.createIndex({
				"messages.from": 1,
				createdAt: 1,
			})
			.catch((e) =>
				logger.error(e, "Error creating index for conversations by messages from and createdAt")
			);

		conversations
			.createIndex({
				userId: 1,
				sessionId: 1,
			})
			.catch((e) =>
				logger.error(e, "Error creating index for conversations by userId and sessionId")
			);

		// For stats aggregation jobs that filter by createdAt/updatedAt alone
		conversations
			.createIndex({ createdAt: 1 })
			.catch((e) => logger.error(e, "Error creating index for conversations by createdAt"));
		conversations
			.createIndex({ updatedAt: 1 })
			.catch((e) => logger.error(e, "Error creating index for conversations by updatedAt"));

		config
			.createIndex({ key: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for config by key"));

		// The gateway's own banner ("N erasures waiting") and `pystino erasure
		// list` both page by pending-first; `_id` (the erasure_id) is already
		// the unique key.
		erasures
			.createIndex({ doneAt: 1, startedAt: 1 })
			.catch((e) => logger.error(e, "Error creating index for erasures by doneAt and startedAt"));

		// Dedup + the access-checked download lookup: one row per distinct
		// deliverable a conversation has produced.
		// One row per (name, content): the same bytes under another name are another
		// file's version. The earlier unique (conversationId, sha256) index is
		// replaced by this one and a plain lookup index.
		void (async () => {
			try {
				const indexes = await codeExecutionOutputs.indexes().catch(() => []);
				const old = indexes.find(
					(index) =>
						index.unique === true &&
						JSON.stringify(index.key) === JSON.stringify({ conversationId: 1, sha256: 1 })
				);
				await codeExecutionOutputs.createIndex(
					{ conversationId: 1, name: 1, sha256: 1 },
					{ unique: true }
				);
				if (old?.name) await codeExecutionOutputs.dropIndex(old.name);
				await codeExecutionOutputs.createIndex({ conversationId: 1, sha256: 1 });
			} catch (e) {
				logger.error(e, "Error creating index for codeExecutionOutputs by name and sha256");
			}
		})();
		// Conversation-delete cleanup lists a conversation's rows by this alone.
		codeExecutionOutputs
			.createIndex({ conversationId: 1 })
			.catch((e) =>
				logger.error(e, "Error creating index for codeExecutionOutputs by conversationId")
			);
		// Retention (ADR 0073's amendment, Administration → Storage) is
		// `DeliverableReaper`'s alone: it deletes bytes, metadata and message
		// records together. These used to carry a native 30-day TTL, which
		// raced the reaper — the TTL monitor removed a row the minute it
		// expired, the hourly reaper finds files through those rows, so the
		// GridFS bytes were usually left behind for good. An existing TTL index
		// is dropped and replaced by a plain one the sweep's range query uses.
		void replaceTtlIndex(codeExecutionOutputs, "codeExecutionOutputs");
		// The sweep's stale filter asks for `latestAt` first (`latestAt` set and
		// old; rows without one fall through to `createdAt`): sparse, so only
		// the rows a restore touched are in it.
		codeExecutionOutputs
			.createIndex({ latestAt: 1 }, { sparse: true })
			.catch((e) => logger.error(e, "Error creating index for codeExecutionOutputs by latestAt"));
		// Two saves racing on the same name must not store the same version
		// number: the loser (`storeDeliverable`) recomputes and retries. Rows
		// still without a version (the lazy back-fill's targets) sit outside it.
		codeExecutionOutputs
			.createIndex(
				{ conversationId: 1, name: 1, version: 1 },
				{ unique: true, partialFilterExpression: { version: { $exists: true } } }
			)
			.catch((e) =>
				logger.error(e, "Error creating index for codeExecutionOutputs by name and version")
			);
		// The sweep for orphaned bytes asks which files a row still names.
		codeExecutionOutputs
			.createIndex({ gridFsId: 1 })
			.catch((e) => logger.error(e, "Error creating index for codeExecutionOutputs by gridFsId"));

		liveDocuments
			.createIndex({ conversationId: 1, name: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for liveDocuments"));
		liveDocuments
			.createIndex({ updatedAt: 1 })
			.catch((e) => logger.error(e, "Error creating index for liveDocuments by updatedAt"));

		artifactEdits
			.createIndex({ conversationId: 1, id: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for artifactEdits"));
		artifactEditors
			.createIndex({ conversationId: 1, identifier: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for artifactEditors"));
		artifactEditors
			.createIndex({ "editors.key": 1 })
			.catch((e) => logger.error(e, "Error creating index for artifactEditors by key"));
		artifactEditors
			.createIndex({ beatAt: 1 }, { expireAfterSeconds: 24 * 3600 })
			.catch((e) => logger.error(e, "Error creating index for artifactEditors expiry"));

		// One record per distinct output of a run, and the loader's lookup.
		codeRunFiles
			.createIndex({ conversationId: 1, messageId: 1, runKey: 1, fingerprint: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for codeRunFiles"));
		// The same retention as the bytes they name, swept with them.
		void replaceTtlIndex(codeRunFiles, "codeRunFiles");

		// One entry per conversation, owner and URL; the TTL index expires each at
		// its own `expiresAt` (written from CHAT_WEBFETCH_CACHE_DAYS).
		webFetchCache
			.createIndex({ conversationId: 1, userId: 1, url: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for webFetchCache by conversation"));
		webFetchCache
			.createIndex({ userId: 1 })
			.catch((e) => logger.error(e, "Error creating index for webFetchCache by userId"));
		webFetchCache
			.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
			.catch((e) => logger.error(e, "Error creating TTL index for webFetchCache"));

		agentReviewUserSettings
			.createIndex({ userId: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for agentReviewUserSettings"));
		agentReviewLog
			.createIndex({ time: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 })
			.catch((e) => logger.error(e, "Error creating TTL index for agentReviewLog"));
		// The log view: newest first, optionally narrowed to a machine, an outcome or a class.
		agentReviewLog
			.createIndex({ time: -1, _id: -1 })
			.catch((e) => logger.error(e, "Error creating index for agentReviewLog by time"));
		agentReviewLog
			.createIndex({ deviceId: 1, time: -1 })
			.catch((e) => logger.error(e, "Error creating index for agentReviewLog by device"));
		agentReviewLog
			.createIndex({ outcome: 1, time: -1 })
			.catch((e) => logger.error(e, "Error creating index for agentReviewLog by outcome"));
		agentReviewLog
			.createIndex({ class: 1, time: -1 })
			.catch((e) => logger.error(e, "Error creating index for agentReviewLog by class"));
		agentReviewLog
			.createIndex({ userId: 1, time: -1 })
			.catch((e) => logger.error(e, "Error creating index for agentReviewLog by userId"));

		codeAudit
			.createIndex({ at: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 })
			.catch((e) => logger.error(e, "Error creating TTL index for codeAudit"));
		codeSessionConnectors
			.createIndex({ userId: 1, deviceId: 1, sessionId: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for codeSessionConnectors"));
		// A session nobody has touched for a year loses its opt-in (back to none, the safe side).
		codeSessionConnectors
			.createIndex({ updatedAt: 1 }, { expireAfterSeconds: 365 * 24 * 60 * 60 })
			.catch((e) => logger.error(e, "Error creating TTL index for codeSessionConnectors"));
		codeRunTokens
			.createIndex({ tokenHash: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for codeRunTokens by hash"));
		codeRunTokens
			.createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 })
			.catch((e) => logger.error(e, "Error creating TTL index for codeRunTokens"));
		codeRunTokens
			.createIndex({ userId: 1, deviceId: 1, rootSessionId: 1 })
			.catch((e) => logger.error(e, "Error creating index for codeRunTokens by session"));
		codeReviewMarks
			.createIndex({ userId: 1, deviceId: 1, sessionId: 1, turn: 1, path: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for codeReviewMarks"));
		codeReviewMarks
			.createIndex({ updatedAt: 1 }, { expireAfterSeconds: 365 * 24 * 60 * 60 })
			.catch((e) => logger.error(e, "Error creating TTL index for codeReviewMarks"));
		// One row per prompt sent; the reviewer reads a session's rows, and they expire after 90 days.
		codeMessageOrigins
			.createIndex({ userId: 1, deviceId: 1, sessionId: 1, clientMessageId: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for codeMessageOrigins"));
		codeMessageOrigins
			.createIndex({ at: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 })
			.catch((e) => logger.error(e, "Error creating TTL index for codeMessageOrigins"));
		codeApprovals
			.createIndex({ userId: 1, deviceId: 1, sessionId: 1, requestId: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for codeApprovals"));
		codeApprovals
			.createIndex({ userId: 1, deviceId: 1, rootId: 1 })
			.catch((e) => logger.error(e, "Error creating root index for codeApprovals"));
		codeApprovals
			.createIndex({ at: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 })
			.catch((e) => logger.error(e, "Error creating TTL index for codeApprovals"));
		codeAudit
			.createIndex({ userId: 1, at: -1 })
			.catch((e) => logger.error(e, "Error creating index for codeAudit by userId"));
		// The newest step the user put one session on (`code/relay/policy.ts`).
		codeAudit
			.createIndex({ userId: 1, deviceId: 1, sessionId: 1, at: -1 })
			.catch((e) => logger.error(e, "Error creating index for codeAudit by session"));

		// Relayed coordination (ADR 0121). One ticket per galopin card; the TTL is the expiry
		// (the code also checks `expiresAt`: Mongo's TTL monitor runs once a minute).
		codeRelayTickets
			.createIndex({ deviceId: 1, requestId: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating unique index for codeRelayTickets"));
		codeRelayTickets
			.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
			.catch((e) => logger.error(e, "Error creating TTL index for codeRelayTickets"));
		codeRelayTickets
			.createIndex({ userId: 1, state: 1 })
			.catch((e) => logger.error(e, "Error creating index for codeRelayTickets by userId"));
		// The hop and depth of a target session lasts 24 hours from its last delivery.
		codeRelayLedger
			.createIndex({ at: 1 }, { expireAfterSeconds: 24 * 60 * 60 })
			.catch((e) => logger.error(e, "Error creating TTL index for codeRelayLedger"));
		codeRelayLedger
			.createIndex({ userId: 1 })
			.catch((e) => logger.error(e, "Error creating index for codeRelayLedger by userId"));
		// Counters need an hour of history at most.
		codeRelayEvents
			.createIndex({ at: 1 }, { expireAfterSeconds: 2 * 60 * 60 })
			.catch((e) => logger.error(e, "Error creating TTL index for codeRelayEvents"));
		codeRelayEvents
			.createIndex({ userId: 1, kind: 1, at: -1 })
			.catch((e) => logger.error(e, "Error creating index for codeRelayEvents by userId"));
		codeRelayEvents
			.createIndex({ deviceId: 1, kind: 1, at: -1 })
			.catch((e) => logger.error(e, "Error creating index for codeRelayEvents by deviceId"));

		// A person's schedules, in creation order (the list and the per-user cap).
		schedules
			.createIndex({ userId: 1, createdAt: 1 })
			.catch((e) => logger.error(e, "Error creating index for schedules by userId"));
		// The scheduler's due scan: enabled rows whose next run has come.
		schedules
			.createIndex({ enabled: 1, nextRunAt: 1 })
			.catch((e) => logger.error(e, "Error creating index for schedules by nextRunAt"));
		// One row per browser, wherever it is; a person's devices by owner.
		pushSubscriptions
			.createIndex({ endpoint: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating unique index for pushSubscriptions endpoint"));
		pushSubscriptions
			.createIndex({ userId: 1, createdAt: 1 })
			.catch((e) => logger.error(e, "Error creating index for pushSubscriptions by userId"));
		// A schedule's history, newest first; erasure and merge go by owner.
		scheduleRuns
			.createIndex({ scheduleId: 1, firedAt: -1 })
			.catch((e) => logger.error(e, "Error creating index for scheduleRuns by schedule"));
		scheduleRuns
			.createIndex({ userId: 1 })
			.catch((e) => logger.error(e, "Error creating index for scheduleRuns by userId"));
		scheduleStepRestores
			.createIndex({ userId: 1, deviceId: 1, sessionId: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for scheduleStepRestores"));
		scheduleStepRestores
			.createIndex({ updatedAt: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 })
			.catch((e) => logger.error(e, "Error creating TTL index for scheduleStepRestores"));
		scheduleGrants
			.createIndex({ userId: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating unique index for scheduleGrants by userId"));
		// Run rows are the audit record, kept 90 days like codeAudit.
		scheduleRuns
			.createIndex({ firedAt: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 })
			.catch((e) => logger.error(e, "Error creating TTL index for scheduleRuns"));

		// A person's paired machines, newest first.
		codeDevices
			.createIndex({ userId: 1, updatedAt: -1 })
			.catch((e) => logger.error(e, "Error creating index for codeDevices by userId"));
		// One row per (user, machine): a machine reconnecting with the same
		// `X-Pystino-Machine-Id` updates its existing row rather than
		// spawning a second one (`machines.ts`'s `onHello`).
		codeDevices
			.createIndex({ userId: 1, machineId: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating unique index for codeDevices by machineId"));

		// A pairing is single use and short lived: one per (user, machine), gone at expiry.
		codeAppPairings
			.createIndex({ userId: 1, machineId: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for codeAppPairings"));
		codeAppPairings
			.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
			.catch((e) => logger.error(e, "Error creating TTL index for codeAppPairings"));
		codePairingCodes
			.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
			.catch((e) => logger.error(e, "Error creating TTL index for codePairingCodes"));

		// Several cloud environments per user, each in its own slot (unique per user, so the per-user
		// limit holds under a race); the one-time code and the credential are found by hash.
		// App sign-ins (ADR 0169). Unique and sparse: the lookups are by hash.
		for (const key of ["accessHash", "familyHash"]) {
			appSignIns
				.createIndex({ [key]: 1 }, { unique: true, sparse: true })
				.catch((e) => logger.error(e, `Error creating index for appSignIns by ${key}`));
		}
		appSignIns
			.createIndex({ userId: 1, lastUsedAt: -1 })
			.catch((e) => logger.error(e, "Error creating index for appSignIns by userId"));
		appSignIns
			.createIndex({ deleteAt: 1 }, { expireAfterSeconds: 0 })
			.catch((e) => logger.error(e, "Error creating TTL index for appSignIns"));
		appSignInRequests
			.createIndex({ userId: 1 })
			.catch((e) => logger.error(e, "Error creating index for appSignInRequests by userId"));
		appSignInRequests
			.createIndex({ deleteAt: 1 }, { expireAfterSeconds: 0 })
			.catch((e) => logger.error(e, "Error creating TTL index for appSignInRequests"));
		cloudEnvironments
			.createIndex({ userId: 1, createdAt: 1 })
			.catch((e) => logger.error(e, "Error creating index for cloudEnvironments by userId"));
		cloudEnvironments
			.createIndex(
				{ userId: 1, slot: 1 },
				{ unique: true, partialFilterExpression: { slot: { $exists: true } } }
			)
			.catch((e) => logger.error(e, "Error creating unique slot index for cloudEnvironments"));
		cloudEnvironments
			.createIndex({ "enrolment.codeHash": 1 }, { sparse: true })
			.catch((e) => logger.error(e, "Error creating index for cloudEnvironments by code"));
		cloudEnvTokens
			.createIndex({ tokenHash: 1, environmentId: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for cloudEnvTokens by hash"));
		cloudEnvTokens
			.createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 })
			.catch((e) => logger.error(e, "Error creating TTL index for cloudEnvTokens"));
		cloudEnvTokens
			.createIndex({ environmentId: 1 })
			.catch((e) => logger.error(e, "Error creating index for cloudEnvTokens by environment"));

		await blobStore.ensureIndexes();
	}
}

export let collections: ReturnType<typeof Database.prototype.getCollections>;

export const ready = (async () => {
	if (!building) {
		const db = await Database.getInstance();
		collections = db.getCollections();
	} else {
		// At build time there is no database; nothing reads a collection then.
		collections = {} as unknown as ReturnType<typeof Database.prototype.getCollections>;
	}
})();

// A spec file may end before the connection is up, and then has its server stopped under it:
// the test set-up waits for every start listed here first.
if (import.meta.env.MODE === "test") {
	const starting = globalThis as { cereaDatabaseStarts?: Promise<void>[] };
	(starting.cereaDatabaseStarts ??= []).push(ready);
}

export async function getCollectionsEarly(): Promise<
	ReturnType<typeof Database.prototype.getCollections>
> {
	await ready;
	if (!collections) {
		throw new Error("Database not initialized");
	}
	return collections;
}
