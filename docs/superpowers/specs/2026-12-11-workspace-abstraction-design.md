# Workspace Abstraction — Design

**Date:** 2026-12-11
**Status:** Draft
**Thread:** `threads/2026-12-11-workspace-abstraction/legion` (`feat/workspace-abstraction`)

---

## 1. Problem

Legion has a single collective-wide root directory. Every `ToolContext.workspaceRoot`
is a plain path string, and file and process tools resolve relative paths against it.
`WorkspaceConfig.workspaceRoot` supplies a default base, and `BaseParticipant.workspaceRoot`
lets a participant override it (`resolveParticipantWorkspaceRoot`). That is a _default base
directory_, not a sandbox, and there is exactly one environment per collective.

This breaks down when participants need:

- isolated environments (a container or VM per participant or task);
- remote environments (an SSH host, a cloud sandbox);
- several workspaces at once (separate projects, shared team environments);
- control over which participants may use or manage which environments;
- environments that are created and destroyed on demand, independent of the host Legion runs on.

The goal is to turn "workspace" into a first-class, provider-backed abstraction:
definitions, instances, sessions, lifecycle, and access control, with the local
filesystem as one provider among several.

## 2. Goals

- Define a first-class **Workspace** model: definitions, instances, providers, and sessions.
- Support **multiple workspaces** in one collective, addressed per tool call.
- Let providers be **static or dynamic**: local directories and SSH hosts are fixed;
  containers and cloud sandboxes can be created and destroyed.
- Make providers **pluggable**: built-in `local`, `ssh`, and `docker`; modules for cloud
  providers (ACA, Proxmox, etc.) without embedding their dependencies in core.
- Let participants **discover and interact** with workspaces through ordinary tools.
- Control access with **definition-level ACLs** referencing participants and groups.
- Unify the **web file browser** with the same session API.
- Preserve existing behavior: legacy `workspaceRoot` paths and omitted `workspace`
  arguments work exactly as today.

## 3. Non-goals

- **Instance-level ACLs.** Access is defined on the definition and applies to all its
  instances. A later design can add per-instance narrowing.
- **File transfer between workspaces** (upload/download/copy) in the first version.
- **Network/port exposure, resource enforcement, snapshots/restore.** Provider-specific
  options may carry them, but they are not part of the v1 contract.
- **A sidecar implementation.** The session interface is designed so a provider can later
  speak to a sidecar over RPC; v1 ships in-process built-ins.
- **A default environment label.** "Environment" keeps its existing meaning (dev/prod
  config overlays). Workspaces are unrelated to that concept.
- **Special operator treatment.** All participants are equal; definition management tools
  are grantable like any other tool.
- **Automatic migration.** Legacy paths resolve to implicit local sessions; no stored
  definitions are created for them.

## 4. Concepts and terminology

| Term                     | Meaning                                                                                                                                         |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| **Collective**           | The Legion process and its launch root. `.legion/` storage is anchored here.                                                                    |
| **Collective root**      | The resolved launch directory (`LEGION_WORKSPACE` > CLI arg > `cwd`).                                                                           |
| **Workspace definition** | A provider-neutral template: id, name, lifecycle kind, common spec, per-provider overrides, and ACL. Stored as JSON.                            |
| **Workspace instance**   | A concrete realization of a definition on one provider: auto ID, optional label, state, creator. Transient; stored through the storage backend. |
| **Workspace provider**   | A backend that realizes definitions into instances and opens sessions: built-in `local`, `ssh`, `docker`; pluggable modules for cloud.          |
| **Workspace session**    | An active handle to an instance exposing filesystem, exec, and normalized process operations.                                                   |

Renames:

- `WorkspaceConfig` → `CollectiveConfig` (with a deprecated `WorkspaceConfig` alias).
- `collectiveWorkspaceRoot` → `collectiveRoot` (alias kept on `ToolContext`).
- "launch root" → "collective root".
- `.legion/config.json` keeps its path and shape, plus new `workspaceProviders`.

The word "environment" remains reserved for `LEGION_ENV` / dev-prod config overlays.
"Workspace" now means the abstraction in this document.

