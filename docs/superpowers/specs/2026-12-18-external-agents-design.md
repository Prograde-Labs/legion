# External Agents — Design

**Date:** 2026-12-18
**Status:** Draft for review
**Thread:** `threads/2026-12-18-external-agents/legion` (`feat/external-agents`)

---

## 1. Problem

Legion hosts agents that run through its own model loop. External coding harnesses —
OpenCode, Claude Code, Codex, Copilot CLI, Pi, and similar tools — already provide
their own model loop, tools, permissions, and session persistence. They cannot currently
participate in a Legion collective.

The desired shape is:

- an external participant with a stable identity in the collective;
- an MCP endpoint where that participant authenticates and receives the same Legion
  tool surface its tool policies allow;
- an inbound path where Legion invokes the participant's harness with the incoming
  message, and returns the harness's final response to the collective.

An earlier sketch proposed an MCP inbox/claim protocol as a fallback for harnesses that
connect on their own. That adds a queue and claim layer outside Legion's normal
message-routing model. This design does not have an inbox, a durable delivery queue, an
MCP polling tool, or an attached-harness mode. A message to an external participant is
either delivered by launching a harness turn, or the call fails.

## 2. Goals

- Add an `external` participant type with the same identity, tool policies, approval
  authority, contacts, groups, status, and workspace settings as other participants.
- Expose a Legion-hosted Streamable HTTP MCP endpoint that authenticates external
  participants and bridges every tool visible in their `tools` map through the shared
  tool authorization and execution path.
- Deliver a message to an external participant by running a harness turn. If the turn
  cannot be launched or fails, surface an error; do not queue or retry it.
- Keep one harness session per external participant per conversation, resuming it across
  turns and resetting when the Legion branch diverges.
- Run harnesses on the Legion host first, behind an execution backend contract that can
  later support workspace containers or remote runners.
- Ship built-in adapters for OpenCode and Claude Code first; add Codex, Copilot CLI, and
  Pi later as presets against the same adapter contract.
- Preserve Legion's existing message, conversation, tool, and approval semantics for
  external participants: no external-only tool implementation and no external-only
  approval authority.

## 3. Non-goals

- A durable inbox, offline queue, claim/ack protocol, MCP polling tool, or attached
  harness mode.
- MCP server-initiated turns or wait tools; MCP remains client-initiated.
- OAuth 2.1 authorization server behavior, token expiry, or per-user browser consent in
  v1. Per-agent bearer tokens are used.
- Workspace-container or remote runner backends in v1.
- Built-in Codex, Copilot CLI, or Pi adapters in v1. Their adapters are follow-up work.
- Per-tool MCP implementations or tool-name filtering beyond the participant's existing
  `tools` policy map.
- Retrying a failed delivery automatically, resuming an interrupted turn after a Legion
  restart, or preserving an in-flight harness process across restart.
- OS-level isolation of host-run harness processes.

## 4. Decisions

| Decision           | Choice                                                                        |
| ------------------ | ----------------------------------------------------------------------------- |
| Participant type   | New `external` type with no Legion model loop                                 |
| Tool surface       | Full bridge: every tool present in the participant's `tools` map              |
| Tool authorization | Shared AuthEngine/tool gateway; no MCP-specific authorization path            |
| Authentication     | Per-participant revocable bearer token                                        |
| Inbound delivery   | Launch a harness turn from `ExternalAgentRuntime`; no inbox or fallback       |
| Delivery failure   | Return an error; no queue, retry, or offline delivery                         |
| Runner location    | Legion host in v1, behind a runner backend interface                          |
| Session scope      | One harness session per participant per conversation                          |
| Branch changes     | Discard stale session and start fresh from the active branch                  |
| First adapters     | OpenCode and Claude Code                                                      |
| MCP endpoint       | `/mcp` on Legion's existing HTTP listener, Streamable HTTP only               |
| Approvals          | Existing pending-approval path; resolved approval resumes in a new turn       |
| Token storage      | Hash for verification plus encrypted copy in SecretStore for runner injection |

## 5. Architecture

