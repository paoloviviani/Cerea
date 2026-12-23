# Configuration keys: before and after the typed schema

Generated from `src/lib/server/env/schema.ts` and the frozen pre-refactor inventory `baseline.before.json` by `table.ts` (the spec `schema.spec.ts` fails when this file is stale; run it with `UPDATE_ENV_TABLE=1` to rewrite it). ADR 0155 step 1: a refactor, no new setting, no changed default.

**Before**: how the code read the key (comparison shapes found at its call sites, `.env` entry, files). **After**: the schema type and where the value comes from. *Source* `config` = environment, overridden by the administrator's saved row when the config manager is on; `env` / `process` = environment only, a database row never changes it. Booleans keep their convention: `on` = on unless exactly `false`, `off` = on only if exactly `true` (exact match: no trimming, `1` and `TRUE` are not `true`). Numbers are carried as the raw string and clamped by the named helper at the site, which is where the default comes from.

## Models and gateway

| Key | Before (compares) | `.env` | After: type | Source | Default when unset | Read in (before) |
| --- | --- | --- | --- | --- | --- | --- |
| `OPENAI_BASE_URL` | string / helper | empty | url | config | empty (no models) | admin.ts, agentReviewModels.ts, code/cloud/settings.ts, code/machineAuth.ts, gatewayServer.ts, gatewaySession.ts, identity/gatewayLogin.ts, imageGeneration.ts, liveTranscriptionProxy.ts, models.ts, services/probes.ts, textGeneration/builtinTools/gatewaySearchTool.ts, textGeneration/mcp/runMcpFlow.ts, transcription.ts, usage/enabled.ts, visibleModels.ts, routes/api/v2/debug/config/+server.ts, routes/api/v2/gateway/[...path]/+server.ts, routes/api/v2/user/billing-orgs/+server.ts |
| `OPENAI_API_KEY` | string / helper | empty | secret | config | empty | apiToken.ts, endpoints/openai/endpointOai.ts, models.ts, textGeneration/mcp/runMcpFlow.ts, turnCostSettle.ts, routes/api/v2/debug/config/+server.ts |
| `USE_USER_TOKEN` | `===true` | empty | boolean, on only if exactly "true" | config | off | apiToken.ts, backgroundTasks/runner.ts, endpoints/openai/endpointOai.ts, gatewaySession.ts, identity/gatewayLogin.ts, textGeneration/mcp/runMcpFlow.ts, turnCostSettle.ts, routes/api/v2/trackio/status/+server.ts |
| `MODELS` | string / helper | empty | json | config | empty (no overrides) | models.ts |
| `TASK_MODEL` | string / helper | empty | string | config | empty (the first model) | models.ts, textGeneration/title.ts, routes/api/v2/admin/title-model/+server.ts, routes/api/v2/feature-flags/+server.ts |
| `TITLE_MODEL` | string / helper | empty | string | config | empty | titleModel.ts |
| `HIDDEN_MODELS` | string / helper | empty | string | config | empty | hiddenModels.ts |
| `LLM_SUMMARIZATION` | `!==true` `===true` | `true` | boolean, on only if exactly "true" | config | off | textGeneration/title.ts, routes/api/v2/feature-flags/+server.ts |
| `REASONING_SUMMARY` | string / helper | commented | boolean, on only if exactly "true" | config | off | textGeneration/generate.ts |
| `WEB_SEARCH_MODEL` | string / helper | empty | string | config | empty (the screen's choice, then the group's search policy) | webSearch/config.ts |
| `CHAT_IMAGE_MODEL` | string / helper | empty | string | config | empty (none) | imageGeneration.ts |
| `CHAT_TRANSCRIPTION_MODEL` | string / helper | empty | string | config | empty (none) | transcription.ts |
| `CHAT_SPEECH_MODEL` | string / helper | absent | string | config | empty (the first speech model) |  |
| `TRANSCRIPTION_MODEL` | string / helper | empty | string | config | empty | transcription.ts, routes/api/transcribe/+server.ts |
| `TRANSCRIPTION_BASE_URL` | string / helper | empty | url | config | empty | transcription.ts |
| `RATE_LIMIT` | string / helper | empty | string | config | empty (no limit) | usageLimits.ts |
| `USAGE_LIMITS` | string / helper | `{}` | json | config | {} | usageLimits.ts |
| `CHAT_USAGE_ENABLED` | `!==false` | empty | boolean, on unless exactly "false" | config | on | usage/enabled.ts |
| `EXA_API_KEY` | string / helper | empty | secret | config | empty (connector not offered) | mcp/serverOverlays.ts, routes/api/mcp/health/+server.ts |
| `PYSTINO_VERSION` | string / helper | commented | string | config | empty | services/probes.ts |

