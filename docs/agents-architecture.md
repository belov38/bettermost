# Bettermost Native AI Agents Architecture & Contracts

This document specifies the architecture, PostgreSQL schema, REST/WebSocket API contracts, internal Runner WSS protocol, and Kubernetes execution-plane templates for Bettermost's native AI agent harness subsystem (Stage 1).

## 1. High-Level Architecture

Bettermost splits AI agent execution into two planes:

- **Control Plane (`bettermost/server`)**: Native Go backend inside the Bettermost server. Owns authentication/authorization, PostgreSQL persistence, Mattermost DM/thread posts, Agents 2.x compatibility endpoints, Harness extension REST/WS endpoints, K8s lifecycle management (`StatefulSet 0 ↔ 1`), idle-suspend reaping, and Context Handoff reconstruction.
- **Execution Plane (`bettermost-runner`)**: TypeScript (Node 24) daemon running inside a per-employee isolated sandbox — **one personal Kubernetes/k3s `StatefulSet` (`replicas: 0 ↔ 1`) per employee**, with automatic idle suspend, optional `runtimeClassName` (`runc` / `kata-fc` / `gvisor`), `automountServiceAccountToken: false`, strict `NetworkPolicy`, and Downward API metadata.
- **Transport (`Runner → Bettermost`)**: Each runner opens an **outbound WSS connection** to Bettermost (`/api/v4/harness/runner/ws`) authenticated by a per-environment bearer token (stored in Postgres only as a SHA-256 hash). Optional Tailscale (`tsnet`) transport is supported for private/hybrid topologies.
- **Supported Harnesses**:
  - `codex` — native `codex app-server` over stdio JSON-RPC.
  - `claude` — `@anthropic-ai/claude-agent-sdk` (bundled native binary) with per-environment `CLAUDE_CONFIG_DIR`.
  - `opencode` — `opencode serve` v1/v2 HTTP + SSE.
  - `antigravity` — Google Antigravity (`agy acp`) over stdio ACP (`@agentclientprotocol/sdk`), lazily installed into the workspace volume.

### Thread-Oriented UX & Ownership (Stage 1)

- Stage 1 is **DM-only** (no bots in shared channels), so authorization is strictly `owner_user_id == session.UserID` (with system admin override only for administrative diagnostics, never cross-user thread execution).
- Each agent conversation is an `AgentThread` anchored to a `RootPostId` in the employee's personal DM channel with a system-managed agent bot (`Bots.IsAgent = true`).
- Thread lifecycle features:
  - Auto-generated title (`title` + `title_source: fallback | auto | user`).
  - Archiving (`archived_at > 0` triggers `server.unload_thread` on the runner to release in-memory harness state).
  - Mid-thread harness/model switching & pod-restart recovery via **Context Handoff**: when `driver_kind` changes or a native session is lost, the Control Plane synthesizes a structured handoff summary/transcript from `agentruns` and `agentturnitems` in Postgres and passes it in `server.start_turn`.

---

## 2. PostgreSQL Data Schema (Migration `000246`)

Migration `000246_create_agent_harness_tables.{up,down}.sql` extends `bots` and creates six tables.

### 2.1 `bots` Extension

| Column | Type | Default / Constraint | Purpose |
| --- | --- | --- | --- |
| `isagent` | `BOOLEAN` | `NOT NULL DEFAULT FALSE` | Distinguishes native agent system bots from ordinary integration bots. |

### 2.2 `agentenvironments`

One active personal runner environment per employee (`UNIQUE (owneruserid) WHERE deleteat = 0`).

| Column | Type | Constraints / Default | Purpose |
| --- | --- | --- | --- |
| `id` | `VARCHAR(26)` | `PRIMARY KEY` | Mattermost 26-char ID |
| `owneruserid` | `VARCHAR(26)` | `NOT NULL` | Employee `Users.Id` |
| `name` | `VARCHAR(128)` | `NOT NULL DEFAULT ''` | Display label |
| `provisionerkind` | `VARCHAR(32)` | `NOT NULL` | `k8s` \| `external` |
| `status` | `VARCHAR(32)` | `NOT NULL` | `provisioning` \| `suspended` \| `waking` \| `ready` \| `degraded` \| `error` |
| `k8sstatefulsetname` | `VARCHAR(253)` | `NOT NULL DEFAULT ''` | K8s StatefulSet resource name |
| `k8ssecretname` | `VARCHAR(253)` | `NOT NULL DEFAULT ''` | K8s Secret for runner token + write-only user secrets |
| `k8spvcname` | `VARCHAR(253)` | `NOT NULL DEFAULT ''` | Persistent workspace PVC name |
| `authtokenhash` | `VARCHAR(128)` | `NOT NULL DEFAULT ''` | Hex-encoded SHA-256 hash of runner bearer token |
| `workspaceroot` | `VARCHAR(1024)` | `NOT NULL DEFAULT ''` | Default working directory inside the runner |
| `idlesuspendminutes` | `INTEGER` | `NOT NULL DEFAULT 30` | Idle timeout before scaling StatefulSet to `0` |
| `lastactivityat` | `BIGINT` | `NOT NULL DEFAULT 0` | Epoch ms of last user/run activity |
| `lastheartbeatat` | `BIGINT` | `NOT NULL DEFAULT 0` | Epoch ms of last runner heartbeat |
| `connectednodeid` | `VARCHAR(128)` | `NOT NULL DEFAULT ''` | Bettermost cluster node currently holding WSS |
| `metadata` | `JSONB` | `NOT NULL DEFAULT '{}'::jsonb` | Extensible provisioner/runtime metadata |
| `createat` | `BIGINT` | `NOT NULL` | Epoch ms |
| `updateat` | `BIGINT` | `NOT NULL` | Epoch ms |
| `deleteat` | `BIGINT` | `NOT NULL DEFAULT 0` | Soft-delete epoch ms (`0` = active) |

Indexes:
- `idx_agentenvironments_owner_active`: `UNIQUE (owneruserid) WHERE deleteat = 0`
- `idx_agentenvironments_authtokenhash`: `UNIQUE (authtokenhash) WHERE authtokenhash <> '' AND deleteat = 0`
- `idx_agentenvironments_status_activity`: `(status, lastactivityat) WHERE deleteat = 0`

### 2.3 `agentproviderinstances`

Probed harness instances available inside a given environment.

