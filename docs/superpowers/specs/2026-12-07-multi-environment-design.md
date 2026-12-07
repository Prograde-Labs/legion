# Multi-Environment Support — Design

**Date:** 2026-12-07
**Status:** Draft
**Thread:** `threads/2026-12-07-multi-environment/legion` (`feat/multi-environment`); `legion-collective` edited on `master`
**Repos:** `legion` (core), `legion-collective` (usage/deploy)

---

## 1. Problem

Legion has one configuration per workspace. A collective cannot express the
difference between a lower environment (where agents may edit files, the roster,
skills, and each other freely) and production (where those changes need operator
approval, and some agents should not run at all).

Today an operator either maintains separate, drifting participant files per
deployment, or edits the same files before each deployment. There is no way to
say "this agent is dev-only" or "this tool is auto in dev and approval-gated in
prod" in one place, and no environment label for middleware, services, tools, or
connectors to branch on.

## 2. Goals

- Add a first-class **environment label** selected by `LEGION_ENV`.
- Resolve workspace config with an environment overlay:
  `.legion/config.<env>.json`.
- Resolve participant definitions with per-participant environment patches:
  `.legion/collective/participants/<id>.<env>.json`.
- Let lower environments grant more authority (tool policies, approval
  authority, self-modification tools) and activate agents that production
  retires.
- Expose the active environment to process code: middleware, services, tools,
  connectors, health, events, and the web shell.
- Let authorized participants edit a specific environment's overlay through
  management tools (`modify_agent`, `create_agent`, etc.) and the collective's
  MCP `update_agent`.
- Keep existing workspaces behaviorally identical when `LEGION_ENV` is unset.
- Ship a concrete `dev` / `prod` deployment in `legion-collective` with
  refreshed templates, overlay files, and parameterized compose wiring.

## 3. Non-goals

- **Workspace isolation.** Legion does not create, copy, or separate workspace
  roots. Different environments are different processes targeting different
  `LEGION_WORKSPACE` directories, as deployments already do.
- **Environment-scoped skills or arbitrary assets.** Skills and other workspace
  files stay per-workspace. Separate deployments naturally get their own copies.
- **A default environment.** Unset `LEGION_ENV` means "no environment", not
  "production".
- **Per-argument / path-scoped tool policy.** Prod gating is per tool, matching
  the existing `AuthEngine` model. `execute_command` staying `auto` is an
  accepted residual risk (see §13.4).
- **Connector-name parameterization.** The Teams connector's internal name is
  fixed (`teams`). One process hosts one Teams connector; separate environments
  are separate processes.
- **Web UI editing of overlays.** The shell shows the environment badge; overlay
  editing stays tool/file based.
- **Prompt templating.** `${environment}` in `systemPrompt` is not added;
  middleware can inject the label from the context.

## 4. Concepts

| Term                      | Meaning                                                                                                                                                     |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Environment**           | A named configuration variant (`dev`, `prod`, …), selected by `LEGION_ENV`.                                                                                 |
| **Base config**           | `.legion/config.json` — the shared configuration.                                                                                                           |
| **Env config**            | `.legion/config.<env>.json` — a partial override of base config.                                                                                            |
| **Base participant**      | `.legion/collective/participants/<id>.json` — the shared definition.                                                                                        |
| **Env participant patch** | `.legion/collective/participants/<id>.<env>.json` — a partial override of a base participant, or a full env-only participant when no base exists.           |
| **Effective participant** | The merged view of base + the active env patch. Reads (`get`, `list`, `listActive`) always return this.                                                     |
| **Deployment**            | A Legion process, its `LEGION_WORKSPACE`, secrets, connector state, and port. Environments are deployment-time labels; isolation is the operator's concern. |

## 5. Environment selection and validation

- The only selector is the `LEGION_ENV` environment variable.
  `LegionProcess.start` also accepts `options.environment` for tests and
  programmatic callers; it defaults to `process.env.LEGION_ENV`.