```
communicate / router
  └─ MessageRouter builds ExternalAgentRuntime for type: external
       ├─ ExternalSessionStore: (participant, conversation) -> harness session
       ├─ HarnessRegistry: adapter lookup + validation
       ├─ prompt/context builder: rendered Legion branch slice
       ├─ HostRunnerBackend: spawn harness CLI for this turn
       └─ adapter: config injection, output parsing, session id, usage
            │
            └─ harness process ── MCP (Streamable HTTP, bearer token)
                                      │
                                      ▼
                                  /mcp
                                    ├─ ExternalTokenStore: authenticate participant
                                    ├─ turn context headers: conversation + turn
                                    ├─ tools/list: participant.tools ∩ registry
                                    └─ tools/call: shared tool gateway
                                                      └─ same AuthEngine, approvals,
                                                         router, workspaces as agents
```

Components:

- **External participant model** — types and validation in `@legion-collective/types`
  and core participant validation.
- **`ExternalAgentRuntime`** — a core `Runtime` registered for `type: 'external'`. It
  owns turn execution, session selection, and error results. It does not call a
  connector's `deliver()`.
- **Harness adapters and host runner** — runtime-side driver boundary. They know CLI
  flags, config injection, JSON output, and process lifecycle. Core does not import
  harness-specific code.
- **MCP endpoint** — runtime-side HTTP boundary for authentication and tool bridging.
  It is an auth/tool boundary, not a message-delivery channel. It never starts a harness
  turn and never pushes messages to an agent.
- **Token and session stores** — runtime/core storage scoped to external agents.
- **Management tools** — ordinary operator-authorized tools for creating external
  participants and issuing/revoking tokens.

The external participant's identity is its participant ID. A bearer token is bound to
that participant ID in `ExternalTokenStore`; connector identity providers are not
involved in MCP authentication.

## 6. Participant model

Add `'external'` to `ParticipantType` and define:

```ts
export type ExternalSystemPromptMode = 'append' | 'replace';

export interface ExternalMcpConfig {
  /** MCP server name exposed to the harness. Defaults to 'legion'. */
  serverName?: string;
  /** Optional MCP server instructions. Omitted/empty means no instructions. */
  instructions?: string;
}

export interface ExternalHarnessConfig {
  /** Adapter id, e.g. 'opencode' or 'claude-code'. */
  adapter: string;
  /** Executable override; defaults to the adapter's command. */
  command?: string;
  /** Optional harness model id/name passed by the adapter. */
  model?: string;
  /** Turn deadline in milliseconds. */
  timeoutMs?: number;
  /** Prompt template; defaults to '{{message}}' (incoming content verbatim). */
  promptTemplate?: string;
  /** Approval continuation template; defaults to '{{approvalDecisions}}'. */
  approvalPromptTemplate?: string;
  /** Optional base system prompt for adapters that support injection. */
  systemPrompt?: string;
  /** Append to or replace the harness default system prompt. */
  systemPromptMode?: ExternalSystemPromptMode;
  /** MCP server name and optional MCP server instructions. */
  mcp?: ExternalMcpConfig;
  /** Adapter-specific, non-secret options. */
  options?: Record<string, unknown>;
}

export interface ExternalConfig extends BaseParticipant {
  type: 'external';
  harness: ExternalHarnessConfig;
}
```

Validation requires a non-empty `harness.adapter`, a positive integer `timeoutMs` when
present, valid prompt templates (the prompt template must contain `{{message}}`; the
approval template must contain `{{approvalDecisions}}`; unknown variables are rejected),
a valid `systemPromptMode`, and a safe non-empty MCP server name when present. Agent-only
fields (`model`, `systemPrompt`, `maxIterations`) are not required and are not used by the
Legion model loop. External prompt templates and optional harness system-prompt injection
give the consumer full control over what is sent to the harness. `ParticipantConfig`
gains `ExternalConfig`.

External participants participate in the same visible-ID, contacts, groups, tool policy,
approval-authority, workspace, and retirement rules as every other participant. The
participant's `tools` map is the only tool visibility gate.

Example participant configuration:

```json
{
  "id": "claude-reviewer",
  "name": "Claude Reviewer",
  "type": "external",
  "tools": {
    "communicate": "auto",
    "file_read": "auto",
    "file_list": "requires_approval"
  },
  "harness": {
    "adapter": "claude-code",
    "model": "sonnet",
    "timeoutMs": 1800000,
    "promptTemplate": "{{message}}",
    "approvalPromptTemplate": "{{approvalDecisions}}",
    "mcp": { "serverName": "legion" },
    "options": {}
  }
}
```

By default the harness receives only the incoming message content after middleware, with
no Legion identity framing, conversation IDs, history, or MCP instructions. History and
other metadata are opt-in through the prompt template.

`ExternalAgentRuntime` uses the incoming message, conversation context, and the
participant's resolved workspace root. It returns a normal `response` result on success;
the router persists that response as an assistant message from the external participant,
addresses it to the sender or `replyTo` target, and routes it normally. There is no
connector `deliver()` step for external participants.

## 7. Harness runner

### 7.1 Adapter contract

Harness adapters are keyed by `harness.adapter`. An unknown adapter, invalid adapter
config, or missing executable is a delivery error.

```ts
export interface HarnessTurnRequest {
  participant: ExternalConfig;
  conversationId: string;
  /** Existing harness session id to resume, if any. */
  sessionId?: string;
  /** Rendered prompt (default: incoming content verbatim). */
  prompt: string;
  /** Optional system prompt for adapters that support injection. */
  systemPrompt?: string;
  /** Resolved participant workspace directory. */
  cwd: string;
  /** Per-turn MCP connection details injected into the harness config. */
  mcp: {
    url: string;
    token: string;
    conversationId: string;
    turnId: string;
  };
  signal: AbortSignal;
}

export interface HarnessTurnResult {
  /** Final assistant text that becomes the participant's reply. */
  text: string;
  /** Harness session id used for resume on the next turn. */
  sessionId: string;
  usage?: MessageUsage;
}

export interface HarnessAdapter {
  readonly id: string;
  /** Whether this adapter can inject a system prompt into a harness invocation. */
  readonly supportsSystemPrompt?: boolean;
  validateConfig(config: ExternalHarnessConfig): void;
  run(request: HarnessTurnRequest): Promise<HarnessTurnResult>;
}
```

The adapter owns CLI flags, temporary config-file syntax, output parsing, session ID
capture, and harness-specific error detection. It must not log or place the bearer token
in process arguments. It receives `signal` and terminates the harness process tree when
aborted or timed out.

The host runner backend spawns one harness process per turn, inherits host environment
and harness login state, uses the participant's resolved workspace as `cwd`, captures
bounded stdout/stderr, and returns a typed error on spawn failure, non-zero exit, missing
final text, timeout, or cancellation. It has no interactive TTY.

### 7.2 Turn context and prompt

External prompts are consumer-owned. By default the runtime passes
`incoming.content` verbatim after middleware input hooks, with no added Legion identity
text, conversation or participant IDs, history block, polling instructions, or reply
framing. This mirrors the Teams connector’s configurable-template approach.

- `harness.promptTemplate` defaults to `{{message}}`. Templates may use `{{message}}`,
  `{{history}}`, `{{senderId}}`, `{{recipientId}}`, `{{participantId}}`,
  `{{conversationId}}`, and `{{replyTo}}`. `{{message}}` is required; unknown variables
  and empty templates are rejected.
- `{{history}}` is opt-in. It renders prior active-branch messages in a neutral
  transcript, clearly marking summary nodes and including tool calls/results. For a new,
  reset, or recovered session, it contains the active branch before the current inbound
  message. For a resumed session, it contains active-branch messages added after the
  session’s last handled inbound message, excluding the current inbound message so
  `{{message}}` is never duplicated. This covers replyTo/other-participant traffic
  without resending the harness’s existing transcript.
- `harness.approvalPromptTemplate` defaults to `{{approvalDecisions}}`, a minimal
  neutral decisions block containing each tool, arguments, approval ID, decision and
  approver, and result. Templates may also use `{{history}}`, `{{participantId}}`, and
  `{{conversationId}}`; `{{approvalDecisions}}` is required.
- MCP `instructions` are optional via `harness.mcp.instructions`; when omitted or blank
  the MCP server sends no instructions. The server name comes from
  `harness.mcp.serverName` (default `legion`) and is used consistently by adapters.