## 5. Data model

### 5.1 Definition

Stored as JSON at `.legion/workspaces/definitions/<id>.json`.

```ts
interface WorkspaceDefinition {
  id: string; // ^[A-Za-z0-9][A-Za-z0-9_-]*$
  name: string;
  description?: string;
  /** persistent = exactly one always-existing instance; ephemeral = 0+ on demand. */
  lifecycle: 'persistent' | 'ephemeral';
  /** Common, provider-neutral spec. */
  spec: WorkspaceSpec;
  /** Per-provider realization overrides, keyed by provider name. */
  providers: Record<string, WorkspaceProviderOverride>;
  /** Must name a key in `providers`. */
  defaultProvider: string;
  /** ACL: absent = open; [] = nobody. Participants and groups are unioned. */
  access?: WorkspaceAcl;
  /** ACL for create/destroy/start/stop of instances. */
  manage?: WorkspaceAcl;
  /** Start a stopped instance on first access. Default true. */
  autoStart?: boolean;
  /** Ephemeral teardown: stop after this much idle time. */
  idleTimeoutMs?: number | null;
  /** Ephemeral teardown: destroy after this much idle time. */
  idleTeardownMs?: number | null;
}

interface WorkspaceSpec {
  /** Filesystem root of the workspace (local/ssh host or remote directory). */
  path?: string;
  /** Default working directory for exec, relative to the workspace root. */
  root?: string;
  /** Image/template hint for container and VM providers. */
  image?: string;
  /** Commands run at create/start. */
  setup?: string[];
  env?: Record<string, string>;
  resources?: { cpu?: number; memoryMb?: number; diskMb?: number };
}

interface WorkspaceProviderOverride {
  spec?: Partial<WorkspaceSpec>; // merged over the common spec
  config?: Record<string, unknown>; // provider-specific options
}

interface WorkspaceAcl {
  participants?: string[]; // participant ids
  groups?: string[]; // participant group tags
}
```

Rules:

- `persistent` definitions own exactly one instance. `ephemeral` definitions own zero
  or more.
- `defaultProvider` must be a key in `providers`. Provider names need not be currently
  registered; definitions stay portable across deployments. Instance creation fails
  with a clear error when the chosen provider is not registered.
- `lifecycle: 'ephemeral'` requires at least one provider that advertises `create`.
- ACL applies at the definition level and covers every instance.
- `label` is unique per definition. The definition ID aliases an instance only when the
  definition has exactly one accessible instance.
- `spec.path` defines the filesystem root; `spec.root` defines the default exec working
  directory relative to it. Containers and VMs derive the root from the image and mount
  configuration instead of `path`.

### 5.2 Instance

Stored through the `Storage` abstraction under `workspaces/instances/<id>`.

```ts
interface WorkspaceInstance {
  id: string; // auto-generated
  definitionId: string;
  provider: string; // provider name from config
  label?: string; // unique per definition
  state: 'creating' | 'starting' | 'running' | 'stopped' | 'destroying' | 'destroyed' | 'error';
  creatorId: string;
  createdAt: string;
  updatedAt: string;
  lastUsedAt?: string;
  error?: string;
  providerState?: Record<string, unknown>; // opaque reconnect data
}
```

The creating participant is recorded but receives no implicit rights.

### 5.3 Provider config

In `CollectiveConfig.workspaceProviders`, shaped like `mcpServers`:

```ts
interface WorkspaceProviderConfig {
  name: string; // unique provider name, e.g. "local", "docker-prod"
  kind: string; // built-in kind or module id
  module?: string; // pluggable module spec (like middlewareModules)
  enabled?: boolean;
  options?: Record<string, unknown>;
}
```

Built-in kinds resolve directly. Module kinds load at startup like
`middlewareModules`, with diagnostics. Provider modules are trusted code.

### 5.4 Participant changes

`BaseParticipant` gains:

```ts
interface BaseParticipant {
  // existing fields...
  /** Instance ID of the participant's default workspace. */
  defaultWorkspace?: string;
}
```