- Unset or empty → `environment = null`; no overlays are read and behavior is
  identical to today.
- Label format: `^[a-z][a-z0-9-]*$`, maximum 32 characters. `local` is
  reserved (it names `config.local.json`). Invalid labels fail startup with an
  error naming the label and the rule.
- Optional allow-list `environments?: string[]` in `.legion/config.json`.
  - If present, it must be a non-empty array of valid labels; duplicates are
    rejected.
  - `LEGION_ENV` must be a member, otherwise startup fails with the allowed
    values in the message.
  - If absent, any valid label is accepted; absent overlay files simply mean
    "no overrides".
- `environments` is read from base config only. An `environments` field in an
  env config is ignored (validation happens before the env file is loaded).
- `LegionProcess.environment: string | null` is the canonical label.

## 6. Config overlay

### 6.1 File and type

`.legion/config.<env>.json` is a partial workspace config:

```ts
export type EnvironmentConfig = Partial<WorkspaceConfig> & {
  routing?: RoutingConfig;
};
```

`WorkspaceConfig` gains:

```ts
export interface WorkspaceConfig {
  // existing fields...
  /** Optional allow-list of valid environment labels. */
  environments?: string[];
}
```

`MCPServerConfig` gains `enabled?: boolean` (default `true`) so an env overlay
can disable a base MCP server without restating the list.

### 6.2 Precedence

```
system defaults
  < .legion/config.json
  < .legion/config.<env>.json
  < .legion/config.local.json
```

Routing precedence:

```
system routing
  < env routing
  < .legion/config.local.json routing
```

`config.<env>.json` is git-tracked. `config.local.json` stays gitignored and
machine-local.

### 6.3 Merge rules

- Plain objects deep-merge (existing `deepMerge` behavior).
- Scalars replace.
- Arrays replace, **except** `connectors` and `mcpServers` in the env overlay,
  which merge by `name`:
  - A base entry whose `name` matches an env entry is deep-merged with that
    env entry (nested `options` merge, arrays inside replace).
  - New names append.
  - `enabled: false` disables the entry; connectors already honor it, and
    `loadMCPSources` will skip `enabled === false`.
  - An empty env array means "no changes", not "clear all"; disable entries
    individually.
- Other arrays (`middlewareModules`, etc.) replace wholesale.
- The local overlay (`config.local.json`) keeps today's `deepMerge` behavior
  (arrays replace) so an unset environment stays byte-for-byte compatible.
  Name-keyed merging is applied only when the env overlay is present.
- A malformed env config fails startup with the file path and the parse/type
  error.

### 6.4 Read-back

`list_mcp_sources` continues to read live workspace state. It reads the merged
effective config (base + active env), so an env-added or env-disabled MCP server
is visible immediately after restart. `save_mcp_sources` continues to write the
base `.legion/config.json`.

## 7. Participant overlays

### 7.1 File layout

```
.legion/collective/participants/
  assistant.json             # base
  assistant.dev.json         # dev patch
  assistant.prod.json        # prod patch
  caretaker-agent.json       # base
  caretaker-agent.prod.json  # prod patch (retired)
  experimenter.dev.json      # env-only participant (no base)
```

Participant IDs must match `^[A-Za-z0-9][A-Za-z0-9_-]*$` (letters, digits,
`-`, `_`; no dots). This makes file parsing unambiguous: `<id>.json` is a base
file; `<id>.<env>.json` is an env patch. Existing IDs comply. `create_agent`
and `create_user` validate new IDs.

### 7.2 Loading

`Collective.load(storage, { environment })` lists
`collective/participants` and partitions files:

- two dot-separated segments (`<id>.json`) → base participant;
- three segments (`<id>.<env>.json`) → env patch for `<env>`;
- other shapes are ignored with a warning.

When `environment` is `null`, all env patches are ignored. When set, only
patches whose `<env>` matches the active label are applied. Base participants
without a patch are used as-is. Patches without a base create env-only
participants.

### 7.3 Merge rules

Start from the base participant (or `{}` when absent) and apply the patch:

| Patch value                                                                                   | Result                                                                                                                                                                                 |
| --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| top-level scalar / array / object (`model`, `systemPrompt`, `identities`, `workspaceRoot`, …) | replaces the base value                                                                                                                                                                |
| `tools: { "name": policy }`                                                                   | merges key-by-key into the base tools map                                                                                                                                              |
| `tools: { "name": null }`                                                                     | removes that tool from the effective map                                                                                                                                               |
| `null` for any other top-level key                                                            | removes the key from the effective participant                                                                                                                                         |
| `status: "retired"`                                                                           | effective participant is retired                                                                                                                                                       |
| `status: "active"`                                                                            | effective participant is active                                                                                                                                                        |
| `middleware: [...]`                                                                           | replaces the base middleware list; if the patch also supplies `middlewareRevision`, the effective revision is `max(base, patch)`; otherwise it is `(base.middlewareRevision ?? 0) + 1` |
| absent field                                                                                  | inherits base                                                                                                                                                                          |

Arrays replace; `tools` is the only map that merges. An env-only patch must be
a complete participant (required `id`, `name`, `type`, type-specific fields),
because there is no base to inherit from.

After merging, the effective participant is validated: required fields, valid
`type`, tool policies via the existing `validateToolPolicy`, and type-specific
requirements (agent `model`/`systemPrompt`/`maxIterations`, service `module`,
mock `responses`). An invalid effective participant fails startup with the file
paths involved.

### 7.4 In-memory model

`Collective` keeps:

- `baseParticipants: Map<id, ParticipantConfig>`;
- `envPatches: Map<id, ParticipantConfig>` for the active environment;
- `participants: Map<id, ParticipantConfig>` — the effective view.

`get`, `list`, `listActive`, `operators`, and `findByIdentity` read the
effective view. Existing mutation locks (`withParticipantMutation`,
`withParticipantCreation`) cover both files for an id.

## 8. Write semantics

### 8.1 Base writes

Management tools without an `environment` argument preserve today's behavior:
apply the patch to the **base** participant and persist `<id>.json`. An
env-only participant (no base file) cannot be base-updated; the tool returns a
clear error.

Important: base writes must persist the base record, not the effective merged
record, or env overrides would be baked into base.

### 8.2 Env-targeted writes

Management tools gain an optional `environment` string. When present:

- Validate the label (format; allow-list membership when configured).
- Write only the supplied fields into `<id>.<env>.json`, merging into an
  existing patch if present and creating it if absent.
- `create_agent` / `create_user`: write a full env-only participant; conflict
  if the id already exists as a base or as any env patch.
- `modify_agent` / `modify_user`: write only the provided fields; require the
  participant to exist (base or patch).
- `retire_agent`: write `{ "status": "retired" }`.
- `set_tool_policy`: write `{ "tools": { "<tool>": "<policy>" } }`.
- `remove_tool_policy`: write `{ "tools": { "<tool>": null } }`.
- `set_participant_groups` / `set_participant_contacts`: write the field.
- `set_participant_middleware`: write `middleware` and `middlewareRevision`.
- `set_approval_authority`: write `approvalAuthority`.

After any write, the effective view is recomputed and in-memory participants
are updated. Cross-environment targets are allowed; holding the tool is the
permission. If base config declares an allow-list, the target must be in it.

### 8.3 MCP `update_agent`

`legion-collective`'s `update_agent` gains the same optional `environment`:

- Omit → rewrite the base `<id>.json` (today's behavior).
- Set → validate the label, read the base (or existing env file) for the
  `type: "agent"` check and protected-target check, and write only the changed
  fields into `<id>.<env>.json`.
- The existing `tools` merge and `null` removal semantics apply to the patch
  file.
- `PROTECTED`, `FORBIDDEN_TOOLS`, and `APPROVAL_GATED_ONLY` rules are
  unchanged.

## 9. Runtime exposure

### 9.1 Process and contexts

Add `environment: string | null` to:

- `LegionProcess`;
- `ToolContext` (and therefore `RuntimeContext`);
- `MiddlewareHookContext` (threaded through `MiddlewareRunnerDependencies`);
- `ServiceContext` / `ServiceContextDeps`;
- `ConnectorContext` (so connectors and connector tools can branch).

Workspace middleware, services, tools, and connectors can read the label
without parsing `process.env`. `process.env.LEGION_ENV` remains available for
legacy code, but the context field is canonical.

### 9.2 Health and events

- `GET /api/health` returns `{ "status": "ok", "environment": <label|null> }`.
- `process:ready` payload becomes
  `{ "workspaceRoot": "<root>", "environment": <label|null> }`.
- `GET /api/auth/me` returns `environment` alongside the participant info.

### 9.3 Web shell

The web shell displays a small environment badge (for example `env: prod`) in
the app header when `environment` is non-null. It is hidden when null. The label
comes from `/api/auth/me`.

### 9.4 Startup sequence

`LegionProcess.start` changes step 1:

1. Load system config and base workspace config.
2. Resolve `LEGION_ENV` and validate it against `environments`.
3. Load `.legion/config.<env>.json` (if any).
4. Load `.legion/config.local.json`.
5. Merge base → env → local, with name-keyed merge for `connectors` and
   `mcpServers`.
6. Merge routing system → env → local.
7. Load the collective with `{ environment }`.

Unset `LEGION_ENV` performs no env reads and is byte-for-byte behaviorally
equivalent to today.

## 10. Connector identities per environment

Connector identity mapping is already per-participant and per-connector, so the
overlay model supports dev/prod identities without new core work:

- **Participant identities.** `identities` is a top-level array and replaces
  wholesale. A Teams-facing agent's `teams-bot` `externalId` is its app ID. The
  base participant carries the production app ID; the dev patch carries the dev
  app ID. Users' `teams` identities (Entra `aadObjectId`) can differ per env the
  same way.
- **Connector options.** `config.<env>.json` merges `connectors` by name, so a
  dev file can override only the `teams` entry's `options` (`tenantId`,
  `publicBaseUrl`, `port`, `stateDir`, `provisionerId`, …) without restating
  `web` or `telegram`.
- **Secrets and state.** Each environment is a separate process/workspace with
  its own `LEGION_SECRETS_KEY` and SecretStore. Teams bot credentials live at
  `teams-bot/<appId>` scoped to the participant, and connector state lives under
  the workspace's `.legion/connectors/teams`, so dev and prod never collide.

Example:

```jsonc
// .legion/collective/participants/assistant.json (base, prod)
{
  "id": "assistant",
  "type": "agent",
  "identities": [{ "connector": "teams-bot", "externalId": "<prod-app-id>" }]
}

// .legion/collective/participants/assistant.dev.json
{
  "identities": [{ "connector": "teams-bot", "externalId": "<dev-app-id>" }]
}

// .legion/config.dev.json
{
  "connectors": [
    {
      "name": "teams",
      "options": {
        "tenantId": "<dev-tenant-id>",
        "publicBaseUrl": "https://teams-dev.example.com",
        "stateDir": "/workspace/.legion/connectors/teams"
      }
    }
  ]
}
```

The Teams connector's internal name is fixed (`teams`), so one Teams connector
per process. Separate environments are separate processes; two Teams bots in one
process would need connector-name parameterization (out of scope).

## 11. legion-collective deployment

### 11.1 Template refresh

Refresh `config/workspace/.legion/collective/participants/` from the live
collective's operational roster:

- `assistant`, `caretaker-agent`, `caretaker`, `operator`, `chris-web`,
  `coding`, `compaction-agent`, `implementer`, `researcher`, `reviewer`.

Skip ephemeral test participants (`compaction-smoke`, `limited-tester`). The
base files keep the current (dev-friendly) posture, so the live workspace's
behavior does not change until `LEGION_ENV` is set.

### 11.2 Base config