- Input and output context manipulation uses the normal middleware lifecycle:
  `beforeSend`/`beforeReceive` transform the persisted incoming message and the external
  participant’s response. `buildSystemPrompt` runs only for adapters that declare
  `supportsSystemPrompt`; OpenCode currently skips it, while Claude Code maps it to
  `--append-system-prompt` or `--system-prompt` according to `systemPromptMode`.
- On success the adapter’s `text` is returned as the runtime response; an empty final
  response is a turn error.

The harness transcript is driver-local working memory. Legion conversations remain the
source of truth for shared history and branching.

### 7.2.1 Compaction

- Automatic compaction stays agent-only when an external participant uses the default
  verbatim prompt, because the harness owns its own context window.
- When an external participant opts into `{{history}}`, `builtin:auto-compaction` may
  run for it using `harness.model` metadata when available or the configured fallback
  token threshold.
- `compact_conversation` remains an ordinary authorized tool. Compaction of an older
  prefix preserves an external session when `lastInboundMessageId` remains an ancestor;
  compaction that removes/rewrites the last handled message resets the session, and a
  fresh `{{history}}` includes summary nodes.

### 7.3 Sessions and branches

Persist:

```
(participantId, conversationId) -> {
  adapter: string,
  sessionId: string,
  lastInboundMessageId: string,
  updatedAt: string
}
```

- Only one harness turn for a given `(participantId, conversationId)` runs at a time;
  the runner holds a lock for that key across the turn.
- Different conversations may run concurrently with separate harness sessions.
- Before resuming, verify that `lastInboundMessageId` is an ancestor of the new inbound
  message in the current conversation tree. If it is not (edit, prune, new branch, or
  removed path), discard the session mapping and start a fresh harness session with the
  full active-branch context.
- If the adapter reports that the stored harness session no longer exists, make one
  fresh-session attempt for the same turn seeded from the active branch. That is a
  session recovery, not a message retry.
- On success, store the returned `sessionId` and the current inbound message ID. A
  failed turn never changes which message is considered delivered to the session except
  when the adapter returned a usable new session ID.

Sessions survive Legion restart because the mapping is persisted and the harness owns
its transcript. An in-flight turn does not survive restart and is not resumed
automatically.

### 7.4 First adapters

**OpenCode**

- Default command: `opencode`.
- Headless JSON run with session continuation; pass `--model` when configured.
- Inject a per-run config containing a remote MCP server named
  `harness.mcp.serverName` (default `legion`) with `oauth: false` and explicit headers
  (bearer token plus turn context headers), using a private temporary config file
  referenced by `OPENCODE_CONFIG`.
- Parse JSON output for the final assistant text, session ID, and usage when present.
- OpenCode does not currently support per-invocation system-prompt injection, so
  `harness.systemPrompt`/`systemPromptMode` are rejected and `buildSystemPrompt`
  middleware is skipped for this adapter.
- Adapter options may supply extra non-secret CLI args.

**Claude Code**

- Default command: `claude`.
- Run `-p` with stream-JSON output and a per-run `--mcp-config` temp file;
  `--resume <sessionId>` for resumed turns; `--model` when configured.
- Temp MCP config defines an HTTP server named `harness.mcp.serverName` with the turn
  headers. `--allowedTools` defaults to `mcp__<serverName>__*`, `--strict-mcp-config` and
  `--permission-mode dontAsk` default on but are configurable via adapter options
  (`strictMcpConfig`, `allowedTools`, `permissionMode`).
- Supports system-prompt injection via `--append-system-prompt` (default) or
  `--system-prompt` when `systemPromptMode` is `replace`.
- Parse the stream for `session_id`, final result text, and usage.
- Adapter options may supply extra non-secret CLI flags.

Exact flag names are part of the adapter implementation and are verified against the
installed harness versions in adapter contract tests. Unsupported harness output or a
missing session ID is a typed adapter error.

### 7.5 Errors, cancellation, and shutdown

- Spawn failure, invalid config, unknown adapter, non-zero exit, parse failure, timeout,
  empty output, and cancellation all throw a typed error from `ExternalAgentRuntime`.