| Column | Type | Constraints / Default | Purpose |
| --- | --- | --- | --- |
| `id` | `VARCHAR(26)` | `PRIMARY KEY` | Stable ID preserved across re-probes |
| `environmentid` | `VARCHAR(26)` | `NOT NULL` | FK (logical) to `agentenvironments.id` |
| `driverkind` | `VARCHAR(32)` | `NOT NULL` | `codex` \| `claude` \| `opencode` \| `antigravity` |
| `instancekey` | `VARCHAR(128)` | `NOT NULL` | Unique key per driver inside env (e.g. `default`) |
| `displayname` | `VARCHAR(128)` | `NOT NULL DEFAULT ''` | Human-readable label |
| `enabled` | `BOOLEAN` | `NOT NULL DEFAULT TRUE` | Whether usable by user |
| `status` | `VARCHAR(32)` | `NOT NULL DEFAULT ''` | `ready` \| `installing` \| `unavailable` \| `error` |
| `version` | `VARCHAR(64)` | `NOT NULL DEFAULT ''` | Harness CLI/SDK version string |
| `authstatus` | `VARCHAR(32)` | `NOT NULL DEFAULT ''` | `unknown` \| `authenticated` \| `unauthenticated` \| `error` |
| `capabilities` | `JSONB` | `NOT NULL DEFAULT '{}'::jsonb` | Serialized `ProviderCapabilities` |
| `models` | `JSONB` | `NOT NULL DEFAULT '[]'::jsonb` | Array of `AgentProviderModel` |
| `updateat` | `BIGINT` | `NOT NULL` | Epoch ms of last probe |

Indexes:
- `idx_agentproviderinstances_env_key`: `UNIQUE (environmentid, driverkind, instancekey)`
- `idx_agentproviderinstances_env`: `(environmentid)`

### 2.4 `agentthreads`

| Column | Type | Constraints / Default | Purpose |
| --- | --- | --- | --- |
| `id` | `VARCHAR(26)` | `PRIMARY KEY` | Thread ID (also `conversation_id` in Agents 2.x layer) |
| `owneruserid` | `VARCHAR(26)` | `NOT NULL` | Owner `Users.Id` |
| `environmentid` | `VARCHAR(26)` | `NOT NULL` | Bound `AgentEnvironment.Id` |
| `channelid` | `VARCHAR(26)` | `NOT NULL` | Private DM `Channels.Id` |
| `rootpostid` | `VARCHAR(26)` | `NOT NULL` | Anchor `Posts.Id` in DM |
| `botuserid` | `VARCHAR(26)` | `NOT NULL` | System agent `Bots.UserId` |
| `title` | `VARCHAR(256)` | `NOT NULL DEFAULT ''` | Thread display title |
| `titlesource` | `VARCHAR(32)` | `NOT NULL DEFAULT 'fallback'` | `fallback` \| `auto` \| `user` |
| `driverkind` | `VARCHAR(32)` | `NOT NULL` | Active harness driver (`codex` \| `claude` \| `opencode` \| `antigravity`) |
| `providerinstanceid` | `VARCHAR(26)` | `NOT NULL DEFAULT ''` | Bound `AgentProviderInstance.Id` |
| `nativethreadid` | `VARCHAR(256)` | `NOT NULL DEFAULT ''` | Harness-native session/thread identifier |
| `model` | `VARCHAR(128)` | `NOT NULL DEFAULT ''` | Selected model ID |
| `runtimemode` | `VARCHAR(32)` | `NOT NULL DEFAULT ''` | `approval-required` \| `auto-accept-edits` \| `auto` \| `full-access` |
| `interactionmode` | `VARCHAR(32)` | `NOT NULL DEFAULT ''` | `default` \| `plan` |
| `cwd` | `VARCHAR(1024)` | `NOT NULL DEFAULT ''` | Working directory relative to or inside workspace |
| `tokenusage` | `JSONB` | `NOT NULL DEFAULT '{}'::jsonb` | Cumulative `AgentTokenUsage` |
| `archivedat` | `BIGINT` | `NOT NULL DEFAULT 0` | `0` = active; `> 0` = archived epoch ms |
| `createat` | `BIGINT` | `NOT NULL` | Epoch ms |
| `updateat` | `BIGINT` | `NOT NULL` | Epoch ms (bumped on turn/title/update for sidebar sorting) |
| `deleteat` | `BIGINT` | `NOT NULL DEFAULT 0` | Soft-delete epoch ms |

Indexes:
- `idx_agentthreads_rootpostid`: `UNIQUE (rootpostid) WHERE deleteat = 0`
- `idx_agentthreads_owner_archived_updateat`: `(owneruserid, archivedat, updateat DESC) WHERE deleteat = 0`
- `idx_agentthreads_environmentid`: `(environmentid) WHERE deleteat = 0`

### 2.5 `agentruns`

One row per agent turn execution inside an `AgentThread`.

| Column | Type | Constraints / Default | Purpose |
| --- | --- | --- | --- |
| `id` | `VARCHAR(26)` | `PRIMARY KEY` | Run ID |
| `agentthreadid` | `VARCHAR(26)` | `NOT NULL` | Parent `AgentThread.Id` |
| `triggerpostid` | `VARCHAR(26)` | `NOT NULL DEFAULT ''` | User prompt `Posts.Id` |
| `responsepostid` | `VARCHAR(26)` | `NOT NULL DEFAULT ''` | Assistant `custom_llmbot` `Posts.Id` |
| `nativeturnid` | `VARCHAR(256)` | `NOT NULL DEFAULT ''` | Harness-native turn ID |
| `driverkind` | `VARCHAR(32)` | `NOT NULL` | Driver used for this run |
| `model` | `VARCHAR(128)` | `NOT NULL DEFAULT ''` | Model used for this run |
| `status` | `VARCHAR(32)` | `NOT NULL` | `queued` \| `provisioning_environment` \| `running` \| `waiting_approval` \| `waiting_input` \| `completed` \| `interrupted` \| `failed` |
| `errorcode` | `VARCHAR(128)` | `NOT NULL DEFAULT ''` | Machine-readable error code |
| `errormessage` | `TEXT` | `NOT NULL DEFAULT ''` | Safe human-readable error message |
| `usage` | `JSONB` | `NOT NULL DEFAULT '{}'::jsonb` | Per-run `AgentTokenUsage` |
| `startedat` | `BIGINT` | `NOT NULL DEFAULT 0` | Epoch ms when execution began |
| `completedat` | `BIGINT` | `NOT NULL DEFAULT 0` | Epoch ms when terminal state reached |
| `createat` | `BIGINT` | `NOT NULL` | Epoch ms |

Indexes:
- `idx_agentruns_thread_createat`: `(agentthreadid, createat ASC)`
- `idx_agentruns_responsepostid`: `(responsepostid) WHERE responsepostid <> ''`
- `idx_agentruns_status`: `(status)`

### 2.6 `agentturnitems`

Structured timeline items emitted during an `AgentRun` (text, reasoning, tool calls, commands, file diffs, plans, annotations, errors).