`workspaceRoot` stays for compatibility and is used as a fallback when
`defaultWorkspace` is absent (see §9). The participant editors expose
`defaultWorkspace`; `workspaceRoot` remains an inherited/implicit option.

## 6. Provider interface and capabilities

Providers are registered under a configured **name** and a **kind**.

```ts
interface WorkspaceProvider {
  readonly name: string;
  readonly kind: string;
  readonly capabilities: WorkspaceProviderCapabilities;

  /** Static providers enumerate their existing instances for a definition. */
  list?(definition: WorkspaceDefinition): Promise<ProviderInstanceRef[]>;

  create?(definition: WorkspaceDefinition, opts: CreateOpts): Promise<ProviderInstanceRef>;
  destroy?(instance: WorkspaceInstance): Promise<void>;
  start?(instance: WorkspaceInstance): Promise<void>;
  stop?(instance: WorkspaceInstance): Promise<void>;

  /** Open an active session; may start the instance when autoStart is on. */
  open(instance: WorkspaceInstance): Promise<WorkspaceSession>;
}

interface WorkspaceProviderCapabilities {
  static: boolean; // fixed set; cannot create/destroy
  create: boolean;
  destroy: boolean;
  start: boolean;
  stop: boolean;
  fs: boolean;
  exec: boolean;
  interactive: boolean; // long-running process handles
  tty: boolean;
}
```

**Stop implies survival.** A provider advertises `stop` only when stopping preserves the
instance's state; otherwise the operation is a `destroy`. There is no separate
`survivesStop` flag.

Built-in capability profiles:

| Provider | static | create | destroy | start | stop | interactive | tty |
| -------- | ------ | ------ | ------- | ----- | ---- | ----------- | --- |
| `local`  | yes    | no     | no      | no    | no   | yes         | yes |
| `ssh`    | yes    | no     | no      | yes   | yes  | yes         | no  |
| `docker` | no     | yes    | yes     | yes   | yes  | yes         | yes |

Local instances always exist and are always running. SSH instances exist but may be
started/stopped. Container instances can be fully managed.

Validation:

- Definition creation validates `defaultProvider` is a key in `providers`, the ACL shape,
  and lifecycle/capability compatibility.
- Instance creation requires a registered provider that appears in the definition's
  `providers` map and advertises `create` (for ephemeral) or can realize the persistent
  instance.
- Unsupported verbs return structured capability errors.

## 7. Session interface

Sessions are what tools and the web file browser call. The surface is split so
capabilities can gate it.

```ts
interface WorkspaceSession {
  readonly instanceId: string;
  readonly capabilities: WorkspaceSessionCapabilities;

  fs: WorkspaceFs;
  exec?: WorkspaceExec;
}

interface WorkspaceSessionCapabilities {
  fs: boolean;
  exec: boolean;
  interactive: boolean;
  tty: boolean;
}

interface WorkspaceFs {
  list(path: string): Promise<Entry[]>;
  read(path: string, opts?: ReadOpts): Promise<ReadResult>;
  stat(path: string): Promise<Stat>;
  write(path: string, data: Buffer | string, opts?: WriteOpts): Promise<WriteResult>;
  mkdir(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  delete(path: string): Promise<void>;

  /** Optional revision-safe operations used by the web editor. */
  revision?(path: string): Promise<string>;
  conditionalWrite?(path: string, data: Buffer | string, revision: string): Promise<WriteResult>;
}

interface WorkspaceExec {
  exec(command: string, opts?: ExecOpts): Promise<ExecResult>;
  start?(command: string, opts?: ExecOpts): Promise<ProcessHandle>;
  readOutput?(processId: string, opts?: OutputOpts): Promise<OutputChunk>;
  writeInput?(processId: string, data: string): Promise<void>;
  stop?(processId: string): Promise<void>;
  list?(): Promise<ProcessHandle[]>;
}
```

Rules:

- Paths are **workspace-relative**. Each session owns its root namespace. Local maps
  them to host paths; remote maps them to the remote root. Containment is enforced by
  the session.