- The router converts the throw to an error result; `communicate` returns that error.
- No automatic retry, fallback adapter, or queue is attempted.
- A caller timeout or cancellation aborts the run signal and kills the harness process
  tree.
- `LegionProcess.stop()` aborts active harness runs and waits for their processes to
  terminate. No harness process should outlive the Legion process.

## 8. MCP endpoint and tool bridge

### 8.1 Transport and lifecycle

- Mount a Streamable HTTP MCP endpoint at `/mcp` on Legion's existing HTTP listener,
  alongside `/api` and `/ws`. Do not start a second listener for v1.
- Serve MCP tools only in v1: `tools/list` and `tools/call` plus required initialization
  and server instructions. Resources, prompts, sampling, elicitation, and server-initiated
  requests are not added.
- The endpoint is served by an MCP connector/component that uses the shared
  `ConnectorContext` and tool execution services. It is optional for participants to use;
  external participants are created with harness config and do not require a delivery
  connector binding.
- The MCP connector is not a message delivery channel. It has no inbox, no polling tool,
  no `canDeliver` delivery path, and no way to push a message into a harness.

### 8.2 Authentication

- A request must carry `Authorization: Bearer <token>`.
- Tokens are opaque, random, per-participant values. A token record stores a token id,
  participant id, creation time, an argon2id hash for verification, and a reference to
  the encrypted token value in `SecretStore`. Look up by token id, verify the hash in
  constant time, resolve the participant, and require `status: active`.
- Missing, malformed, unknown, revoked, or retired-participant tokens return
  `401 Unauthorized` with a `WWW-Authenticate: Bearer` challenge.
- Tokens are long-lived until rotated or revoked. Issuance requires
  `LEGION_SECRETS_KEY`; the encrypted copy in `SecretStore` exists so the managed host
  runner can inject the same credential into a harness. If the secret store is not
  configured, token issuance fails with an explicit configuration error.
- The plaintext token is shown once at issuance and is never written to participant JSON,
  conversations, logs, or process arguments.

### 8.3 Turn context headers

The runner injects these headers into the harness's per-run MCP config:

- `X-Legion-Conversation-Id`: the conversation being handled.
- `X-Legion-Turn-Id`: the runtime's in-memory turn identifier for this harness run.

The endpoint looks up the authenticated participant and, when headers are present,
validates that the turn belongs to that participant and conversation. A valid turn
context makes every tool call execute in that conversation, with the same conversation
workspace overrides and parent context as an internal agent tool call.

If headers are absent, the call is a one-off tool call using an ephemeral conversation
context, matching the existing management execute path. Missing conversation context does
not create a harness turn or deliver a reply. A header naming a conversation or turn the
authenticated participant does not own is rejected; it is not trusted as authentication.

### 8.4 Tool listing

`tools/list` returns every registered tool for which
`participant.tools[tool.name]` exists, including builtins, skills, workspace/process
tools, connector tools, and `mcp__*` tools. Hidden tools are absent. There is no MCP-only
allowlist, deny list, or tool renaming layer.

Each MCP tool descriptor uses the tool's existing description and JSON Schema. Harness
clients naturally namespace or prefix MCP tools; Legion does not rewrite tool names.

### 8.5 Tool invocation

`tools/call` delegates to the same tool-call pipeline used by internal agent turns:
authorize against `participant.tools` and argument/workspace scopes, create or resolve
approvals, execute the registered tool with a `ToolContext`, and return the existing
`ToolResult`. The bridge must not call `ToolRegistry.execute` directly and must not use
the connector convenience path that rejects `requires_approval` calls; the shared
approval-aware tool-call seam is used by both `AgentRuntime` and this bridge.

Result mapping:

- `success`: MCP result with text content from the tool's model-facing rendering
  (`result.content` when present, otherwise JSON of `result.data`), with structured data
  preserved when JSON-compatible.
- `error`: MCP tool error (`isError: true`) with the tool's error text.
- `rejected`: MCP tool error with the approver's message.
- `pending_approval`: MCP result carrying status `pending_approval` and the approval
  request/ID data; it is not reported as a successful execution.
- Streaming tools are drained to their final `ToolResult`. Progress notifications are
  emitted when the client supplies a progress token. Cancellation aborts the tool's
  `AbortSignal` and closes the stream.