| Column | Type | Constraints / Default | Purpose |
| --- | --- | --- | --- |
| `id` | `VARCHAR(26)` | `PRIMARY KEY` | Item ID |
| `runid` | `VARCHAR(26)` | `NOT NULL` | Parent `AgentRun.Id` |
| `ordinal` | `INTEGER` | `NOT NULL DEFAULT 0` | Ordering within run |
| `nativeitemid` | `VARCHAR(256)` | `NOT NULL DEFAULT ''` | Harness-native item/call ID for idempotent upserts |
| `kind` | `VARCHAR(32)` | `NOT NULL` | `text` \| `reasoning` \| `tool_call` \| `command` \| `file_change` \| `plan` \| `annotation` \| `error` |
| `status` | `VARCHAR(32)` | `NOT NULL DEFAULT ''` | `pending` \| `running` \| `completed` \| `failed` \| `rejected` |
| `title` | `VARCHAR(512)` | `NOT NULL DEFAULT ''` | Short display summary |
| `payload` | `JSONB` | `NOT NULL DEFAULT '{}'::jsonb` | Structured item body (arguments, diff, stdout, citations, etc.) |
| `createat` | `BIGINT` | `NOT NULL` | Epoch ms |
| `updateat` | `BIGINT` | `NOT NULL` | Epoch ms |

Indexes:
- `idx_agentturnitems_run_ordinal`: `(runid, ordinal ASC, createat ASC)`
- `idx_agentturnitems_run_nativeitemid`: `UNIQUE (runid, nativeitemid) WHERE nativeitemid <> ''`

### 2.7 `agentruntimerequests`

Interactive approval / user-input / plan-review requests paused inside an active run.

| Column | Type | Constraints / Default | Purpose |
| --- | --- | --- | --- |
| `id` | `VARCHAR(26)` | `PRIMARY KEY` | Request ID |
| `runid` | `VARCHAR(26)` | `NOT NULL` | Parent `AgentRun.Id` |
| `agentthreadid` | `VARCHAR(26)` | `NOT NULL` | Parent `AgentThread.Id` |
| `nativerequestid` | `VARCHAR(256)` | `NOT NULL DEFAULT ''` | Harness-native request/tool_use ID |
| `kind` | `VARCHAR(32)` | `NOT NULL` | `approval` \| `user_input` \| `plan_review` |
| `status` | `VARCHAR(32)` | `NOT NULL` | `pending` \| `approved` \| `rejected` \| `answered` \| `expired` \| `cancelled` |
| `payload` | `JSONB` | `NOT NULL DEFAULT '{}'::jsonb` | Prompt, tool name, arguments, options |
| `response` | `JSONB` | `NOT NULL DEFAULT '{}'::jsonb` | User's decision / answers |
| `createat` | `BIGINT` | `NOT NULL` | Epoch ms |
| `resolvedat` | `BIGINT` | `NOT NULL DEFAULT 0` | Epoch ms when resolved/expired |

Indexes:
- `idx_agentruntimerequests_thread_status`: `(agentthreadid, status, createat ASC)`
- `idx_agentruntimerequests_run_createat`: `(runid, createat ASC)`
- `idx_agentruntimerequests_run_nativereqid`: `UNIQUE (runid, nativerequestid) WHERE nativerequestid <> ''`

---

## 3. REST & WebSocket API Contracts

Bettermost exposes a **two-layer UI API**:

1. **Agents 2.x Compatibility Layer** — matches `bettermost/mobile/app/products/agents/` so existing mobile/desktop/web Agents 2.x screens work out of the box.
2. **Bettermost Harness Extension API** (`/api/v4/harness/...`) — exposes full harness capabilities (environments, write-only secrets, wake/suspend, provider capabilities, thread archiving/switching, steering, rich turn items, and structured runtime requests).

### 3.1 `custom_llmbot` Post Format

Assistant responses are persisted as standard Mattermost posts in the employee's DM thread:

```json
{
  "type": "custom_llmbot",
  "channel_id": "<dm_channel_id>",
  "root_id": "<thread_root_post_id>",
  "user_id": "<system_agent_bot_user_id>",
  "message": "Final accumulated markdown response",
  "props": {
    "llm_requester_user_id": "<owner_user_id>",
    "conversation_id": "<agent_thread_id>",
    "harness_thread_id": "<agent_thread_id>",
    "harness_run_id": "<agent_run_id>",
    "harness_driver": "codex",
    "harness_model": "gpt-5-codex",
    "harness_status": "completed",
    "reasoning_summary": "...",
    "tool_calls": "[{\"id\":\"...\",\"name\":\"...\",\"status\":4,...}]",
    "annotations": "[{\"type\":\"url_citation\",\"url\":\"...\",\"title\":\"...\",\"start_index\":0,\"end_index\":10,\"index\":1}]"
  }
}
```

### 3.2 Layer 1 — Agents 2.x Compatibility Endpoints

Mounted at `/plugins/mattermost-ai/...` (served natively by the server when the legacy `mattermost-ai` plugin is absent and `HarnessSettings.Enable` is true) plus `/api/v4/agents` and `/api/v4/agents/status`.

| Method & Path | Response / Request | Semantics |
| --- | --- | --- |
| `GET /plugins/mattermost-ai/ai_bots` | `{ "bots": [LLMBot], "searchEnabled": false, "allowUnsafeLinks": false }` | Returns the system agent bot (`Bots.IsAgent = true`) with user's `dmChannelID` and `is_default: true`. |
| `GET /api/v4/agents` | `BridgeAgentInfo[]` (bare JSON array) | Returns available native agent bot(s); bare array matches `webapp/platform/client/src/client4.ts` and `mobile/app/products/agents/client/rest.ts`. |
| `GET /api/v4/agents/status` | `{ "available": true, "reason": "" }` | Reports whether `HarnessSettings.Enable` is active. |
| `GET /plugins/mattermost-ai/ai_threads` | `RawAIThread[]` (`id`, `root_post_id`, `channel_id`, `bot_id`, `title`, `message`, `reply_count`, `update_at`) | Lists caller's non-archived `AgentThread` rows ordered by `updateat DESC`. |
| `GET /plugins/mattermost-ai/conversations/{id}` | `ConversationResponse` (`id`, `user_id`, `bot_id`, `channel_id`, `root_post_id`, `title`, `operation`, `turns: Turn[]`) | Projects `agentruns`, `agentturnitems`, and `agentruntimerequests` into Agents 2.x `Turn` / `ContentBlock` (`text`, `thinking`, `tool_use`, `tool_result`, `annotations`) with computed `approval_state` (`call` \| `result` \| `done`). |
| `POST /plugins/mattermost-ai/post/{id}/stop` | `204 No Content` | Looks up active `AgentRun` by `responsepostid = {id}` and sends `server.interrupt_turn`. |
| `POST /plugins/mattermost-ai/post/{id}/regenerate` | `200 OK` (`AgentRun`) | Interrupts if active and re-runs the turn for the run's `triggerpostid`. |
| `POST /plugins/mattermost-ai/post/{id}/tool_call` | Body: `{ "accepted_tool_ids": string[], "tool_answers"?: Record<string, { "selected": string[], "custom"?: string }> }` | Translates mobile/web tool approvals & `AskUserQuestion` answers into `ResolveRuntimeRequest` + `server.respond_request`. |