- The local provider wraps the existing `node:fs` file tools, `ProcessManager`, and
  guarded staging (`.legion-files-stage`). Guarded revision tokens are a local
  `WorkspaceFs` extension; the web UI uses them when available and falls back otherwise.
- Process handles are Legion-visible records carrying `workspaceId`. For remote
  providers, Legion stores metadata and output in collective storage, not on the remote
  host.
- A provider may implement `open()` by speaking to a sidecar RPC; the contract does not
  change.
- Supporting types (`Entry`, `ReadOpts`, `ReadResult`, `Stat`, `WriteOpts`,
  `WriteResult`, `ExecOpts`, `ExecResult`, `OutputOpts`, `OutputChunk`,
  `ProviderInstanceRef`, `CreateOpts`) mirror the existing file-tool and process types
  and are defined alongside the interface.

## 8. Lifecycle

- **Definition create:** validates the definition, then:
  - `persistent`: creates or adopts its single instance immediately. Local instances are
    `running`; SSH instances are `running` or `stopped` as the provider reports.
  - `ephemeral`: no instances exist initially.
- **Instance verbs:** `create`, `start`, `stop`, `destroy`. Each is gated by the
  definition's `manage` ACL and provider capability. Local rejects `start`/`stop`/`create`
  and `destroy`; SSH rejects `create`/`destroy`; containers support all four.
- **States:** `creating → starting → running → stopped → destroying → destroyed`, plus
  `error`. Transitions are persisted before events are emitted.
- **Auto-start:** `autoStart` (default `true`) starts a stopped instance on first access
  when the provider supports `start`. Otherwise access to a stopped instance errors.
- **Idle teardown:** a scheduler tracks `lastUsedAt` for ephemeral instances.
  `idleTimeoutMs` stops an instance; `idleTeardownMs` destroys it. Persistent instances
  are never auto-destroyed.
- **Definition delete:** destroys or removes all instances. For static local providers,
  the instance record is removed but the directory is left untouched.
- **Crash recovery:** on startup, instances are reconciled. `running` instances are
  reconnected via `open()` where supported; otherwise they are marked `stopped` or
  `error`. Stale `creating`/`destroying` states are resolved.

## 9. Registry and resolution

A single `WorkspaceRegistry` owns providers, definitions, and instances. It loads
definitions and instances at startup and is the only component that resolves a workspace.

Default resolution for a participant in a conversation:

1. The calling participant's override in `ConversationData.workspaceByParticipant`, if present.
2. `participant.defaultWorkspace` — an instance ID, checked against the definition ACL.
3. Legacy `participant.workspaceRoot` path → implicit local session at that path.
4. Legacy `CollectiveConfig.workspaceRoot` path → implicit local session.
5. The built-in collective local instance, rooted at the collective root.

An explicit `defaultWorkspace` that is missing or inaccessible is an error, not a silent
fallback. The legacy path fallbacks apply only when `defaultWorkspace` is absent.

Requested resolution (tool `workspace` argument):

- An explicit argument takes precedence over the conversation and participant defaults.
- Match an **instance ID**; otherwise a **definition ID** when it has exactly one
  accessible instance.
- Check the definition's `access` ACL.
- Start the instance if `stopped` and `autoStart` is on.
- Return a cached `WorkspaceSession`, invalidated when the instance's state changes.
- Inaccessible workspaces are treated as **absent** (hidden), matching the contacts
  pattern. Errors do not reveal their existence.

Legacy path roots are materialized as transient local sessions, not persisted
definitions. `list_workspaces` shows registered definitions and instances plus a
synthetic entry for the caller's resolved default, so participants can discover what
they are using.

## 10. Tool surface

All workspace tools are ordinary tools subject to tool policy. Nothing is operator-special.

**File tools** — `file_read`, `file_write`, `file_edit`, `file_list`, `file_mkdir`,
`file_rename`, `file_delete` gain an optional `workspace` argument. Omitted = default
resolution. They call `session.fs`.

**Process tools** — `execute_command` and `start_process` gain optional `workspace`.
`read_process_output`, `write_process_input`, `stop_process`, `get_process`, and
`delete_process` resolve the handle's `workspaceId` and check access. `list_processes`
accepts an optional `workspace` filter. Unsupported operations return structured
capability errors.