## Chat features

| Key | Before (compares) | `.env` | After: type | Source | Default when unset | Read in (before) |
| --- | --- | --- | --- | --- | --- | --- |
| `CHAT_DICTATION` | string / helper | empty | string | config | empty (decided from the legacy transcription settings) | dictation.ts |
| `CHAT_CODE_MODE` | `!==false` | empty | boolean, on unless exactly "false" | config | on | codeMode.ts |
| `CHAT_COMPACTION_PERCENT` | string / helper | absent | number (parsed by compactionPercent.ts, not the schema) | config | 80 (outside the range is clamped; unreadable reads as 80) |  |
| `CHAT_DELEGATION` | `!==false` | empty | boolean, on unless exactly "false" | config | on | delegation.ts |
| `CHAT_MEMORY_ENABLED` | `!==false` | empty | boolean, on unless exactly "false" | config | on | memoryEnabled.ts |
| `CHAT_KNOWLEDGE_ENABLED` | `!==false` | empty | boolean, on unless exactly "false" | config | on | knowledgeEnabled.ts |
| `CHAT_KNOWLEDGE_HYBRID` | `!==false` | empty | boolean, on unless exactly "false" | config | on | knowledge/hybrid.ts |
| `CHAT_ASK_USER_QUESTION_ENABLED` | `!==false` | empty | boolean, on unless exactly "false" | config | on | askUserQuestionEnabled.ts |
| `CHAT_AUTO_PERMISSIONS` | `!==false` | empty | boolean, on unless exactly "false" | config | on | agentReview.ts |
| `CHAT_SCHEDULES_ENABLED` | `!==false` | empty | boolean, on unless exactly "false" | config | on | schedules/limits.ts |
| `CHAT_SCHEDULES_MAX_PER_USER` | string / helper | empty | number | config | 20 (not a positive whole number reads as the default) | schedules/limits.ts |
| `CHAT_CODE_TOOL_ENABLED` | `===true` | empty | boolean, on only if exactly "true" | config | off | codeExecution/browserBackend.ts, codeExecution/serverBackend.ts |
| `CHAT_CODE_EXECUTION` | string / helper | empty | enum (browser, server, off) | config | browser | codeExecution/backend.ts |
| `CHAT_CODE_RUN_TIMEOUT_SECONDS` | string / helper | empty | number | config | 60 (held between 5 and 300) | codeRunLimit.ts |
| `CHAT_CODE_EXECUTION_DEADLINE_SECONDS` | string / helper | empty | number | config | derived from the run limit (held between 1 s and 1 h) | codeExecution/deadlines.ts |
| `CODE_PAUSED_WAIT_MS` | string / helper | empty | number | config | 900000 (held between 2 and 60 minutes) | codeExecution/deadlines.ts |
| `CHAT_CONSOLE_ENABLED` | `===true` | empty | boolean, on only if exactly "true" | config | off | routes/api/v2/feature-flags/+server.ts |
| `CHAT_PSEUDO_LOCALE` | `===true` | empty | boolean, on only if exactly "true" | config | off | localeSettings.ts |
| `CHAT_PYODIDE_PYPI_DISABLED` | `!==true` | empty | boolean, on only if exactly "true" | config | off | routes/api/v2/feature-flags/+server.ts |
| `CHAT_SKILLS_DISABLED` | string / helper | commented | string | process | empty (all on) | skills/adminSkills.ts |
| `CHAT_SLIDES_DEFAULTS` | string / helper | empty | json | config | empty | slideDefaults.ts |
| `ADMIN_INSTRUCTIONS` | string / helper | empty | string | config | empty | adminInstructions.ts |
| `ADMIN_INSTRUCTIONS_VISIBLE` | string / helper | empty | string | config | empty | adminInstructions.ts |
| `STARTER_SUGGESTIONS` | string / helper | empty | string | config | empty | starterSuggestions.ts |
| `CHAT_BROWSER_ENABLED` | `===true` | empty | boolean, on only if exactly "true" | config | off | browser/settings.ts |
| `CHAT_BROWSER_MAX_FILE_MB` | string / helper | empty | number | config | the browser module's default (clamped) | browser/settings.ts |
| `CHAT_BROWSER_SITES_ALLOW` | string / helper | empty | string | config | empty | browser/settings.ts |
| `CHAT_BROWSER_SITES_DENY` | string / helper | empty | string | config | empty | browser/settings.ts |
| `FETCH_BACKEND` | string / helper | empty | string | config | empty | fetching/index.ts |
| `PLAYWRIGHT_WS_ENDPOINT` | string / helper | empty | string | config | empty (off) | documents/mermaidRender.ts, fetching/playwright.ts, services/probes.ts, slides/renderPdf.ts |
| `CHAT_WEBFETCH_CACHE_DAYS` | string / helper | empty | number | config | 7 (max 365) | webFetchCache.ts |
| `CHAT_WEBFETCH_FRESH_MINUTES` | string / helper | empty | number | config | 10 (max 1440) | webFetchCache.ts |
| `CHAT_TURN_MAX_MINUTES` | string / helper | empty | number | config | 30 (at least 1) | generation/turnCap.ts |
| `CHAT_STREAM_IDLE_TIMEOUT_MS` | string / helper | empty | number | config | 300000 (at least 30000) | textGeneration/utils/idleTimeout.ts |
| `CHAT_STREAM_TOOLCALL_IDLE_TIMEOUT_MS` | string / helper | empty | number | config | 1200000 (never below the base limit) | textGeneration/utils/idleTimeout.ts |
| `AUTO_REVIEW_TIMEOUT_SECONDS` | string / helper | empty | number | config | 20 (at least 1) | review/call.ts |
| `AUTO_REVIEW_WATCHDOG_SECONDS` | string / helper | empty | number | config | 60 (at least 1) | review/service.ts |
| `ENABLE_DATA_EXPORT` | `!==true` | `true` | boolean, on only if exactly "true" | config | off | routes/api/v2/export/+server.ts |