Add `"environments": ["dev", "prod"]` to
`config/workspace/.legion/config.json`. Keep the existing `mcpServers` and
`connectors`.

### 11.3 Env config

- `config/workspace/.legion/config.dev.json`:
  `{ "logging": { "level": "debug" } }` plus optional dev routing/provider
  selection.
- `config/workspace/.legion/config.prod.json`:
  `{ "logging": { "level": "info" } }` plus optional prod connector overrides.

### 11.4 Participant patches

Base = shared, dev-friendly posture. Prod overlays tighten:

- `caretaker-agent.prod.json`: `{ "status": "retired" }` — the self-modifying
  maintainer is dev-only. `caretaker-agent.dev.json`:
  `{ "status": "active" }` for explicitness.
- `assistant.prod.json`: set the mutating tools to `requires_approval`:
  `file_write`, `create_agent`, `modify_agent`, `retire_agent`,
  `set_tool_policy`, `remove_tool_policy`, `set_participant_middleware`,
  `set_participant_groups`, `set_participant_contacts`, `set_approval_authority`,
  `save_provider`, `delete_provider`, `save_routing`, `set_credential`,
  `mcp__collective__skill_write`, `mcp__collective__update_agent`. Reads stay
  `auto`. `assistant.dev.json` sets the same tools to `auto` for explicitness.
- `coding.prod.json`: `file_write` → `requires_approval`; the process family
  (`execute_command`, `start_process`, `read_process_output`, `write_process_input`,
  `stop_process`, `delete_process`) stays `auto`. `coding.dev.json` sets
  `file_write` to `auto` for explicitness.
- Other roster participants are shared with no patches.

`execute_command` can still write files in prod. This is an accepted residual
risk until Legion gains path-scoped tool policy.

### 11.5 Provisioning and deploy

- `scripts/provision-workspace.sh` already copies every file under
  `config/workspace`, so env configs and patches seed automatically. Add docs.
- `deploy/docker-compose.yml` is parameterized:

  ```yaml
  services:
    legion:
      container_name: ${LEGION_CONTAINER_NAME:-legion-collective}
      environment:
        - HOST=0.0.0.0
        - LEGION_WORKSPACE=/workspace
        - LEGION_ENV=${LEGION_ENV:-}
      ports:
        - '${LEGION_HOST_PORT:-3000}:3000'
      env_file: ${LEGION_ENV_FILE:-/opt/data/secrets/legion-collective.env}
      volumes:
        - ${LEGION_WORKSPACE_HOST:-/home/chris/workspace}:/workspace
  ```

  The current mount (`/home/chris/hermes-next-workspace`) is stale relative to
  the running container (`/home/chris/workspace`); parameterization fixes that.
  The connector, MCP, service, and provider bind mounts are unchanged.

- Add `deploy/.env.example` with two profiles:
  - dev: `LEGION_ENV=dev`, `LEGION_HOST_PORT=3001`,
    `LEGION_WORKSPACE_HOST=/home/chris/legion-dev-workspace`,
    `LEGION_ENV_FILE=/opt/data/secrets/legion-dev.env`,
    `LEGION_CONTAINER_NAME=legion-collective-dev`.
  - prod: `LEGION_ENV=prod`, `LEGION_HOST_PORT=3000`,
    `LEGION_WORKSPACE_HOST=/home/chris/workspace`,
    `LEGION_ENV_FILE=/opt/data/secrets/legion-collective.env`,
    `LEGION_CONTAINER_NAME=legion-collective`.
- A dev deployment needs its own workspace directory, secrets file (bot tokens,
  `LEGION_SECRETS_KEY`, provider keys), and host port.

### 11.6 Live seed

The thread seeds the env files into the live workspace
(`/home/chris/workspace`) via `provision-workspace.sh`. Because the live base
participant files are not overwritten and `LEGION_ENV` is unset, behavior is
unchanged. The operator adds `environments` to the live
`.legion/config.json` and restarts with `LEGION_ENV=prod` when ready.

## 12. Error handling