**Discovery** — `list_workspaces` and `get_workspace`, filtered by ACL, hidden = absent.

**Conversation selection** — `set_workspace` saves the caller's selected instance for
the current conversation across message branches. `null` removes the override.
Participant configuration is edited separately.

**Instance lifecycle** — `create_workspace_instance`, `destroy_workspace_instance`,
`start_workspace_instance`, `stop_workspace_instance`, all requiring `manage`.

**Definition management** — `create_workspace_definition`,
`modify_workspace_definition`, `delete_workspace_definition`, plus ACL editing through
`modify_workspace_definition` or a dedicated setter. Gated by tool policy only.

## 11. Authorization

- **Tool policy** stays in `AuthEngine` (`auto` / `requires_approval` / hidden),
  unchanged.
- **Workspace ACL** is enforced only by the resolver, as the single source of truth:
  - `access` → use instances (file, process, discovery).
  - `manage` → create/destroy/start/stop instances.
  - ACL match is a participant ID in `participants` **or** any of the participant's
    `groups` in `groups`. Absent = open; `[]` = nobody. No implicit creator or
    operator rights.
- **`pathPrefix` scopes** resolve against the selected workspace's root namespace.
  For local that is the host path; for remote it is the workspace-relative root. This
  keeps lexical containment working without host paths.
- **Approvals** record and display the resolved instance ID, then recheck ACLs
  and argument scope against that instance before executing a resumed tool call.
- **Definition-creation trust boundary.** Definition management (create, modify,
  delete) is gated by tool policy only; `manage` covers instance lifecycle. Granting
  `create_workspace_definition` also grants the caller the choice of `spec.path`,
  including an absolute host path for the local provider. Restrict the tool policy
  accordingly.
- **Capability errors** are explicit and structured, distinct from "not found" for
  hidden workspaces.

## 12. Runtime context and events

`ToolContext` gains:

- `resolveWorkspace(id?)` — the canonical, asynchronous resolver for per-call selection
  (opening a remote session may start an instance);
- `workspace` — an optional pre-resolved default `WorkspaceSession` for contexts that
  already opened it; tools fall back to `resolveWorkspace()` when absent;
- `collectiveRoot` — renamed from `collectiveWorkspaceRoot` (alias kept);
- `workspaceRoot` — retained as the default session's root namespace for compatibility
  with `ArgumentScope` and middleware.

`MiddlewareRunner` gets `resolveWorkspaceRoot` (already exists) plus an `openWorkspace`
hook, so middleware can target a workspace too.

`EventBus` emits:

- `workspace:definition-changed`;
- `workspace:instance-created`;
- `workspace:instance-started`;
- `workspace:instance-stopped`;
- `workspace:instance-destroyed`;
- `workspace:instance-error`.

Payloads carry definition and instance IDs and the resulting state.

## 13. Persistence

- **Definitions** — JSON files at `.legion/workspaces/definitions/<id>.json`,
  independent of the storage backend, loaded by `WorkspaceDefinitionStore`.
- **Instances** — through the existing `Storage` abstraction under
  `workspaces/instances/<id>`. They follow the configured backend: files under
  `.legion/`, or rows in the SQL `storage` table. No new SQL schema.
- **Conversation selections** — part of the conversation record. SQL adds a
  nullable `workspace_by_participant_json` column with no backfill.
- **Providers** — `CollectiveConfig.workspaceProviders` in `.legion/config.json`.
  Built-in kinds resolve directly; module kinds load like `middlewareModules`, with
  load diagnostics.
- **Events** — state transitions are persisted before emission.

## 14. Web UI

- **Workspaces view** — lists definitions and instances, shows provider/state/capabilities,
  creates and modifies definitions, edits ACLs, and runs lifecycle verbs (disabled when
  unsupported).
- **Files and Processes** — tabs of the selected workspace. Files browse through the session API.
  Revision-safe editing is used when the session exposes it, with a graceful fallback.
- **Participant editor** — `defaultWorkspace` selector, with legacy `workspaceRoot`
  shown as an inherited/implicit option.