## Sign-in and sessions

| Key | Before (compares) | `.env` | After: type | Source | Default when unset | Read in (before) |
| --- | --- | --- | --- | --- | --- | --- |
| `OPENID_CLIENT_ID` | string / helper | empty | string | config | empty (no sign-in) | adminToken.ts, auth.ts |
| `OPENID_CLIENT_SECRET` | string / helper | empty | secret | config | empty | auth.ts |
| `OPENID_PROVIDER_URL` | string / helper | empty | url | config | empty | auth.ts, code/machineAuth.ts |
| `OPENID_INTERNAL_URL` | string / helper | empty | url | config | empty | auth.ts, code/machineAuth.ts |
| `OPENID_LOGOUT_URL` | string / helper | empty | url | config | empty | auth.ts |
| `OPENID_SCOPES` | string / helper | `openid profile inference-api read-mcp read-billing` | string | config | the shipped list in .env | auth.ts |
| `OPENID_NAME_CLAIM` | string / helper | `name` | string | config | name | auth.ts |
| `OPENID_TOLERANCE` | string / helper | empty | string | config | empty | auth.ts |
| `OPENID_RESOURCE` | string / helper | empty | string | config | empty | auth.ts |
| `OPENID_CONFIG` | string / helper | empty | json | config | {} | adminToken.ts, auth.ts |
| `OPENID_OFFLINE_ACCESS` | `!==off` | empty | string | config | on (any value other than off) | auth.ts |
| `ALLOWED_USER_EMAILS` | string / helper | `[]` | json | config | [] | routes/login/callback/+server.ts |
| `ALLOWED_USER_DOMAINS` | string / helper | `[]` | json | config | [] | routes/login/callback/+server.ts |
| `ALTERNATIVE_REDIRECT_URLS` | string / helper | `[]` | json | config | empty | auth.ts, routes/login/callback/+server.ts |
| `AUTOMATIC_LOGIN` | `===true` | empty | boolean, on only if exactly "true" | config | off | hooks/handle.ts |
| `COOKIE_NAME` | string / helper | `hf-chat` | string | config | hf-chat | auth.ts, hooks/handle.ts, sharing/publicHook.ts, routes/galopin/[file]/+server.ts, routes/logout/+server.ts |
| `COOKIE_SAMESITE` | string / helper | empty | enum (lax, none, strict) | config | empty (lax) | auth.ts |
| `COOKIE_SECURE` | `===true` | empty | tri-state: unset/empty, else exactly "true" | config | empty (secure unless dev or ALLOW_INSECURE_COOKIES) | auth.ts |
| `ALLOW_INSECURE_COOKIES` | `!==true` `===true` | `false` | boolean, on only if exactly "true" | config | off | auth.ts |
| `ALLOW_IFRAME` | `===true` | `false` | boolean, on only if exactly "true" | config | off | auth.ts, hooks/handle.ts |
| `COUPLE_SESSION_WITH_COOKIE_NAME` | string / helper | empty | string | config | empty (not coupled) | auth.ts |
| `LOGOUT_ALSO_CLEAR_COOKIES` | string / helper | empty | string | config | empty | routes/logout/+server.ts |
| `CHAT_MIGRATE_ISSUER_FROM` | string / helper | empty | string | config | empty | routes/login/callback/updateUser.ts |
| `ADMIN_TOKEN` | string / helper | empty | secret | config | empty (a random token each start) | adminToken.ts |
| `ADMIN_API_SECRET` | string / helper | empty | secret | config | empty | hooks/handle.ts |
| `ADMIN_CLI_LOGIN` | `===true` | `false` | boolean, on only if exactly "true" | config | off | adminToken.ts |
| `CHAT_SECRET_KEY` | string / helper | commented | secret | process | empty (stored secrets are not encrypted) | euroOffice/tokens.ts, mcp/secretBox.ts |
| `CHAT_ERASURE_TOKEN` | string / helper | commented | secret | config | empty (the endpoints refuse) | internalAuth.ts |