#### Agents 2.x Compatibility WebSocket Events (scoped to `owner_user_id`)

- `custom_mattermost-ai_postupdate`:
  ```json
  {
    "post_id": "<response_post_id>",
    "next": "<full_accumulated_text>",
    "control": "start | end | cancel | continue | reasoning_summary | reasoning_summary_done | tool_call | annotations",
    "reasoning": "<optional_reasoning_summary>",
    "tool_call": "<optional_json_encoded_ToolCall[]>",
    "annotations": "<optional_json_encoded_Annotation[]>"
  }
  ```
- `custom_mattermost-ai_tool_call_status_updated` (routed by mobile directly into `handleAgentPostUpdate` / `StreamingStore`, so it uses the `PostUpdateWebsocketMessage` wire shape):
  ```json
  {
    "post_id": "<response_post_id>",
    "control": "tool_call",
    "tool_call": "<json_encoded_ToolCall[]>"
  }
  ```
- `custom_mattermost-ai_conversation_updated`:
  ```json
  {
    "conversation_id": "<agent_thread_id>"
  }
  ```

### 3.3 Layer 2 — Bettermost Harness Extension API (`/api/v4/harness/...`)

All endpoints require an authenticated user session and enforce `owner_user_id == session.UserID`.

#### Environment & Providers