- **Routes** — `/workspaces` in the browser, with `/files` and `/processes` bookmarks
  redirected. The browser calls ordinary tools through `POST /api/execute` for
  workspace operations, with the same tool policies and resolver ACLs as other clients.

## 15. Compatibility

- `WorkspaceConfig` → `CollectiveConfig` with a deprecated alias. `.legion/config.json`
  keeps its shape plus `workspaceProviders`.
- `collectiveWorkspaceRoot` → `collectiveRoot` with an alias.
- Legacy `workspaceRoot` paths resolve to implicit local sessions; no migration.
- File and process tools behave exactly as today when `workspace` is omitted.
- `LEGION_GUARDED_FILE_ROOTS` remains honored by the local provider as a compatibility
  input; provider config can also declare guarded roots.
- Existing tests must pass unchanged with no workspace definitions configured.

## 16. Testing

- **Provider contract suite** (mirroring the storage contract): each provider runs the
  same fs/exec/lifecycle tests, skipped by declared capability.
- **ACL matrix**: participant ID, group match, absent = open, `[]` = nobody, union,
  hidden-as-absent.
- **Resolution precedence**: `defaultWorkspace` → legacy participant root → legacy
  collective root → collective local.
- **Validation and capability gating**: ephemeral requires `create`; unsupported verbs
  error; persistent has exactly one instance.
- **Tools**: `workspace` argument, per-workspace `pathPrefix`, process-handle access,
  capability errors.
- **Web**: workspace selector, guarded and fallback editing, ACL filtering.
- **e2e/live**: two participants sharing one instance; ACL denial; local persistent
  instance; container ephemeral create/destroy/stop/start (phase 2).

Required gate before claiming done: `npm run format:check` → `npm run typecheck` →
`npm test` (plus `npm run test --workspace=packages/web` for UI changes).

## 17. Phasing

1. **Phase 1 — core + local + web.** Model, registry, resolver, `local` static provider,
   `workspace` tool args, ACL, web files unification, legacy mapping, definition
   management tools. A test/in-memory provider exercises the ephemeral lifecycle until a
   real dynamic provider lands.
2. **Phase 2 — SSH + Docker.** Built-in providers, normalized process handles,
   capability gating, real ephemeral lifecycle.
3. **Phase 3 — pluggable modules.** Cloud providers (ACA, Proxmox, etc.) via `module`,
   with the option of a sidecar implementing `WorkspaceSession`.
4. **Phase 4 — optional.** File transfer, network/ports, resource limits,
   snapshots/restore.

## 18. Decisions recorded

| Decision                | Choice                                                                                   |
| ----------------------- | ---------------------------------------------------------------------------------------- |
| Participant ↔ workspace | Named resources; optional per-call `workspace` argument; default resolution              |
| Lifecycle ownership     | Provider-dependent: static sets or dynamic create/destroy                                |
| Operation surface       | Files + exec + lifecycle                                                                 |
| Taxonomy                | Definition (template) + provider + instance                                              |
| ACL location            | On the definition; participants/groups; absent = open                                    |
| Rights                  | `access` (use) and `manage` (lifecycle)                                                  |
| Legacy paths            | Map to implicit local sessions; no migration                                             |
| Instance sharing        | Shared, explicitly named instances                                                       |
| Provider registration   | Built-in local/ssh/docker + pluggable modules                                            |
| Process semantics       | Normalized, capability-gated                                                             |
| Addressing              | Instance IDs; definition alias when unambiguous                                          |
| Instance identity       | Auto ID + optional label; creator recorded                                               |
| Persistence             | Definitions JSON; instances via Storage backend; providers in config                     |
| Default workspace       | `defaultWorkspace` → legacy participant root → legacy collective root → collective local |
| Web file manager        | Unified with the workspace session in v1                                                 |
| Naming                  | `WorkspaceConfig` → `CollectiveConfig`; new Workspace owns the word                      |
| Operator handling       | None; all participants equal                                                             |
| Implementation          | Approach A: uniform `WorkspaceSession` + provider registry, sidecar-ready                |