- Authorization failures and hidden tools are tool-level errors, not HTTP auth failures.
  Missing/invalid bearer authentication is the only HTTP 401 path.

### 8.6 Approvals and continuation

Approvals follow the same pending-approval and bubbling rules as any internal agent:

- When a tool policy requires approval, the bridge records the pending approval through
  the shared approval registry and returns `pending_approval` to the harness. The
  request bubbles to the authorized approver(s) through the existing flow; the external
  participant does not gain special authority.
- Once a turn has a pending approval, any further tool call from that turn is rejected
  as "turn paused pending approval" and its final text is not persisted as a response.
  The runtime returns `pending_approval` to the router, which performs the normal
  approval dispatch/persistence.
- On approval resolution, the existing resume path invokes the external participant's
  runtime again. A newly launched harness turn resumes the conversation's session with a
  continuation prompt containing the decision; it reuses the paused turn's session
  mapping and does not require a new inbound message. Approved tool calls are
  re-authorized and executed through the shared tool gateway; their results are included
  in the continuation. Rejected calls include the approver's message. Re-authorization is
  mandatory because policies or scopes may have changed while pending.
- A pending approval does not hold an HTTP MCP request open. The harness turn ends at
  the pending result; the continuation is a new harness turn.
- Superseded edits/prunes/branch changes follow the existing approval branch rules.

## 9. Message and delivery semantics

- `ExternalAgentRuntime.handle()` is the delivery point. It launches the harness process
  for the turn. If the process cannot be launched, the runtime throws and `communicate`
  returns an error. No message is queued for later delivery.
- A successful synchronous `communicate` waits for the harness turn to finish and returns
  the harness's final text as `response`. It is bounded by the existing `timeoutMs` /
  participant `replyTimeoutMs` / collective communication deadline and by the adapter's
  `timeoutMs`; whichever limit fires first aborts the harness process tree.
- There is no waiter registry change for external participants: they are normal response
  producers, not connector-delivered participants.
- Fire-and-forget `replyTo` keeps the existing `dispatched` contract. If the background
  harness turn later fails, the existing background error path records/surfaces the
  runtime error; there is no automatic retry. A synchronous send to an unreachable
  external participant returns the error immediately.
- One inbound message is one harness turn. A turn never consumes more than one queued
  message because there is no queue.
- Concurrent messages in the same conversation are serialized by the conversation router
  and the per-`(participant, conversation)` runner lock. Different conversations can run
  separate harness sessions concurrently.
- There is no MCP inbound path: a connected harness cannot ask Legion for the next
  message, and Legion cannot wake an idle harness except by launching a new turn.

## 10. Management and token lifecycle