| Method & Path | Request / Response | Description |
| --- | --- | --- |
| `GET /api/v4/harness/environment` | `200 OK` -> `AgentEnvironment` (with redacted `authtokenhash`) | Fetch (or lazily provision) the caller's personal environment. |
| `PUT /api/v4/harness/environment` | `{ "name"?, "idle_suspend_minutes"?, "workspace_root"?, "metadata"? }` -> `AgentEnvironment` | Update personal environment preferences. |
| `DELETE /api/v4/harness/environment` | `204 No Content` | Tear down & soft-delete personal environment. |
| `PUT /api/v4/harness/environment/secrets` | `{ "set": Record<string, string>, "delete"?: string[] }` -> `{ "keys": string[] }` | **Write-only** secrets update (e.g. `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, git tokens) written to K8s Secret; secret values are never returned. |
| `GET /api/v4/harness/environment/secrets` | -> `{ "keys": string[], "templates": AgentSecretTemplate[], "shared_env_keys": string[] }` | Secret keys (never values) plus the admin-defined `HarnessSettings.SecretTemplates` and the keys of `HarnessSettings.SharedEnv`. Applies to managed Docker and Kubernetes runners only. Shared env keys are reserved: users cannot set them, and the admin value wins over a user secret stored before the key was reserved (K8s container `env` beats `envFrom`; Docker drops the shadowed user value when it recreates the container; Kubernetes keeps it in the Secret, listed in `keys` so the user can delete it). Changes reach a runner when it is rebuilt: on the next wake from suspend, or a hard recreate. Until then a running runner keeps its previous env, including a user value under a newly reserved key. Runners get `BETTERMOST_AGENT_ENV_KEYS` (shared and template keys) and pass those keys plus `BETTERMOST_SECRET_TEMPLATES` to agent processes; other workspace secrets still need a driver allowlist. |
| `POST /api/v4/harness/environment/wake` | `202 Accepted` -> `AgentEnvironment` | Scale StatefulSet `0 → 1` and wait/transition through `waking → ready`. |
| `POST /api/v4/harness/environment/suspend` | `200 OK` -> `AgentEnvironment` | Interrupt/drain or refuse if active runs unless `force=true`, scale StatefulSet `1 → 0`. |
| `GET /api/v4/harness/environment/providers` | `200 OK` -> `AgentProviderInstance[]` | List probed harnesses (`codex`, `claude`, `opencode`) with `capabilities` & `models`. |
| `POST /api/v4/harness/environment/providers/probe` | `202 Accepted` | Trigger `server.probe_providers` on the connected runner. |

#### Threads

| Method & Path | Request / Response | Description |
| --- | --- | --- |
| `GET /api/v4/harness/threads` | Query: `archived=true\|false`, `page`, `per_page` -> `AgentThread[]` | List caller's threads sorted by `update_at DESC`. |
| `POST /api/v4/harness/threads` | `{ "title"?, "driver_kind"?, "provider_instance_id"?, "model"?, "runtime_mode"?, "interaction_mode"?, "cwd"?, "initial_prompt"? }` -> `AgentThread` | Create a new agent thread (creates DM root post; optionally kicks off first turn). |
| `GET /api/v4/harness/threads/{id}` | `200 OK` -> `{ "thread": AgentThread, "runs": AgentRun[], "pending_requests": AgentRuntimeRequest[] }` | Get thread detail with runs and pending requests. |
| `PATCH /api/v4/harness/threads/{id}` | `{ "title"?, "driver_kind"?, "provider_instance_id"?, "model"?, "runtime_mode"?, "interaction_mode"?, "cwd"? }` -> `AgentThread` | Rename thread (`title_source = "user"`), switch harness/model/mode/cwd. Switching `driver_kind` clears `native_thread_id` so next turn runs Context Handoff. |
| `DELETE /api/v4/harness/threads/{id}` | `204 No Content` | Soft-delete thread and send `server.unload_thread`. |
| `POST /api/v4/harness/threads/{id}/archive` | `200 OK` -> `AgentThread` | Set `archived_at = now` and send `server.unload_thread` to runner. |
| `POST /api/v4/harness/threads/{id}/unarchive` | `200 OK` -> `AgentThread` | Set `archived_at = 0`. |

#### Turns, Runs & Runtime Requests

| Method & Path | Request / Response | Description |
| --- | --- | --- |
| `POST /api/v4/harness/threads/{id}/turns` | `{ "prompt": string, "file_ids"?: string[], "driver_kind"?, "model"?, "runtime_mode"?, "interaction_mode"?, "queue"?: boolean }` -> `AgentRun` | Start a new turn (also triggered automatically when replying in the DM thread). While a turn runs, a text-only prompt steers it if the provider supports steering; otherwise, or with `queue: true` or files, it becomes the next turn. |
| `POST /api/v4/harness/threads/{id}/interrupt` | `202 Accepted` | Interrupt the currently active run in thread `{id}`. |
| `POST /api/v4/harness/threads/{id}/steer` | `{ "message": string }` -> `202 Accepted` | Send mid-turn steering guidance (`server.steer_turn`) if provider supports `supports_steer`. The message is saved as a post in the thread. |
| `GET /api/v4/harness/runs/{id}` | `200 OK` -> `{ "run": AgentRun, "items": AgentTurnItem[], "requests": AgentRuntimeRequest[] }` | Fetch a single run with all ordered turn items and runtime requests. |
| `POST /api/v4/harness/requests/{id}/respond` | `{ "status": "approved" \| "rejected" \| "answered", "response"?: object }` -> `AgentRuntimeRequest` | Resolve a pending runtime request and forward `server.respond_request` to the runner. Answers to questions can carry files the owner uploaded to the thread's channel. All answers in one response share the attachment limit of a single post, because the files are saved as one owner's reply in the thread; the owner therefore needs permission to post files there. |

#### Harness Extension WebSocket Events (scoped to `owner_user_id`)

- `agent_thread_updated`: `{ "thread": AgentThread, "action": "created" | "updated" | "archived" | "unarchived" | "deleted" }`
- `agent_environment_status_updated`: `{ "environment_id": string, "status": AgentEnvironmentStatus, "last_heartbeat_at": number, "providers"?: AgentProviderInstance[] }`
- `agent_runtime_request_opened`: `{ "request": AgentRuntimeRequest }`
- `agent_runtime_request_resolved`: `{ "request": AgentRuntimeRequest }`

---

## 4. Internal WSS Protocol (`Bettermost ↔ bettermost-runner`)

Endpoint: `GET /api/v4/harness/runner/ws` (WebSocket upgrade over TLS).
Authentication: `Authorization: Bearer <runner_token>` + `X-Bettermost-Environment-Id: <env_id>`. The server hashes the bearer token with SHA-256 and validates against `agentenvironments.authtokenhash`.

### 4.1 Wire Envelope

All frames are UTF-8 JSON objects:

```json
{
  "id": "msg_01J...",
  "type": "runner.event",
  "ts": 1733270000000,
  "seq": 42,
  "payload": {}
}
```

- `seq` is a **monotonically increasing integer scoped per `run_id`** (starting at `1` for every new run and never resetting across WSS reconnects). Runless events (`runner.heartbeat`, `providers.probed`, `title.generated`) carry complete, idempotent snapshots rather than incremental deltas.
- The server tracks `last_acked_seq` per `run_id` for both **active runs** and **recently terminal runs** (`completed`, `interrupted`, `failed`) retained through the reconnect replay window (minimum 10 minutes in-memory LRU/TTL cache), and confirms durability with `server.ack { "run_id": "<run_id>", "ack_seq": 42 }`. Runners buffer unacknowledged `runner.event` frames in memory—including terminal frames whose ACK was lost—and report all runs with unacknowledged frames in `runner.hello.active_runs`. After reconnect, the runner replays anything with `seq > last_acked_seq`; if a duplicate frame arrives with `seq <= last_acked_seq`, or if a terminal frame arrives for a run that is already terminal in Postgres (even if evicted from the replay cache), the server treats it as a no-op and sends `server.ack` so the runner can flush its buffer cleanly.
- Persistence for structured entities is additionally idempotent: `UpsertTurnItem` deduplicates on `(run_id, native_item_id)` and `SaveRuntimeRequest` deduplicates on `(run_id, native_request_id)` returning the existing row without error.

### 4.2 Runner → Server Messages

| Type | Payload Summary | Semantics |
| --- | --- | --- |
| `runner.hello` | `{ "environment_id", "runner_version", "protocol_version": 1, "workspace_root", "pod_name", "providers": AgentProviderInstance[], "active_runs"?: [{ "run_id": string, "last_seq": number }] }` | Sent immediately on connect. `providers` ALWAYS contains the **complete** provider inventory for the environment. `active_runs` lists every run with buffered/unacknowledged frames (including recently terminal runs awaiting their final ACK). Server marks environment `ready`, stores `connected_node_id`, atomically replaces provider instances (`FOR UPDATE` on environment), replies with `server.ack` carrying `acked_runs: [{ "run_id", "last_acked_seq" }]` (resolved from the active + terminal replay-window tracker, or the runner's `last_seq` when the run is already terminal in Postgres) for replay alignment, and broadcasts `agent_environment_status_updated`. |
| `runner.heartbeat` | `{ "environment_id", "active_run_ids": string[], "loaded_thread_ids": string[], "uptime_seconds": number }` | Sent every 20–30s. Server updates `lastheartbeatat` and reconciles any orphaned runs. |
| `runner.event` | `{ "kind": string, "thread_id": string, "run_id"?: string, "native_thread_id"?: string, "native_turn_id"?: string, "data": object }` | Event stream (`seq` required and monotonic per `run_id` for run-scoped events). Event `kind` values: `run.started`, `text.delta`, `reasoning.delta`, `reasoning.done`, `item.upsert`, `request.opened`, `request.expired`, `run.completed`, `run.interrupted`, `run.failed`, `title.generated`, `providers.probed` (full environment provider inventory snapshot). |

### 4.3 Server → Runner Messages

| Type | Payload Summary | Semantics |
| --- | --- | --- |
| `server.ack` | `{ "run_id"?: string, "ack_seq"?: number, "acked_runs"?: [{ "run_id": string, "last_acked_seq": number }], "ref_id"?: string, "error"?: string }` | Confirms receipt/persistence of a run-scoped `runner.event` (or reports `acked_runs` in response to `runner.hello`, or reports a protocol error). |
| `server.start_turn` | `{ "run_id", "thread_id", "driver_kind", "provider_instance_id", "native_thread_id"?, "model", "runtime_mode", "interaction_mode", "cwd", "prompt", "attachments"?: [...], "handoff"?: { "reason": "driver_switch" \| "session_lost", "summary": string, "recent_turns": [...] } }` | Starts a turn on the selected harness. If `native_thread_id` is empty or unrecognized by the runner, the runner boots a new native session seeded with `handoff`. |
| `server.steer_turn` | `{ "run_id", "thread_id", "message" }` | Delivers mid-turn steering input to an active run. The runner returns a steer to the server to run as the next turn only when the agent certainly did not get it: after an uncertain delivery, a second run could repeat an action the agent already took. |
| `server.interrupt_turn` | `{ "run_id", "thread_id", "reason"? }` | Cancels an active run; runner responds with `runner.event (run.interrupted)`. |
| `server.respond_request` | `{ "request_id", "run_id", "thread_id", "native_request_id", "status": "approved" \| "rejected" \| "answered", "response": object }` | Unblocks a paused tool approval / user input / plan review inside the harness. Files in an answer reach the agent as local paths inside the answer text, the only form every harness accepts, so an answer that must parse as a number or boolean cannot carry files. |
| `server.unload_thread` | `{ "thread_id", "driver_kind", "native_thread_id"? }` | Releases in-memory harness session state (on archive or delete). |
| `server.generate_title` | `{ "thread_id", "driver_kind", "model"?, "prompt_excerpt", "response_excerpt" }` | Requests concise auto-title generation; runner emits `runner.event (title.generated)`. |
| `server.probe_providers` | `{ "drivers"?: string[] }` | Re-probes requested (or all) installed CLI/SDK binaries, versions, auth status, capabilities, and models; runner emits `runner.event (providers.probed)` containing the **complete** updated provider inventory snapshot for the environment. |

### 4.4 Disconnect & Recovery Semantics

- When a runner WSS disconnects unexpectedly, the server transitions the environment to `degraded` (or `suspended` if intentionally scaled down), gives a brief reconnect grace window, and on timeout calls `InterruptAllActiveRuns` + `ExpireAllPendingRequests` so UI clients never hang on dead runs.

---

## 5. Kubernetes Execution-Plane Resource Templates

All runner workloads live in a dedicated namespace (default `bettermost-runners`) managed by the Bettermost K8s provisioner.

### 5.1 Per-Employee `StatefulSet` (`0 ↔ 1`), `PVC`, and `Secret`

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: runner-secret-<env-id>
  namespace: bettermost-runners
  labels:
    app.kubernetes.io/part-of: bettermost-harness
    bettermost.io/environment-id: "<env-id>"
    bettermost.io/owner-user-id: "<owner-user-id>"
type: Opaque
stringData:
  BETTERMOST_RUNNER_TOKEN: "<raw-bearer-token>"
  # Plus user write-only secrets (e.g. OPENAI_API_KEY, ANTHROPIC_API_KEY)
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: runner-workspace-<env-id>
  namespace: bettermost-runners
  labels:
    app.kubernetes.io/part-of: bettermost-harness
    bettermost.io/environment-id: "<env-id>"
spec:
  accessModes: ["ReadWriteOnce"]
  # storageClassName: "<optional>"
  resources:
    requests:
      storage: 20Gi
---
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: runner-<env-id>
  namespace: bettermost-runners
  labels:
    app.kubernetes.io/name: bettermost-runner
    app.kubernetes.io/part-of: bettermost-harness
    bettermost.io/environment-id: "<env-id>"
    bettermost.io/owner-user-id: "<owner-user-id>"
spec:
  serviceName: runner-<env-id>
  replicas: 1 # Scaled 0 <-> 1 by Control Plane (idle-suspend / wake)
  selector:
    matchLabels:
      bettermost.io/environment-id: "<env-id>"
  template:
    metadata:
      labels:
        app.kubernetes.io/name: bettermost-runner
        app.kubernetes.io/part-of: bettermost-harness
        bettermost.io/environment-id: "<env-id>"
        bettermost.io/owner-user-id: "<owner-user-id>"
    spec:
      automountServiceAccountToken: false
      # runtimeClassName: kata-fc # optional: runc (default) | kata-fc | gvisor
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        runAsGroup: 1000
        fsGroup: 1000
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: runner
          image: ghcr.io/belov38/bettermost-runner:v0.3.2
          imagePullPolicy: IfNotPresent
          securityContext:
            allowPrivilegeEscalation: false
            capabilities:
              drop: ["ALL"]
          envFrom:
            - secretRef:
                name: runner-secret-<env-id>
          env:
            - name: BETTERMOST_WSS_URL
              value: "wss://chat.example.com/api/v4/harness/runner/ws"
            - name: BETTERMOST_ENVIRONMENT_ID
              value: "<env-id>"
            - name: WORKSPACE_ROOT
              value: "/workspace"
            - name: CLAUDE_CONFIG_DIR
              value: "/workspace/.bettermost/claude"
            - name: CODEX_HOME
              value: "/workspace/.bettermost/codex"
            - name: OPENCODE_HOME
              value: "/workspace/.bettermost/opencode"
            # Downward API
            - name: POD_NAME
              valueFrom:
                fieldRef:
                  fieldPath: metadata.name
            - name: POD_NAMESPACE
              valueFrom:
                fieldRef:
                  fieldPath: metadata.namespace
            - name: POD_UID
              valueFrom:
                fieldRef:
                  fieldPath: metadata.uid
            - name: NODE_NAME
              valueFrom:
                fieldRef:
                  fieldPath: spec.nodeName
          resources:
            requests:
              cpu: "500m"
              memory: "1Gi"
            limits:
              cpu: "2000m"
              memory: "4Gi"
          volumeMounts:
            - name: workspace
              mountPath: /workspace
      volumes:
        - name: workspace
          persistentVolumeClaim:
            claimName: runner-workspace-<env-id>
```

### 5.2 `NetworkPolicy` (Runner Namespace Isolation)

Denies all ingress to runner pods, blocks lateral pod-to-pod traffic and cloud metadata (`169.254.169.254/32`), and permits DNS + outbound HTTPS/WSS (Control Plane & LLM/git endpoints).

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: bettermost-runner-isolation
  namespace: bettermost-runners
spec:
  podSelector:
    matchLabels:
      app.kubernetes.io/name: bettermost-runner
  policyTypes:
    - Ingress
    - Egress
  ingress: []
  egress:
    - to:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: kube-system
      ports:
        - protocol: UDP
          port: 53
        - protocol: TCP
          port: 53
    - to:
        - ipBlock:
            cidr: 0.0.0.0/0
            except:
              - 10.0.0.0/8
              - 172.16.0.0/12
              - 192.168.0.0/16
              - 169.254.169.254/32
      ports:
        - protocol: TCP
          port: 443
    # Optional explicit rule allowing egress to the in-cluster Bettermost service
    - to:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: bettermost
          podSelector:
            matchLabels:
              app.kubernetes.io/name: bettermost-server
      ports:
        - protocol: TCP
          port: 8065
        - protocol: TCP
          port: 443
```

### 5.3 Control-Plane `Role` and `RoleBinding`

Least-privilege namespace-scoped RBAC granted only to the Bettermost server's ServiceAccount (never to runner pods).

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: bettermost-harness-provisioner
  namespace: bettermost-runners
rules:
  - apiGroups: ["apps"]
    resources: ["statefulsets", "statefulsets/scale"]
    verbs: ["get", "list", "watch", "create", "update", "patch", "delete"]
  - apiGroups: [""]
    resources: ["persistentvolumeclaims", "secrets"]
    verbs: ["get", "list", "create", "update", "patch", "delete"]
  - apiGroups: [""]
    resources: ["pods"]
    verbs: ["get", "list", "watch"]
  - apiGroups: ["networking.k8s.io"]
    resources: ["networkpolicies"]
    verbs: ["get", "create", "update", "patch"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: bettermost-harness-provisioner
  namespace: bettermost-runners
subjects:
  - kind: ServiceAccount
    name: bettermost-server
    namespace: bettermost
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: bettermost-harness-provisioner
```

---

## 6. Stage 4B Additions — Shared Channels, Docker Provisioner & Scheduled Runs

All Stage 4B capabilities stay disabled/no-op when `HarnessSettings.Enable` is `false` (default) and preserve strict per-user tenant isolation: every run executes exclusively inside the triggering or owning user's personal `AgentEnvironment`.

### 6.1 Shared Channel `@mention` Agent Triggers

- Gated behind explicit `HarnessSettings.EnableChannelMentions` (default `false`; requires `HarnessSettings.Enable = true`).
- When an active, non-bot user posts in a public channel, private channel, or GM mentioning `@<SystemBotUsername>` (outside inline/fenced code spans):
  - Control plane verifies explicit channel membership, read-content permission (including ABAC), and write permission (`PermissionCreatePost` + ABAC) for the sender.
  - The `@<bot_username>` token is stripped cleanly and an `AgentThread` is created/bound to `(owner_user_id = sender.Id, channel_id = post.ChannelId, root_post_id = rootOrPostId)`.
  - Execution is dispatched strictly into **the sender's own** personal `AgentEnvironment`.
- **Cross-user isolation & bot-loop protection (fail-closed)**:
  - Only the owning user (`thread.OwnerUserId == post.UserId`) may trigger follow-up turns in an existing channel `AgentThread`; replies by other users (even with `@mention`) never hijack another user's thread or environment.
  - Posts from any bot account (`sender.IsBot`), system/custom posts (`post.Type != ""`), deactivated users (`sender.DeleteAt != 0`), or failed user lookups are rejected fail-closed.

### 6.2 Docker Provisioner (`ProvisionerMode: "docker"`)

- Configured via `HarnessSettings.ProvisionerMode = "docker"` alongside `DockerSocketPath` (default `/var/run/docker.sock`), `DockerNetwork`, `RunnerImage`, `DockerCPULimit` (default `2000m`), and `DockerMemoryLimit` (default `4Gi`). An empty `RunnerImage` means the runner released with this server; the provisioner pulls a missing image before it replaces a runner, so a failed pull leaves the old container in place.
- Implemented in `server/channels/app/agents/provisioner_docker.go` using Go stdlib `net/http` over Unix domain socket (zero external dependencies).
- Resource naming & security hardening matching the K8s provisioner:
  - Deterministic per-user container & persistent workspace volume: `bettermost-agent-<userID>` mounted at `/workspace`.
  - Non-root user (`1000:1000`), `CapDrop: ["ALL"]`, `SecurityOpt: ["no-new-privileges:true"]`, `Memory`, `NanoCpus`, and `PidsLimit` (`512`).
  - `0 ↔ 1` stop/start lifecycle (`Suspend` / `Wake` / `EnsureRunning`) preserving persistent volume data, integrated with `IdleReaper`.
  - Write-only user secret sync (`SyncSecrets`) and `BETTERMOST_RUNNER_TOKEN` rotation recreate the container while preserving the volume and current running/suspended state.
  - `Destroy` removes both container and persistent volume.

### 6.3 Scheduled / Background Agent Runs (Migration `000247`)

Migration `000247_create_agent_schedules.{up,down}.sql` adds the `agentschedules` table:

| Column | Type | Constraints / Default | Purpose |
| --- | --- | --- | --- |
| `id` | `VARCHAR(26)` | `PRIMARY KEY` | Schedule ID |
| `userid` | `VARCHAR(26)` | `NOT NULL` | Owning `Users.Id` (strict tenant isolation) |
| `botuserid` | `VARCHAR(26)` | `NOT NULL` | System agent `Bots.UserId` |
| `channelid` | `VARCHAR(26)` | `NOT NULL DEFAULT ''` | Target channel ID (empty = personal DM with agent bot) |
| `title` | `VARCHAR(256)` | `NOT NULL DEFAULT ''` | Display label |
| `prompt` | `TEXT` | `NOT NULL` | Prompt executed on each firing |
| `cronexpr` | `VARCHAR(128)` | `NOT NULL DEFAULT ''` | 5-field UTC cron (`min hour dom month dow`) or `@hourly`/`@daily`/`@weekly`/`@monthly`/`@every <dur>` |
| `intervalseconds` | `INTEGER` | `NOT NULL DEFAULT 0` | Fixed interval in seconds (`>= 300`, mutually exclusive with `cronexpr`) |
| `nextrunat` | `BIGINT` | `NOT NULL DEFAULT 0` | Next scheduled fire epoch ms (`0` when disabled) |
| `lastrunat` | `BIGINT` | `NOT NULL DEFAULT 0` | Last fire epoch ms |
| `lastrunid` | `VARCHAR(26)` | `NOT NULL DEFAULT ''` | Most recent `AgentRun.Id` |
| `lasterror` | `TEXT` | `NOT NULL DEFAULT ''` | Sanitized error from most recent failure |
| `driver` | `VARCHAR(32)` | `NOT NULL DEFAULT ''` | Optional driver override (`codex` \| `claude` \| `opencode` \| `antigravity`) |
| `model` | `VARCHAR(128)` | `NOT NULL DEFAULT ''` | Optional model override |
| `cwd` | `VARCHAR(1024)` | `NOT NULL DEFAULT ''` | Optional working directory inside `/workspace` |
| `runtimemode` | `VARCHAR(32)` | `NOT NULL DEFAULT ''` | Optional approval runtime mode |
| `enabled` | `BOOLEAN` | `NOT NULL DEFAULT TRUE` | Pause/resume toggle |
| `createat` / `updateat` / `deleteat` | `BIGINT` | `NOT NULL` / `DEFAULT 0` | Timestamps & soft-delete |

#### Scheduler Loop & Guardrails

- Background loop (`server/channels/app/agents/scheduler.go`) starts only when `HarnessSettings.Enable` is `true`, reacts to runtime config toggles, and stops cleanly on server shutdown.
- **Cluster safety**: due rows are claimed atomically via compare-and-swap on `nextrunat` (`ClaimDueSchedule`) so multi-node deployments never double-fire.
- **Abuse guardrails**: minimum 5-minute interval (`300s`) enforced for both cron expressions and fixed intervals; per-user limit of `50` active schedules; channel permissions re-verified at fire time.

#### REST API Endpoints (`/api/v4/harness/schedules`)

All endpoints require an authenticated user session and enforce `schedule.UserId == session.UserId` (`403 Forbidden` on cross-user access, `404 Not Found` when missing or harness disabled):

| Method & Path | Description |
| --- | --- |
| `GET /api/v4/harness/schedules` | List caller's active schedules |
| `POST /api/v4/harness/schedules` | Create a schedule (validates bot, channel access, timing guardrail, per-user cap) |
| `PATCH /api/v4/harness/schedules/{id}` | Update caller's own schedule and recompute `next_run_at` |
| `DELETE /api/v4/harness/schedules/{id}` | Soft-delete caller's own schedule |
| `POST /api/v4/harness/schedules/{id}/run` | Trigger an immediate manual run inside caller's own personal environment |

---

## 7. Antigravity Driver (`antigravity`) & Managed CLI Provisioning

### 7.1 Bundled vs. Lazily Installed CLIs

- **Bundled in `bettermost-runner` image:** Codex (`@openai/codex`, Apache-2.0) and OpenCode (`opencode-ai`, MIT) are lockfile-pinned under `harness-runner/clis/`. Claude Code runs from the native binary bundled inside `@anthropic-ai/claude-agent-sdk` (no duplicate global `@anthropic-ai/claude-code` install). CLI self-updaters are disabled (`DISABLE_AUTOUPDATER=1`, `AGY_CLI_DISABLE_AUTO_UPDATE=true`).
- **Lazily installed into the workspace PVC (`antigravity`):** Because `agy` is proprietary with no embeddable SDK, it is never baked into the published runner image. On runner startup (unless `ANTIGRAVITY_BIN` is explicitly set), `ManagedCliInstaller` downloads the Linux archive for the container's architecture/libc (`linux_amd64` and `linux_arm64` glibc assets are pinned in `cli-versions.json` to match the official Debian runner image; musl Linux hosts should use `AntigravityCliChannel: "latest"` or set `ANTIGRAVITY_BIN`) from Google's allowlisted storage prefix (`https://storage.googleapis.com/antigravity-public/antigravity-cli/`), verifies its SHA-512 checksum and single-entry tarball structure, validates `agy --version` and `agy acp --help`, unpacks into `<stateDir>/clis/antigravity/<version>-<sha12>/`, and atomically flips the `<stateDir>/clis/antigravity/current` symlink.
- **Provider status during install:** While downloading or verifying, `antigravity` reports `status: "installing"` (non-error) while Codex, Claude, and OpenCode remain immediately available. If egress is blocked or the download fails, `antigravity` transitions to `status: "error"` and retries on the next runner start; incomplete `*.partial` directories are cleaned up automatically and `current` never points to an unverified binary.

### 7.2 Update Channels & Rollout

- **Channel setting (`HarnessSettings.AntigravityCliChannel` → `BM_ANTIGRAVITY_CLI_CHANNEL`):**
  - `pinned` (default): installs the exact version and SHA-512 recorded in the runner image's `harness-runner/cli-versions.json` (minimum supported `agy` version: `1.5.1`). Upgrading `RunnerImage` updates the pinned manifest; stopped/suspended workspaces pick up the new image on their next wake without disrupting running workspaces.
  - `latest`: fetches Google's release manifest from `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/<target>.json`, validates the artifact host/path allowlist and SHA-512, and installs newer releases on runner start.
- **Safe upgrades & opt-in auto-updates (`HarnessSettings.AutoUpdateProviders` → `BM_AUTO_UPDATE_PROVIDERS`):** Provider CLI updates are coordinated through `ProviderInstallationGate` (fair turnstile + shared room-permit drain + cross-process filesystem installing marker) so turns wait while a CLI is replaced and updates never interrupt active turns. Long-lived harness servers (`codex app-server`, runner-owned `opencode serve`) are stopped cleanly once idle before swapping binaries and re-probed afterward. When `AutoUpdateProviders` is enabled (default `false`), runners check periodically for newer releases on writable CLI installations (including Antigravity on the `latest` channel) and enforce a 24-hour soak period (resetting if latest changes or is incompatible, with retries capped) before installing while idle. Credentials live separately in `GEMINI_HOME` (`<stateDir>/antigravity/gemini`), so version swaps never disturb sign-in state. The Antigravity installer retains the current and previous versions for rollback and prunes older directories.

### 7.3 Protocol & Capabilities

- `AntigravityDriver` communicates with `agy acp --gemini-dir <GEMINI_HOME> --app-data-dir antigravity-acp` over stdio JSON-RPC using `@agentclientprotocol/sdk` (ACP v1), with non-JSON stdout prelude filtering and `AGY_ACP_FORCE_FILE_STORAGE=1` + `SSH_CONNECTION` so credentials stay isolated inside the workspace rather than falling back to an OS keychain.
- Supported capabilities: streaming text (`agent_message_chunk`), reasoning summaries (`agent_thought_chunk` + `reasoning.done`), tool/command/file-diff items (`tool_call` / `tool_call_update`), plans (`plan`), interactive approvals (`session/request_permission` matched by option `kind`, auto-approved in `full-access`), mid-turn steering (`session/prompt`), interruption (`session/cancel`), thread resume (`session/load`), and multimodal/document attachments (native ACP image/audio/resource blocks when advertised by `promptCapabilities`, with workspace path and extracted-text sidecar fallback). Plan mode, Gemini Enterprise, and Vertex ADC remain out of scope for v1.

### 7.4 Authentication Methods & Terms-of-Service Boundary

- **Google account (`browser_callback` / `oauth-personal`):** Spawns the official `agy acp --login` binary with `SSH_CONNECTION` set so `agy` generates its own Google OAuth URL (`https://accounts.google.com/o/oauth2/auth`, `redirect_uri=https://antigravity.google/oauth-callback`). Both the server (`validateServerChallengePayload`) and runner validate the authorize URL strictly before exposing it in the UI. The user signs in with their **personal Google account** in their browser and pastes either the authorization code or full `https://antigravity.google/oauth-callback?...` URL back into Agent Settings; invalid inputs are rejected before touching `agy`'s stdin while keeping the attempt retryable.
- **Gemini API key (`upstream_api_key`, `upstream_id: "gemini"`):** Stored write-only (`0600`) in `<GEMINI_HOME>/.bettermost-auth.json` as `gemini-api-key` (`GEMINI_API_KEY`) and verified via ACP `initialize` + `session/new`.
- **Vertex AI API key (`upstream_api_key`, `upstream_id: "vertex"`):** Stored write-only (`0600`) as `agent-platform` (`GOOGLE_API_KEY`) and verified via ACP `initialize` + `session/new`.
- **Sign out (`sign_out`):** Invokes ACP `logout` (when advertised by `agentCapabilities.auth.logout`), removes `.bettermost-auth.json`, and re-probes to confirm the workspace is no longer authenticated.
- **Isolation & ToS note:** Bettermost workspaces are strictly single-owner (`AgentEnvironment.OwnerUserId`); credentials are never shared across users. Google sign-in uses the official `agy` CLI with the user's personal Google account inside their own isolated workspace. Note that on self-hosted or employer-operated infrastructure, workspace credentials reside on the operator's persistent volume (PVC/Docker volume); organizations requiring commercial API billing or avoiding personal account credentials on shared infrastructure should use Gemini or Vertex AI API keys instead.