Startup fails with a clear, actionable error for:

- invalid `LEGION_ENV` label (format/reserved);
- `LEGION_ENV` not in the allow-list (message lists allowed values);
- malformed `.legion/config.<env>.json` (path + parse/type error);
- malformed participant patch (path + error);
- invalid effective participant (paths + validation errors);
- duplicate names in `connectors`/`mcpServers` after merging.

Tool calls return structured errors (existing `ToolResult` shape) for:

- invalid/unknown target environment;
- base update of an env-only participant;
- create conflict (id exists in base or any env patch);
- missing participant for an env-targeted modify/retire.

## 13. Compatibility and rollout

### 13.1 Unset environment

No env files are read, no contexts change values (`environment: null`), and the
existing test suite must pass unchanged. A regression test starts a workspace
with env files present but `LEGION_ENV` unset and asserts base behavior.

### 13.2 Existing signatures

- `Collective.load(storage)` remains valid; the options argument is optional.
- `Collective.update/add/retire` keep their existing signatures; the options
  argument is optional.
- `ToolContext.environment` is optional (`string | null | undefined`) so
  existing tool/test contexts compile.

### 13.3 Persisted state

Conversations, credentials, services, and connector state are untouched.
Participant files remain JSON at the same paths; env patches are additive.

### 13.4 Accepted risk

`execute_command` and the process family stay `auto` in prod so `coding` can run
tests and builds without an approval round-trip. They can still write files.
Path-scoped tool policy is the long-term fix.

## 14. Testing

Unit:

- environment label validation (format, reserved `local`, length);
- allow-list membership and absence;
- config precedence (base → env → local) and routing precedence;
- name-keyed merge for `connectors`/`mcpServers`, including `enabled: false`;
- participant merge table (field replace, tools merge, `null` removal,
  `status`, arrays, env-only, middleware revision);
- file partitioning (base vs env patch; ignored shapes);
- `Collective` effective reads and base/env writes;
- each env-targeted management tool (base vs env; partial patch contents);
- MCP `update_agent` base vs env, protected/forbidden/gated rules.

Integration:

- `LegionProcess.start` with `LEGION_ENV` set: merged config, effective
  participants, `environment` in contexts, `process:ready`, health, auth/me;
- unset `LEGION_ENV` with overlay files present: no behavior change;
- web shell badge for a non-null environment and absence for null.

Deployment:

- provisioning seeds env files without overwriting base;
- compose parameterization renders dev/prod profiles;
- docs example for Teams dev/prod identities and secrets.

## 15. Decisions recorded

| Decision             | Choice                                                  |
| -------------------- | ------------------------------------------------------- |
| Layer                | Legion core                                             |
| Workspace isolation  | Operator/deployment concern; Legion only changes config |
| Selection            | `LEGION_ENV`; unset = no environment                    |
| Overlay layout       | `config.<env>.json` + `<id>.<env>.json`                 |
| Participant merge    | Field merge, tools map merge, `null` removal            |
| Config precedence    | base → env → local                                      |
| Env validation       | Optional allow-list; fail closed when present           |
| Label exposure       | Core contexts, health/events, web badge                 |
| Overlay scope        | Config + participants only                              |
| Thread scope         | Core + collective deployment                            |
| Spec location        | `legion/docs/superpowers/specs/`                        |
| Thread setup         | Legion worktree; collective edited in place             |
| Envs                 | `dev`, `prod`                                           |
| Roster delta         | caretaker-agent dev-only; prod approval-gates mutations |
| Prod posture         | Approval-gated mutations; shell stays auto              |
| Cross-env writes     | Any valid label; tool policy is the permission          |
| Default write target | Base when `environment` omitted                         |
| MCP `update_agent`   | Optional `environment`                                  |
| Env routing          | Supported; system → env → local                         |
| Array merge          | `connectors`/`mcpServers` by name                       |
| Live application     | Repo + deploy docs; inert live seed                     |
| Template refresh     | Refresh from live operational roster                    |