Add operator-authorized management tools (and grant them to the default bootstrap
operator's management set, with the same policy mechanics as existing management tools):

- `create_external_agent`: create an external participant with id, name, tools, optional
  approval authority/contacts/groups/workspace settings, and harness config.
- `modify_external_agent`: update an external participant's harness config and common
  participant fields using the normal participant merge rules.
- `issue_external_agent_token`: issue or rotate the participant's bearer token, revoke
  the old active token, and return the new plaintext token exactly once.
- `revoke_external_agent_token`: remove the active token and encrypted copy.

Retirement uses the existing participant retirement path. A retired participant cannot
issue or use tokens; revoking a token also rejects subsequent MCP requests. Retiring or
revoking aborts active harness turns for that participant. Token-issuance errors when
`LEGION_SECRETS_KEY` is unavailable are returned to the caller and do not create a
partial token record.

## 11. Security and operations

- Host-run harness processes are trusted host code. They inherit host environment and
  harness login state; Legion does not sandbox them.
- Harness executables, flags, and options are configured by an authorized operator, never
  supplied by a model or conversation. Unknown adapter ids and invalid configs fail
  closed.
- Bearer tokens are never written to participant JSON, conversations, logs, process
  arguments, or error messages. Temporary harness config files that contain the token
  are created with owner-only permissions and deleted after the turn.
- The MCP endpoint authenticates every request and authorizes every tool call through the
  participant's policy map, argument scopes, and approvals. It does not trust turn
  context headers as authentication.
- Tool calls execute with the participant's normal workspace root and any conversation
  workspace override; existing workspace ACLs and path scopes apply unchanged.
- `LegionProcess` stops accepting new MCP runs at shutdown, aborts active harness
  processes, and waits for process trees to exit. In-flight turns are reported as
  cancelled/error; they are not replayed on restart.

## 12. Persistence

Additive storage only:

- Token records (token id, participant id, hash, encrypted secret key, timestamps) under
  a dedicated storage scope, plus encrypted token values in `SecretStore`.
- External session mappings under a dedicated storage scope keyed by participant and
  conversation.
- No changes to conversation schema, message format, approval record format, or existing
  connector state.

The harness's own transcript/session storage remains harness-owned on the host. Legion
stores only the opaque session id and branch cursor needed to resume it.

## 13. Compatibility and rollout

- Existing participant types, runtimes, connectors, tools, and conversation routing are
  unchanged.
- Synchronous human reply behavior remains user-only; external participants return
  responses directly instead of using connector delivery waiters.
- Existing Legion MCP client support (`mcpServers` tool sources) remains unchanged; the
  new `/mcp` endpoint is the server side and uses a separate authentication boundary.
- The shared tool-call refactor must preserve existing `AgentRuntime` authorization and
  approval behavior; existing tests are the compatibility gate.
- Rollout is additive: create an external participant, configure its harness adapter,
  issue a token, and start messaging it. Removing the participant/token leaves no queued
  state behind.

## 14. Testing

- Participant validation: external config accepted; missing adapter/timeout invalid;
  retired external participants cannot run.
- Runtime tests with a fake adapter/runner:
  - launch failure, unknown adapter, non-zero exit, timeout, abort, and empty output
    produce errors and no queue/retry;
  - synchronous `communicate` returns final text or error;
  - `replyTo` keeps dispatched/background error semantics;
  - per-conversation serialization and cross-conversation concurrency;
  - session persistence across turns, branch-divergence reset, session-not-found retry,
    default verbatim prompt, opt-in history rendering, and configurable approval text;
  - middleware input/output rewriting and capability-gated system-prompt hooks;
  - optional MCP instructions/server names, adapter option overrides, and external
    auto-compaction gating when `{{history}}` is enabled.
- MCP protocol tests using an MCP client against `/mcp`:
  - missing/invalid/revoked/retired tokens return 401;
  - `tools/list` equals the participant's policy map and omits hidden tools;
  - tools/call executes through the shared gateway and preserves ToolResult mapping;
  - hidden tool calls fail; scope checks are enforced;
  - streaming tool calls, progress, and cancellation;
  - turn headers bind conversation context and reject mismatched conversations/turns;
  - one-off calls without turn headers use ephemeral context and do not deliver messages.
- Approval tests:
  - gated tool returns pending approval and dispatches through the existing authorized
    path;
  - suspended turn rejects further tools and persists no final response;
  - approval resumes a new harness turn, re-authorizes and executes the tool, and passes
    its result; rejection carries the reason;
  - external participant cannot self-approve without authority.
- Adapter contract tests for OpenCode and Claude Code using fixture CLI scripts: verify
  config injection, token/header handling, resume flags, JSON parsing, usage capture,
  process cleanup, and redaction. Live harness smoke tests are optional/integration-gated.
- Token storage tests: issuance returns plaintext once, hash verification works, rotation
  revokes the old token, revocation blocks requests, and no token appears in persisted
  participant/conversation data or logs.
- Regression: full existing test suite, including agent authorization/approval flows,
  human reply waiting, connector tools, and MCP client tool sources.

## 15. Rejected alternatives

- **MCP inbox / attached polling fallback** — would add a second delivery model, queue,
  claim/lease state, and new MCP control tools. Rejected in favor of direct harness
  launch; a message is delivered or fails.
- **Shared tool token with per-agent headers** — would make participant identity weak and
  complicate revocation. Rejected in favor of per-participant bearer tokens.
- **One harness session per participant or per turn** — leaks context across conversations
  or loses continuity. Rejected in favor of per-conversation sessions with branch reset.
- **Container/remote runners in v1** — expands the auth, filesystem, and deployment
  surface before the core contract is proven. Host execution is used behind an interface.