## Code panel and machines

| Key | Before (compares) | `.env` | After: type | Source | Default when unset | Read in (before) |
| --- | --- | --- | --- | --- | --- | --- |
| `CODE_MACHINE_ISSUER` | string / helper | empty | url | config | OPENID_PROVIDER_URL | code/machineAuth.ts |
| `CODE_MACHINE_AUDIENCE` | string / helper | `pystino-api` | string | config | pystino-api | code/machineAuth.ts |
| `CODE_MACHINE_CLIENT_ID` | string / helper | `opencode-enrollment` | string | config | opencode-enrollment | code/machineAuth.ts |
| `CODE_MACHINE_FLOW` | string / helper | `auto` | enum (device, loopback, auto) | config | auto | code/machineAuth.ts |
| `CODE_GATEWAY_ORIGIN` | string / helper | empty | url | config | empty (the browser's own origin) | code/cloud/settings.ts, routes/api/v2/feature-flags/+server.ts, routes/galopin/[file]/+server.ts |
| `CHAT_REPLICAS` | string / helper | empty | number | config | 1 (below 1 or unreadable) | code/relay/facts.ts |
| `CODE_AGENTS_ENABLED` | `===true` | empty | boolean, on only if exactly "true" | config | off | codeEnabled.ts |
| `CODE_FILES_ENABLED` | `!==false` | empty | boolean, on unless exactly "false" | config | on | codeEnabled.ts |
| `CODE_FILE_WRITE_ENABLED` | `!==false` | empty | boolean, on unless exactly "false" | config | on | codeEnabled.ts |
| `CODE_TERMINAL_ENABLED` | `===true` | empty | boolean, on only if exactly "true" | config | off | codeEnabled.ts |
| `CODE_RELAYED_COORDINATION_ENABLED` | `!==false` | empty | boolean, on unless exactly "false" | config | on | codeEnabled.ts |
| `LOCAL_CONNECTORS_ENABLED` | `===true` | empty | boolean, on only if exactly "true" | config | off | codeEnabled.ts |
| `GALOPIN_DIST_DIR` | string / helper | empty | string | config | /app/galopin-dist | galopinDist.ts |
| `CHAT_WAKE_DEBOUNCE_MS` | string / helper | empty | number | config | 20000 | code/chatWake.ts |
| `CHAT_WAKE_TICK_MS` | string / helper | empty | number | config | 10000 | code/chatWake.ts |
| `CHAT_WAKE_TEST_SKIP_SUB_PREFIX` | string / helper | empty | string | config | empty | code/chatWake.ts |

## Database and storage

| Key | Before (compares) | `.env` | After: type | Source | Default when unset | Read in (before) |
| --- | --- | --- | --- | --- | --- | --- |
| `MONGODB_URL` | string / helper | empty | secret | config | empty (in-memory) | database.ts |
| `CHAT_VALKEY_URL` | string / helper | absent | secret | env | empty (in-process bus, Mongo polls) |  |
| `MONGODB_DB_NAME` | string / helper | `chat-ui` | string | config | chat-ui | database.ts |
| `MONGODB_DIRECT_CONNECTION` | `===true` | `false` | boolean, on only if exactly "true" | config | off | database.ts |
| `MONGO_STORAGE_PATH` | string / helper | empty | string | config | empty (a temporary directory) | database.ts |
| `CHAT_PG_URL` | string / helper | commented | secret | env | empty (knowledge search off) | knowledge/db.ts |
| `CHAT_BLOB_STORE` | string / helper | commented | enum (gridfs, s3) (parsed by blobs/config.ts, not the schema) | env | gridfs | blobs/config.ts |
| `CHAT_S3_ENDPOINT` | string / helper | commented | url (parsed by blobs/config.ts, not the schema) | env | empty | blobs/config.ts |
| `CHAT_S3_REGION` | string / helper | commented | string (parsed by blobs/config.ts, not the schema) | env | us-east-1 with an endpoint, else required | blobs/config.ts |
| `CHAT_S3_BUCKET` | string / helper | commented | string (parsed by blobs/config.ts, not the schema) | env | empty | blobs/config.ts |
| `CHAT_S3_ACCESS_KEY_ID` | string / helper | commented | secret (parsed by blobs/config.ts, not the schema) | env | empty | blobs/config.ts |
| `CHAT_S3_SECRET_ACCESS_KEY` | string / helper | commented | secret (parsed by blobs/config.ts, not the schema) | env | empty | blobs/config.ts |
| `CHAT_S3_FORCE_PATH_STYLE` | string / helper | commented | raw string (parsed by blobs/config.ts, not the schema) | env | decided by the endpoint | blobs/config.ts |
| `CHAT_S3_PREFIX` | string / helper | commented | string (parsed by blobs/config.ts, not the schema) | env | empty | blobs/config.ts |
| `CHAT_S3_SSE` | string / helper | commented | enum (AES256, aws:kms) (parsed by blobs/config.ts, not the schema) | env | empty | blobs/config.ts |
| `CHAT_S3_SSE_KMS_KEY_ID` | string / helper | commented | string (parsed by blobs/config.ts, not the schema) | env | empty | blobs/config.ts |
| `CHAT_S3_CREATE_BUCKET` | string / helper | commented | raw string (parsed by blobs/config.ts, not the schema) | env | off | blobs/config.ts |
| `CHAT_FILE_RETENTION_DAYS` | string / helper | empty | number (parsed by execution/deliverables.ts, not the schema) | config | 30 (not a whole number in range reads as the default) | execution/deliverables.ts |

## Connectors (MCP)

| Key | Before (compares) | `.env` | After: type | Source | Default when unset | Read in (before) |
| --- | --- | --- | --- | --- | --- | --- |
| `MCP_APPS` | string / helper | empty | string | config | per `appsMode.parse` | mcp/appsMode.ts |
| `MCP_SERVERS` | string / helper | empty | json | config | [] | mcp/registry.ts |
| `MCP_FORWARD_HF_USER_TOKEN` | `===true` | empty | boolean, on only if exactly "true" | config | off | mcp/serverOverlays.ts, routes/api/mcp/health/+server.ts |
| `MCP_DISABLE_ELICITATION` | `!==true` | empty | boolean, on only if exactly "true" | config | off | mcp/elicitationConfig.ts |
| `MCP_ELICITATION_TIMEOUT_MS` | string / helper | empty | number | config | 3600000 | mcp/elicitationConfig.ts |
| `MCP_TOOL_TIMEOUT_MS` | string / helper | empty | number | config | 120000 | mcp/httpClient.ts |

## Network safety

| Key | Before (compares) | `.env` | After: type | Source | Default when unset | Read in (before) |
| --- | --- | --- | --- | --- | --- | --- |
| `MCP_ALLOW_INSECURE_URLS` | `===true` | empty | boolean, on only if exactly "true" | env | off | urlSafety.ts |
| `MCP_INTERNAL_HOSTS` | string / helper | empty | string | env | empty | urlSafety.ts |
| `CHAT_FETCH_ALLOW_INTERNAL_NETWORKS` | `!==true` | empty | boolean, on only if exactly "true" | env | off | urlSafety.ts |

## Files, documents and reading

| Key | Before (compares) | `.env` | After: type | Source | Default when unset | Read in (before) |
| --- | --- | --- | --- | --- | --- | --- |
| `CHAT_OCR_BASE_URL` | string / helper | empty | url | config | empty (the gateway's reader) | files/extractDocument.ts, services/probes.ts |
| `CHAT_OCR_API_KEY` | string / helper | empty | secret | config | empty | files/extractDocument.ts |
| `CHAT_OCR_MODEL` | string / helper | empty | string | config | empty | files/extractDocument.ts, knowledge/service.ts, services/probes.ts |
| `CHAT_OCR_TIMEOUT_MS` | string / helper | empty | number | config | 180000 (unreadable or not positive reads as the default) | files/extractDocument.ts |
| `CHAT_PDF_IMAGE_PAGES` | string / helper | `20` | number | config | 20 (unreadable reads as the default) | files/extractDocument.ts |

## Office editor and documents service

| Key | Before (compares) | `.env` | After: type | Source | Default when unset | Read in (before) |
| --- | --- | --- | --- | --- | --- | --- |
| `CHAT_GOTENBERG_URL` | string / helper | commented | url | config | empty (off) | office/gotenberg.ts |
| `CHAT_DOCUMENTS_URL` | string / helper | commented | url | config | empty (off) | documents/client.ts |
| `CHAT_DOCUMENTS_SECRET` | string / helper | commented | secret | config | empty | documents/client.ts |
| `CHAT_REDACTION_URL` | string / helper | commented | url | config | empty (the kit's own address) | services/probes.ts |
| `CHAT_EURO_OFFICE_URL` | string / helper | commented | url | config | empty (off) | euroOffice/config.ts |
| `CHAT_EURO_OFFICE_INTERNAL_URL` | string / helper | commented | url | config | empty | euroOffice/config.ts |
| `CHAT_EURO_OFFICE_CALLBACK_URL` | string / helper | commented | url | config | the public origin | euroOffice/config.ts |
| `CHAT_EURO_OFFICE_JWT_SECRET` | string / helper | commented | secret | process | empty | euroOffice/config.ts |

## Sharing and artifacts

| Key | Before (compares) | `.env` | After: type | Source | Default when unset | Read in (before) |
| --- | --- | --- | --- | --- | --- | --- |
| `ARTIFACT_SHARING_ENABLED` | `!==false` | commented | boolean, on unless exactly "false" | config | on | sharing/settings.ts |
| `ARTIFACT_MAX_VERSIONS` | string / helper | commented | number | config | unlimited (empty or 0) | artifactVersions/settings.ts |
| `ARTIFACT_SHARE_ORIGIN` | string / helper | commented | url | config | empty (links live on the app's origin) | sharing/urls.ts |
| `ARTIFACT_SHARE_PATH` | string / helper | commented | string | config | <base>/s | sharing/urls.ts |

## Sandbox and cloud environments

| Key | Before (compares) | `.env` | After: type | Source | Default when unset | Read in (before) |
| --- | --- | --- | --- | --- | --- | --- |
| `SANDBOX` | string / helper | empty | enum (off, local, remote) (parsed by sandbox/config.ts, not the schema) | env | off | sandbox/boot.ts, sandbox/config.ts |
| `SANDBOX_MANAGER_URL` | string / helper | empty | url (parsed by sandbox/config.ts, not the schema) | env | empty | sandbox/boot.ts, sandbox/config.ts |
| `SANDBOX_MANAGER_TOKEN` | string / helper | empty | secret (parsed by sandbox/config.ts, not the schema) | env | empty | sandbox/boot.ts, sandbox/config.ts |
| `SANDBOX_MANAGER_TLS_INSECURE` | string / helper | empty | raw string (parsed by sandbox/config.ts, not the schema) | env | empty | sandbox/boot.ts, sandbox/config.ts |
| `CLOUD_ENVIRONMENTS` | string / helper | empty | enum (off, local, remote) (parsed by sandbox/cloudConfig.ts, not the schema) | env | off | sandbox/cloudBoot.ts, sandbox/cloudConfig.ts |
| `CLOUD_MANAGER_URL` | string / helper | empty | url (parsed by sandbox/cloudConfig.ts, not the schema) | env | empty | sandbox/cloudBoot.ts, sandbox/cloudConfig.ts |
| `CLOUD_MANAGER_TOKEN` | string / helper | empty | secret (parsed by sandbox/cloudConfig.ts, not the schema) | env | empty | sandbox/cloudBoot.ts, sandbox/cloudConfig.ts |
| `CLOUD_MANAGER_TLS_INSECURE` | string / helper | empty | raw string (parsed by sandbox/cloudConfig.ts, not the schema) | env | empty | sandbox/cloudBoot.ts, sandbox/cloudConfig.ts |
| `CLOUD_ENV_CEREA_URL` | string / helper | empty | url | env | PUBLIC_ORIGIN | code/cloud/settings.ts |
| `CLOUD_ENV_GATEWAY_URL` | string / helper | empty | url | env | CODE_GATEWAY_ORIGIN, then OPENAI_BASE_URL | code/cloud/settings.ts |
| `SANDBOX_MACHINES_ENABLED` | string / helper | empty | raw string (parsed by sandbox/cloudConfig.ts, not the schema) | env | empty | sandbox/cloudBoot.ts, sandbox/cloudConfig.ts |
| `SANDBOX_MACHINES_PER_USER` | string / helper | `3` | number | env | 3 | code/cloud/settings.ts |
| `CLOUD_ENVIRONMENTS_ENABLED` (saved row only) | string / helper | absent | boolean, on unless exactly "false" | config | on | code/cloud/settings.ts |

## Background work and timing

| Key | Before (compares) | `.env` | After: type | Source | Default when unset | Read in (before) |
| --- | --- | --- | --- | --- | --- | --- |
| `BACKGROUND_TASKS_MAX_PER_USER` | string / helper | empty | number | config | 3 (not a positive whole number reads as the default) | backgroundTasks/limits.ts |
| `BACKGROUND_TASKS_STALE_MS` | string / helper | empty | number | config | 120000 | backgroundTasks/runner.ts |
| `BACKGROUND_TASKS_SWEEP_MS` | string / helper | empty | number | config | 60000 | backgroundTasks/runner.ts |
| `GENERATION_HEARTBEAT_MS` | string / helper | empty | number | config | 10000 | generation/writer.ts |
| `GENERATION_REAP_AFTER_MS` | string / helper | empty | number | config | 90000 | generation/reaper.ts |
| `GENERATION_REAP_INTERVAL_MS` | string / helper | empty | number | config | 60000 | generation/reaper.ts |
| `PARKED_SWEEP_INTERVAL_MS` | string / helper | empty | number | config | 10000 | generation/parkedSweeper.ts |
| `DELIVERABLE_SWEEP_INTERVAL_MS` | string / helper | empty | number | config | 3600000 | execution/deliverables.ts |

## Operations and observability

| Key | Before (compares) | `.env` | After: type | Source | Default when unset | Read in (before) |
| --- | --- | --- | --- | --- | --- | --- |
| `LOG_LEVEL` | string / helper | `info` | string | config | info | logger.ts |
| `METRICS_ENABLED` | `!==true` `===true` | `false` | boolean, on only if exactly "true" | config | off | hooks/init.ts, metrics.ts, routes/metrics/+server.ts |
| `METRICS_PORT` | string / helper | `5565` | number | config | 5565 (invalid logs a warning and keeps the metrics server off) | metrics.ts |
| `ENABLE_CONFIG_MANAGER` | `!==true` `===true` | `true` | boolean, on only if exactly "true" | config | off | config.ts, routes/api/v2/admin/browser/+server.ts, routes/api/v2/admin/cloud-environments/+server.ts, routes/api/v2/admin/code-mode/+server.ts, routes/api/v2/admin/delegation/+server.ts, routes/api/v2/admin/dictation/+server.ts, routes/api/v2/admin/fetching/+server.ts, routes/api/v2/admin/hidden-models/+server.ts, routes/api/v2/admin/instructions/+server.ts, routes/api/v2/admin/mcp-apps/+server.ts, routes/api/v2/admin/slides/+server.ts, routes/api/v2/admin/starters/+server.ts, routes/api/v2/admin/storage/+server.ts, routes/api/v2/admin/title-model/+server.ts |
| `CHAT_VAPID_PUBLIC_KEY` | string / helper | commented | string | config | empty (push off) | push/vapid.ts |
| `CHAT_VAPID_PRIVATE_KEY` | string / helper | commented | secret | config | empty | push/vapid.ts |
| `CHAT_VAPID_SUBJECT` | string / helper | commented | string | config | empty | push/vapid.ts |

## Public app configuration

| Key | Before (compares) | `.env` | After: type | Source | Default when unset | Read in (before) |
| --- | --- | --- | --- | --- | --- | --- |
| `PUBLIC_ORIGIN` (public) | string / helper | empty | url | config | empty (the request origin) | lib/components/NavMenu.svelte, adminToken.ts, auth.ts, code/cloud/settings.ts, code/terminalServer.ts, euroOffice/config.ts, files/withheldDownloadToken.ts, galopinDist.ts, hooks/handle.ts, liveTranscriptionProxy.ts, mcp/apps/resource.ts, mcp/apps/sameOrigin.ts, mcp/localOauth.ts, mcp/oauth.ts, schedules/grants.ts, sharing/pages.ts, sharing/urls.ts, lib/utils/PublicConfig.svelte.ts, routes/+layout.svelte, routes/.well-known/oauth-cimd/+server.ts, routes/logout/+server.ts, routes/models/[...model]/+page.svelte |
| `PUBLIC_APP_NAME` (public) | string / helper | `Cerea` | string | config | Cerea | lib/components/NavMenu.svelte, lib/components/chat/ChatIntroduction.svelte, lib/components/icons/Logo.svelte, lib/components/mcp/MCPServerManager.svelte, lib/components/workspace/LocalConnectors.svelte, mcp/oauth.ts, routes/+layout.svelte, routes/+page.svelte, routes/.well-known/oauth-cimd/+server.ts, routes/manifest.webmanifest/+server.ts, routes/models/[...model]/+page.svelte, routes/resources/+page.svelte, routes/tools/extraction/+page.svelte, routes/tools/transcription/+page.svelte |
| `PUBLIC_APP_ASSETS` (public) | string / helper | `chatui` | string | config | chatui | push/notify.ts, lib/utils/PublicConfig.svelte.ts, routes/manifest.webmanifest/+server.ts |
| `PUBLIC_APP_DESCRIPTION` (public) | string / helper | `Making the community's best AI chat models available to everyone.` | string | config | empty | lib/components/chat/ChatIntroduction.svelte, routes/+layout.svelte |
| `PUBLIC_APPLE_APP_ID` (public) | string / helper | empty | string | config | empty (no banner) | routes/+layout.svelte |
| `PUBLIC_ANNOUNCEMENT_BANNERS` (public) | string / helper | commented | json | config | [] | lib/components/chat/ChatIntroduction.svelte |
| `PUBLIC_CAVEAT` (public) | string / helper | empty | string | config | empty | lib/components/chat/ChatWindow.svelte |
| `PUBLIC_COMMIT_SHA` (public) | string / helper | empty | string | config | empty | routes/settings/(nav)/application/+page.svelte |
| `PUBLIC_FEATURE_ANNOUNCEMENTS` (public) | string / helper | empty | string | config | empty | lib/components/chat/ChatWindow.svelte |
| `PUBLIC_GOOGLE_ANALYTICS_ID` (public) | string / helper | empty | string | config | empty | hooks/handle.ts |
| `PUBLIC_PLAUSIBLE_SCRIPT_URL` (public) | string / helper | empty | url | config | empty (off) | routes/+layout.svelte |
| `PUBLIC_TURIN_PHRASES` (public) | string / helper | `Com'è?,Va bin,Facciamo che iniziare?,Fuma c'anduma` | string | config | empty | lib/components/chat/ChatIntroduction.svelte |
