# Docker Workspace Provider — Design

**Date:** 2026-12-16
**Status:** Draft
**Thread:** `threads/2026-12-16-docker-workspace-provider/legion` (`feat/docker-workspace-provider`)
**Parent spec:** [`2026-12-11-workspace-abstraction-design.md`](2026-12-11-workspace-abstraction-design.md)

---

## 1. Problem

The workspace abstraction defines a provider interface and ships `local` and `memory`
providers. Its Phase 2 calls for built-in SSH and Docker providers. Docker remains a
place-holder: there is no `docker` provider kind, no container lifecycle implementation,
no container filesystem/exec session, and no way to run workspace processes inside a
container while keeping Legion's process tools, ACLs, and storage behavior.

This spec defines the built-in Docker workspace provider for Linux containers v1. It
uses the local Docker Engine API over a Unix socket, supports configurable named
volumes and host bind mounts, defaults to no networking, and lets definitions opt into
Docker-supported networking and privileges without hard-coded prohibitions.

## 2. Goals

- Add a built-in `docker` provider kind that realizes workspace definitions as Docker
  containers with create/destroy/start/stop lifecycle and persisted reconnect state.
- Support shared configuration and per-provider overrides (`spec` + Docker `config`).
- Support provider-managed named volumes, explicit shared named volumes, host bind
  mounts under an operator allowlist, and read-only mounts in any combination.
- Support configurable pull policy for existing images; do not build images.
- Default to network `none`, non-privileged containers, and no host mounts. Allow
  definitions to opt into Docker-supported networking, privileges, devices, namespaces,
  ports, and other HostConfig options.
- Provide workspace-relative filesystem operations, including revision-safe writes.
- Integrate long-running processes, TTY input/output, and PTY resize with Legion's
  existing `ProcessManager` records, logs, and process tools.
- Preserve ACLs, tool policies, approvals, hidden-as-absent resolution, and event
  semantics.
- Keep provider-specific configuration validated at definition save where possible and
  again at instance creation/start.
- Add basic Web UI fields for Docker definitions while keeping advanced settings in the
  existing Advanced JSON editor.

## 3. Non-goals

- Windows containers in v1. The provider keeps endpoint, path, shell, and process
  behavior behind boundaries so a Windows adapter can be specified later.
- Remote Docker over TCP/TLS; rootless/Podman-specific behavior; Docker-in-Docker.
- Building images from Dockerfiles.
- Private registry authentication (public images or pre-pulled local images only).
- Creating or managing Docker networks; definitions attach to existing networks.
- Snapshots/restore, file transfer between workspaces, backup, or migration tooling.
- Secret-manager integration; `spec.env` remains plaintext definition data.
- A Web UI for `workspaceProviders` configuration.
- Disk quotas beyond Docker's own storage options.
- Reattaching long-running processes after Legion restarts.

## 4. Provider Registration and Options

Docker providers are registered only when declared under `workspaceProviders` in
`.legion/config.json`. There is no implicit Docker provider on startup.

```ts
interface DockerWorkspaceProviderOptions {
  /** Local Docker Unix socket. Defaults to DOCKER_HOST when unix://, else /var/run/docker.sock. */
  socketPath?: string;
  /** Host bind mounts are allowed only beneath these daemon-host roots. Omitted/[] disables binds. */
  allowedMountRoots?: string[];
}
```

```json
{
  "workspaceProviders": [
    {
      "name": "docker",
      "kind": "docker",
      "options": {
        "socketPath": "/var/run/docker.sock",
        "allowedMountRoots": ["/srv/legion-workspaces"]
      }
    }
  ]
}
```

Rules:

- `socketPath` must be an absolute Unix socket path. If omitted, `DOCKER_HOST` is used
  when it is a `unix://` URL; otherwise `/var/run/docker.sock`. `tcp://`, TLS, ssh://,
  and other remote schemes are rejected in v1.
- `allowedMountRoots` entries must be absolute paths. They are normalized; a bind
  source must equal or be beneath one of them. Omitted or `[]` disables host bind
  mounts. `/` permits any host path.
- When Legion runs on the Docker host, the provider resolves the canonical path of the
  nearest existing ancestor of a bind source plus the remaining normalized segments and
  checks it against canonical allowlist roots, so missing directories cannot be used to
  bypass the allowlist. When Legion runs in a container with only the Docker socket
  mounted, bind sources refer to daemon-host paths and cannot be dereferenced locally;
  validation is lexical in that deployment and the operator accepts that daemon-side
  symlink behavior is outside the provider's control. This limitation is documented.
- Provider registration is lazy about connectivity: an unreachable daemon does not
  prevent definitions from loading. Operations that need the daemon fail with a
  structured provider-unavailable error.
- Provider names are chosen by the operator. `local` and `memory` remain the reserved
  names from the workspace abstraction; `docker` is not reserved and does not conflict
  with multiple configured Docker providers.

## 5. Definition Configuration

Shared fields stay in `WorkspaceSpec`; Docker-specific fields live in
`providers.<provider-name>.config`. `providers.<name>.spec` continues to override common
`spec` fields as defined by the workspace abstraction.

```ts
interface DockerWorkspaceConfig {
  /** Container workspace root. Default "/workspace"; must be absolute and not "/". */
  workspacePath?: string;
  /** Image pull policy applied at instance create. Default "missing". */
  pullPolicy?: 'never' | 'missing' | 'always';
  /** Mounts in order. Omitted = one managed volume at workspacePath; [] = rootfs only. */
  mounts?: DockerMount[];
  /** Shell used for setup, shell:true exec, and POSIX helper scripts. */
  shell?: DockerShellConfig;
  /** Networking profile. Default { mode: "none" }. */
  network?: DockerNetworkConfig;
  /** Container user (name/uid[:group/gid]). Defaults to image user. */
  user?: string;
  /** Container entrypoint override. When neither entrypoint nor command is set, image entrypoint is cleared for keep-alive. */
  entrypoint?: string[];
  /** Container command override. When neither entrypoint nor command is set, a POSIX keep-alive loop is used. */
  command?: string[];
  /** Extra labels; provider-owned legion.workspace.* labels always win. */
  labels?: Record<string, string>;
  /** HostConfig controls; all defaults are safe unless a definition opts in. */
  privileged?: boolean;
  capAdd?: string[];
  capDrop?: string[];
  securityOpt?: string[];
  devices?: DockerDevice[];
  readOnlyRootfs?: boolean;
  pidMode?: string;
  ipcMode?: string;
  utsMode?: string;
  usernsMode?: string;
  shmSize?: number;
  runtime?: string;
  init?: boolean;
  stopTimeout?: number;
  stopSignal?: string;
  /** Setup command timeout in milliseconds. Default 600000. */
  setupTimeoutMs?: number;
  /** Escape hatch: additional Docker HostConfig keys not owned by the provider. */
  hostConfig?: Record<string, unknown>;
}

interface DockerShellConfig {
  /** Default "/bin/sh". Must be present and executable in the image. */
  program?: string;
  /** Default ["-c"]. */
  args?: string[];
}

interface DockerDevice {
  source: string;
  target?: string;
  /** Default "rwm". */
  permissions?: string;
}
```

```json
{
  "id": "dev",
  "name": "Dev container",
  "lifecycle": "ephemeral",
  "spec": {
    "image": "node:22-slim",
    "root": "app",
    "setup": ["npm ci"],
    "env": { "NODE_ENV": "development" },
    "resources": { "cpu": 2, "memoryMb": 2048 }
  },
  "providers": {
    "docker": {
      "config": {
        "workspacePath": "/workspace",
        "pullPolicy": "missing",
        "shell": { "program": "/bin/bash", "args": ["-c"] },
        "network": { "mode": "none" },
        "mounts": [
          {
            "type": "bind",
            "source": "/srv/legion-workspaces/project",
            "target": "/workspace"
          },
          { "type": "volume", "name": "npm-cache", "target": "/home/node/.npm" },
          {
            "type": "bind",
            "source": "/srv/legion-workspaces/reference",
            "target": "/reference",
            "readOnly": true
          }
        ]
      }
    }
  },
  "defaultProvider": "docker"
}
```

### 5.1 Shared spec mapping

- `spec.image` is required after merging `providers.<name>.spec` over `spec`; it may
  be overridden per provider. Empty/whitespace-only image names are rejected.
- `workspacePath` defaults to `/workspace` and must be an absolute container path other
  than `/`.
- `spec.root` remains the default exec working directory relative to `workspacePath`.
  It must be relative and must not contain `..` segments that escape `workspacePath`; it
  is not used for filesystem containment root; `workspacePath` is the root namespace.
- `spec.setup` is an ordered list of shell command strings run once per instance on first
  successful start, using the configured shell, `spec.env`, and cwd `workspacePath`.
  Non-zero exit stops the container and fails the start. Each command is bounded by
  `setupTimeoutMs`.
- `spec.env` is passed as container environment variables and also to setup/exec
  environments. Values are plaintext in the definition JSON.
- `spec.resources.cpu` maps to `HostConfig.NanoCpus` (`cpu * 1e9`, rounded); must be a
  positive finite number. `spec.resources.memoryMb` maps to `HostConfig.Memory`
  (`memoryMb * 1024 * 1024`); must be a positive integer. `diskMb` is accepted for
  portability but not enforced by the provider; definitions may set
  `hostConfig.StorageOpt` where the daemon/storage driver supports it.

### 5.2 Mounts

```ts
type DockerMount =
  | { type: 'bind'; source: string; target: string; readOnly?: boolean }
  | { type: 'volume'; name?: string; target: string; readOnly?: boolean };
```

- `target` is an absolute container path, normalized and not `/`; mount targets must be
  unique. Nested/overlapping targets follow Docker's mount ordering.
- `type: "bind"`: `source` is an absolute daemon-host path under
  `allowedMountRoots`. Docker daemon behavior creates missing host directories; the
  provider does not create host paths. `readOnly` defaults to `false`.
- `type: "volume"` with no `name`: the provider creates an instance-owned named volume
  (unique per provider key and mount index), mounts it, stores its name in provider
  state, and deletes it on destroy.
- `type: "volume"` with an explicit `name`: the name must be a valid Docker volume name
  (`[A-Za-z0-9][A-Za-z0-9_.-]*`) and must not use the provider-owned `legion-ws-`
  prefix. The provider ensures the volume exists (creating it if absent) but treats it as
  shared/external and never deletes it on instance destroy.
- `mounts` omitted: the provider injects one managed named volume at `workspacePath`
  (read-write). This gives every default workspace durable instance-scoped storage.
- `mounts: []`: no mounts; files live only in the container writable layer.
- Read-only applies to both bind and volume mounts. If `workspacePath` is mounted
  read-only, setup and file writes fail inside the container as Docker enforces.
- `tmpfs` and other mount forms can be supplied through `hostConfig.Tmpfs` when needed;
  they are not part of the mount schema.

### 5.3 Shell

- `shell.program` defaults to `/bin/sh`; `shell.args` defaults to `["-c"]`. Invocation
  is `program + args + [commandString]`.
- Linux v1 requires a POSIX-compatible shell for setup, shell-mode exec, the default
  keep-alive loop, and filesystem helper scripts. Examples: `sh`, `bash`, `dash`, `zsh`.
- At first start the provider probes the configured shell with a trivial command and
  verifies the POSIX utilities needed by the implementation (for example `mkdir`, `mv`,
  `rm`, and shell builtins used for containment). Missing shell/utilities fails start
  with a message naming what is missing and how to override `shell`.
- `command`/`entrypoint` can be supplied for images with unusual startup requirements.
  When neither is configured, the provider clears the image ENTRYPOINT and sets a
  keep-alive CMD using the configured POSIX shell. When either field is supplied, both
  are passed as standard Docker overrides: the supplied field replaces the image value,
  and the omitted field inherits the image default; the definition author is responsible
  for keeping the container running. For `shell:false` exec, the provider runs the
  executable and args directly through Docker exec and does not use the shell.
- Non-POSIX Linux shells and Windows shells are a future shell-adapter extension.

### 5.4 Networking

```ts
type DockerNetworkMode = 'none' | 'bridge' | 'host' | `container:${string}` | 'custom';

interface DockerNetworkConfig {
  /** Default "none". */
  mode?: DockerNetworkMode;
  /** Required when mode is "custom"; first entry is primary. */
  networks?: DockerNetworkAttachment[];
  hostname?: string;
  domainname?: string;
  dns?: string[];
  dnsSearch?: string[];
  dnsOptions?: string[];
  extraHosts?: string[];
  /** Default-bridge MAC address (use per-network macAddress for custom). */
  macAddress?: string;
  ports?: DockerPortBinding[];
  publishAllPorts?: boolean;
}

interface DockerNetworkAttachment {
  name: string;
  aliases?: string[];
  ipv4Address?: string;
  ipv6Address?: string;
  linkLocalIps?: string[];
  macAddress?: string;
  links?: string[];
  driverOpts?: Record<string, string>;
}

interface DockerPortBinding {
  containerPort: number; // 1..65535
  protocol?: 'tcp' | 'udp' | 'sctp'; // default tcp
  hostIp?: string;
  hostPort?: number; // 1..65535; omitted uses Docker-assigned port
}
```

Mode-specific applicability:

| Mode                     | Wiring                                                                                                                                                                                            | Allowed companion settings                                                                                                                                                                                                                                                          |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `none` (default)         | `HostConfig.NetworkMode = "none"`                                                                                                                                                                 | Only loopback exists in the container. Reject `networks`, `dns*`, `hostname`/`domainname`, `extraHosts`, `macAddress`, `ports`, and `publishAllPorts`.                                                                                                                              |
| `bridge`                 | Default Docker bridge                                                                                                                                                                             | `hostname`, `domainname`, `dns`, `dnsSearch`, `dnsOptions`, `extraHosts`, `macAddress`, `ports`, `publishAllPorts`. Reject `networks` entries and network aliases; default-bridge DNS is a copy of the host resolver, not Docker embedded DNS.                                      |
| `host`                   | `HostConfig.NetworkMode = "host"`                                                                                                                                                                 | Shares the host network namespace. Reject `networks`, DNS options, `extraHosts`, `macAddress`, `ports`, and `publishAllPorts`. Port publishing is rejected rather than silently ignored. `hostname`/`domainname` are rejected when `utsMode` is `host`; otherwise they are allowed. |
| `container:<name-or-id>` | Shares the target container's network stack                                                                                                                                                       | Reject `networks`, aliases, static IPs, MAC address, `hostname`/`domainname`, DNS options, `extraHosts`, `ports`, and `publishAllPorts`, matching Docker's unsupported-option list.                                                                                                 |
| `custom`                 | One or more existing user-defined Docker networks. `HostConfig.NetworkMode` is set to the first network's name; all entries (including the first) are sent in `NetworkingConfig.EndpointsConfig`. | Per-network `aliases`, `ipv4Address`, `ipv6Address`, `linkLocalIps`, `macAddress`, `links`, and `driverOpts`; container-level `hostname`, `domainname`, DNS options, `extraHosts`, `ports`, and `publishAllPorts`. The daemon enforces driver-specific limits.                      |

Additional networking rules:

- `custom` requires a non-empty `networks` array; any other mode must omit `networks`.
  A network target must already exist on the daemon; the provider does not create or
  remove networks. Network names must be non-empty; duplicate names and duplicate
  static addresses are rejected.
- Aliases and static IP/MAC/link-local settings are only valid on `custom` network
  entries. `links` is legacy Docker linking and is passed only in endpoint settings.
- `ports`/`publishAllPorts` are valid only for `bridge` and `custom`. Each port entry
  is validated (`containerPort`/`hostPort` integers 1..65535, protocol `tcp|udp|sctp`,
  non-empty `hostIp` when present). Exposed ports and bindings are built from this list;
  duplicate exact `{containerPort, protocol, hostIp, hostPort}` entries and colliding
  host bindings are rejected.
- On `bridge` and `custom`, `ports` maps each container port into `ExposedPorts` and
  `HostConfig.PortBindings`; omitted `hostPort` asks Docker for an ephemeral port.
- Omitting `hostIp` publishes on Docker's default of all host interfaces (`0.0.0.0`
  and IPv6 equivalents where applicable). Loopback-only publishing requires explicit
  `127.0.0.1` or `::1`. The spec documents this security consequence.
- Network names, aliases, addresses, MACs, ports, and mode/field compatibility are
  validated at definition save when the provider is registered and revalidated at
  instance create. Daemon validation remains authoritative for network existence and
  driver-specific support.
- `network` fields are applied after `hostConfig`; `NetworkMode`, `NetworkingConfig`,
  and networking HostConfig keys are provider-owned and cannot be supplied through
  `hostConfig`.

### 5.5 Privileges and advanced Docker options

- Defaults: `privileged: false`, no added capabilities/devices, no host PID/IPC/UTS
  namespaces, writable root filesystem, image user, no network.
- Nothing is hard-coded off: definitions may opt into Docker-supported `privileged`,
  `capAdd`/`capDrop`, `securityOpt`, `devices` (including CDI strings Docker accepts),
  `pidMode`, `ipcMode`, `utsMode`, `usernsMode`, `readOnlyRootfs`, `shmSize`, `runtime`,
  `init`, `stopTimeout`, `stopSignal`, `labels`, `command`, `entrypoint`, and `user`.
- `devices[].source` is a non-empty string (host device path or CDI device reference);
  `permissions` defaults to `rwm` and must contain only `r`, `w`, `m` without duplicates.
- Precedence for Docker HostConfig values is: provider safe defaults, then
  `hostConfig`, then explicitly supplied structured config fields (which overwrite
  their corresponding keys). A structured field left unset does not overwrite a
  `hostConfig` value. Provider-owned/invariant keys are rejected in `hostConfig` with a
  validation error rather than silently ignored: `AutoRemove`, `Mounts`, `Binds`,
  `VolumesFrom`, `NetworkMode`, `PortBindings`, `PublishAllPorts`, `Dns`, `DnsOptions`,
  `DnsSearch`, `ExtraHosts`, and `Links`.
- Provider labels (`legion.workspace.*`) are reserved; user labels cannot override them.
- Container creation always sets auto-remove false and uses restart policy `no` by
  default, so stop/start preserves the container and Legion remains the lifecycle owner.
- Definition managers can already choose host paths for local workspaces; the same tool
  policy gates Docker definition management. Docker socket access is host-root
  equivalent, so the trust boundary is documented.

### 5.6 Validation

- Generic definition validation remains in `WorkspaceDefinitionStore`.
- Add an optional provider hook to `WorkspaceProvider`:

  ```ts
  validateDefinition?(definition: WorkspaceDefinition, providerName: string): void;
  ```

  `WorkspaceRegistry` calls it when the provider for the override key is registered.
  Unregistered providers leave definitions portable and unvalidated for that provider.

- Docker validation checks image, `workspacePath`, mount shape/uniqueness/name format,
  shell shape, network mode/companion compatibility, port ranges, pull policy, user,
  devices, resource values, `stopTimeout`, `setupTimeoutMs`, and reserved `hostConfig`
  keys. Bind allowlist, canonical-path, and existence checks run at instance create or
  first start, because allowlist configuration may change after definition save.
- Validation errors use `WorkspaceValidationError` unless the provider/daemon reports a
  capability or runtime failure.

## 6. Architecture and Components

- `packages/core/src/workspace/providers/DockerWorkspaceProvider.ts` — provider
  lifecycle, provider/definition validation, `providerState` management, container
  labels, image pull policy, volumes, setup, reconcile.
- `DockerWorkspaceFs` — workspace-relative filesystem session using Docker archive API
  and configured shell helpers, revision/conditional-write support.
- `DockerWorkspaceExec` — exec/process adapter using Docker exec and `ProcessManager`.
- `DockerClient` — thin interface over `dockerode`: version negotiation, container
  inspect/create/start/stop/remove, exec create/start/inspect/resize, archive
  head/get/put, image inspect/pull, volume inspect/create/remove. The provider takes a
  client/factory so unit tests inject a fake and integration tests use a real local
  daemon.
- Add `dockerode` (and its TypeScript types as needed) as a dependency of
  `packages/core`. No Docker CLI is required in the Legion runtime image.
- `createWorkspaceRegistry` registers a `DockerWorkspaceProvider` for each enabled
  `workspaceProviders` entry with `kind: "docker"`, passing options, `ProcessManager`,
  and a Docker client factory. Invalid provider options are rejected with diagnostics.
- `WorkspaceSession.rootPath` is `providerState.workspacePath`; `DockerWorkspaceFs`
  owns path containment inside that root. Session capabilities declare
  `fs: true, exec: true, interactive: true, tty: true`.
- Provider capabilities:

  ```ts
  {
    static: false,
    create: true,
    destroy: true,
    start: true,
    stop: true,
    fs: true,
    exec: true,
    processes: true,
    interactive: true,
    tty: true,
  }
  ```

### 6.1 Provider state and labels

At create, the provider generates a `providerKey` and stores it with the container ID,
container name, workspace path, managed volume names, and setup flag in
`instance.providerState`:

```ts
interface DockerProviderState {
  providerKey: string;
  containerId: string;
  containerName: string; // e.g. legion-ws-<providerKey>
  workspacePath: string;
  managedVolumes: string[]; // only provider-created volumes, removed on destroy
  setupComplete: boolean;
}
```

Container labels (provider-owned, cannot be overridden):

- `legion.workspace.managed=true`
- `legion.workspace.provider=<provider name>`
- `legion.workspace.definition=<definition id>`
- `legion.workspace.instance-key=<providerKey>`

The registry-assigned instance ID remains the Legion identity; `providerKey` links
Docker resources to the instance record. Explicit named volumes and bind sources are
not recorded as managed and are never removed by destroy.

## 7. Lifecycle

### 7.1 Create

1. Validate merged spec and Docker config, including allowlisted bind mounts and
   network companion rules.
2. Apply `pullPolicy` against the daemon image cache: `never` fails if absent,
   `missing` pulls only if absent, `always` pulls before every create. Pull progress and
   errors are surfaced; private-registry auth is not supported.
3. Create managed named volumes for unnamed volume mounts. Ensure explicit named volumes
   exist (creating if absent) without adding them to `managedVolumes`.
4. Create the container with provider labels, no auto-remove, restart policy `no`,
   working directory `workspacePath`, configured image/user/env/entrypoint/command,
   mounts, networking, resources, and HostConfig. If neither `entrypoint` nor `command`
   is supplied, clear the image ENTRYPOINT and set a POSIX keep-alive command through
   the configured shell. If either is supplied, apply standard Docker override
   semantics (supplied fields replace image values; omitted fields inherit image
   defaults).
5. Persist `providerState`; return a `ProviderInstanceRef` with state `stopped`.
   Containers are not started until `start`/auto-start.

Failure handling:

- If image pull or validation fails, no volumes or container are created.
- If container creation fails after managed volumes were created, remove those newly
  created volumes before returning the error.
- If the registry fails to save the new instance after provider create, the registry
  calls the provider's destroy path so the container and managed volumes are not
  orphaned.

### 7.2 Start and setup

1. Inspect the recorded container. If it is missing or belongs to another provider
   key/label set, fail with a clear error; do not silently recreate or adopt it.
2. Start the container. If it is already running, succeed idempotently.
3. The container was created with working directory `workspacePath`; confirm the
   workspace directory exists inside the running container. For custom `command`/
   `entrypoint` images, fail start clearly if the container exits before setup/probing.
4. On first start (`setupComplete` false), probe the configured shell and required POSIX
   utilities, then run each `spec.setup` command in order using the configured shell,
   `spec.env`, cwd `workspacePath`, and `setupTimeoutMs`. Non-zero exit or timeout stops
   the container and fails start. When there are no setup commands, still probe the
   shell/utilities before declaring the start successful.
5. Mark `setupComplete` true in provider state after successful setup. Setup runs once
   per instance; it is at-least-once across a crash between execution and state
   persistence, so setup commands should be idempotent.
6. After provider start resolves, the registry persists the updated provider state
   together with the `running` state.

Because default networking is `none`, setup commands requiring network access need a
definition with an explicit non-`none` network mode.

### 7.3 Stop

Stop the container with its configured stop timeout/signal. The container and all
volumes survive; in-container processes terminate. Starting later resumes the same
container without rerunning setup. The registry invalidates its cached session on state
changes.

### 7.4 Destroy

The existing registry guard rejects destroy while the workspace has active processes.
The provider force-removes the container, deletes only volumes in `managedVolumes`, and
leaves explicit named volumes, bind mounts, and their contents untouched. Destroy is
idempotent: if the container is already gone, managed volumes recorded in provider
state are still removed and success is returned.

### 7.5 Auto-start and idle teardown

Existing registry logic drives auto-start and ephemeral idle stop/destroy; the Docker
provider only implements the provider verbs. Persistent instances are never
auto-destroyed by the idle scheduler.

## 8. Sessions, Filesystem, and Processes

### 8.1 Filesystem

- All paths are workspace-relative against `workspacePath`; absolute paths are accepted
  only if contained within it. Containment is resolved inside the container: lexical
  normalization plus symlink resolution; a real target outside `workspacePath` is
  rejected. Symlinks staying inside the workspace are allowed.
- File bytes use Docker's archive API for read/write. `stat`/`list` use archive metadata.
  Rename/delete/mkdir and symlink containment use the configured shell and POSIX
  utilities. First-start probing verifies the shell and utilities.
- Operations mirror the local provider semantics: sorted directory listing, `write`
  creates missing parents and reports `created`, `delete` only removes files or empty
  directories, and errors are structured.
- `revision` returns a SHA-256 content revision; `conditionalWrite` re-reads and compares
  the revision under a per-path keyed lock in Legion, raising `WorkspaceConflictError` on
  mismatch. On match, it uploads to a temporary file in the same directory and renames
  it into place with the configured shell helper while holding the lock. The web editor
  can therefore use its guarded-editing path for Docker workspaces.
- No file operation accesses host paths directly; all bytes move through the Docker
  daemon/container boundary.

### 8.2 Process integration

`ProcessManager` is extended so a provider can supply an external live backend while
ProcessManager remains the owner of the process ID, `ProcessMeta`, output log, ring
buffer, events, and list/inspect/delete behavior.

Conceptual backend contract:

```ts
interface ProcessBackend {
  writeInput(data: string, eof?: boolean): Promise<void>;
  resize?(cols: number, rows: number): Promise<void> | void;
  stop(opts?: { signal?: 'SIGTERM' | 'SIGKILL'; graceMs?: number }): Promise<void>;
}
```

Backend startup reports output chunks (`stdout` / `stderr` / `combined`) and an exit
event into ProcessManager's normal record-writing path. Process metadata keeps the
existing `workspaceId` and records the in-container exec PID in `pid` for diagnostics
and best-effort cleanup.

- `execute_command` (`exec`): create a Docker exec with command/args (or configured
  shell when `shell: true`), working directory resolved inside the container, merged
  env, TTY/cols/rows; collect output and return the existing `WorkspaceExecResult`.
  Timeout sends SIGTERM to the in-container exec PID, waits a grace period, then sends
  SIGKILL.
- `start_process` (`start`): start a Docker exec with attached streams and register a
  backend. Return the normal `ProcessHandle` immediately. Output streams into the
  persisted process log; stdin writes go to the hijacked stream; TTY output is combined;
  PTY resize calls the Docker exec resize endpoint; stop signals the in-container exec
  PID via a short helper exec and escalates after `graceMs`.
- Shell-mode commands are run through the configured shell; direct commands use argv
  execution and do not require shell syntax.
- Live process handles are best-effort while Legion is running. They are not
  reattachable after a Legion restart; container stop terminates them. On graceful
  shutdown Legion stops live Docker backends. After an unclean crash, startup marks
  running process records `abandoned` via the existing reconciliation and the provider
  attempts best-effort cleanup of recorded container PIDs when it next opens the
  instance.
- Process history remains scoped by `workspaceId`; the existing archived-process access
  behavior for destroyed workspaces applies when Docker provider capabilities declare
  `processes: true`.

### 8.3 Reconciliation

On Legion startup the workspace registry loads Docker instances and calls `open()` for
instances recorded as `running`.

- Container `running` -> reconnect the session.
- Container `created`, `exited`, or `stopped` -> instance becomes `stopped`.
- Missing container -> `stopped` with an error recorded; a later start fails clearly
  until the instance is destroyed/recreated (no silent container recreation).
- Unsupported daemon states (`paused`, `restarting`, `dead`, `removing`) -> instance
  `error` with a descriptive message.
- Daemon unavailable or start failure -> instance `error`. To recover from transient
  Docker/daemon failures, extend the registry so `start` is allowed from `error` for
  start-capable providers and resets the state to `running` on success. Auto-start
  continues to apply to `stopped` instances; explicit `start` retries an `error`
  instance.
- Provider connection failures map to a structured provider-unavailable error distinct
  from validation/conflict/capability errors; raw daemon messages are preserved.

## 9. Authorization, Security, and Errors

- Existing definition `access`/`manage` ACLs, tool policies, conversation overrides,
  `defaultWorkspace`, legacy fallbacks, hidden-as-absent resolution, and approval
  rechecks apply unchanged. No implicit creator/operator rights are added.
- The workspace resolver stays the single ACL enforcement point. Docker provider
  validation/runtime errors do not become authorization errors.
- Definition management via tool policy remains the trust boundary for images, mounts,
  networking, and privileges. Docker socket access is host-root equivalent.
- Provider connection failures return a structured provider-unavailable error.
  Validation, conflict, forbidden, and capability failures use the existing workspace
  error hierarchy. Daemon error messages are included in diagnostics.
- `spec.env` is plaintext definition data; no secret-manager integration in v1. Port
  publishing defaults to all host interfaces unless `hostIp` is specified.
- No new workspace event names are required: registry lifecycle events and existing
  ProcessManager process events describe transitions. State is persisted before events
  are emitted.

## 10. Web UI Basics

- Extend `WorkspaceDefinitionForm.vue` for providers with `kind: "docker"`:
  - required image field;
  - workspace path (default `/workspace`);
  - pull policy selector (`never`/`missing`/`always`);
  - network mode selector (`none`, `bridge`, `host`, `custom`, `container:<name-or-id>`);
  - mounts editor rows: volume/bind type, volume name or bind source, target, read-only,
    add/remove row controls;
  - lifecycle selector continues to depend on provider create capability.
- Basic validation mirrors server rules (required image, absolute workspace path, valid
  mount targets/sources); server validation remains authoritative and its errors are
  shown.
- Privileged options, capabilities/devices/namespaces, detailed network companion
  settings, ports, shell configuration, command/entrypoint, and `hostConfig` stay in the
  existing Advanced JSON editor.
- Add Docker wording to the provider picker/description (`Docker container`). Provider
  registration (`workspaceProviders`) stays in `.legion/config.json`; no provider-config
  UI is added. No new routes or pages are needed.

## 11. Testing

### Unit tests (no Docker required)

Use a fake `DockerClient` and the provider-contract style:

- Definition/provider validation: image required, workspace path rules, mount shape,
  volume name format, duplicate targets, allowlist resolution, read-only mounts, shell
  config, pull policy, network mode/companion matrix, port validation, device
  permissions, reserved HostConfig keys, user/label rules, resource mapping.
- Lifecycle: create order (validate -> pull -> volumes -> container), pull policies,
  container cost/labels, rollback on partial failure, setup once/success/failure/timeout,
  stop/start idempotence, destroy idempotence, managed-volume deletion vs explicit-volume
  and bind preservation, providerState persistence.
- Reconciliation: running/created/exited/missing/unsupported container states, daemon
  unavailable, retry from error, no container recreation.
- Registry: provider validation hook, rollback when instance persistence fails, start
  from error, ACL/authorization unchanged, hidden-as-absent behavior.
- Filesystem adapter: path containment/symlink escapes, read/write/list/stat/rename/
  delete/mkdir semantics, revisions/conditional writes/conflicts, error mapping.
- Process adapter: output routing, stdin/EOF, TTY combined output, resize, stop signal
  escalation, timeout kill, `workspaceId` scoping, abandoned handles on restart.
- Web component tests: Docker form rendering/saving, mount rows, validation messages,
  Advanced JSON fidelity.

### Integration tests (opt-in, real local Docker daemon)

Enable with `LEGION_DOCKER_INTEGRATION=1`; skip cleanly when Docker is unavailable or
the fixture image cannot be obtained. Use a small fixture image configurable through
`LEGION_DOCKER_TEST_IMAGE` (default `debian:bookworm-slim`).

Cover:

- create/pull policy, start, setup, stop/start persistence, destroy and managed-volume
  cleanup, explicit named volume and bind mount preservation, read-only mounts;
- network modes `none`, `bridge`, `custom` (create a test network), validation/daemon
  errors for `host`/`container:` combinations where applicable, ports;
- filesystem CRUD, nested paths, symlink containment, revisions/conditional writes;
- one-shot exec, long-running process output/stdin/stop, TTY and resize;
- Legion/registry restart reconciliation and daemon-unavailable error paths.

### Required verification gate

- `npm run format:check`
- `npm run typecheck`
- `npm test`
- `npm run test --workspace=packages/web` for web changes
- Opt-in Docker integration suite when a daemon is available.

## 12. Compatibility and Shared Changes

- Local and in-memory provider behavior and existing tests remain unchanged.
- Docker definitions stay portable. If no provider with the referenced name is
  registered, definitions remain stored and instance creation fails with a clear error.
- Shared changes are limited to:
  - optional `validateDefinition` hook on `WorkspaceProvider`;
  - `ProcessManager` support for provider-supplied live process backends (record,
    output, stdin, resize, stop routing);
  - `WorkspaceRegistry` start-from-`error` recovery and provider rollback on
    instance-persistence failure;
  - Docker provider kind registration in `createWorkspaceRegistry`;
  - Web form validation/fields and provider wording.
- No changes to SQL schema or storage backends: instance provider state remains in the
  existing instance record's `providerState` JSON/opaque field and process metadata uses
  existing storage keys.

## 13. Decisions Recorded

| Decision            | Choice                                                                                                                                                                             |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Docker endpoint     | Local Unix socket; no TCP/TLS/remote in v1                                                                                                                                         |
| Container platform  | Linux v1; Windows behind future platform seam                                                                                                                                      |
| Workspace storage   | Configurable definition mounts: provider-managed volumes, explicit named volumes, allowlisted host binds, read-only; omitted mounts default to one managed volume at workspacePath |
| Bind-mount policy   | Provider `allowedMountRoots` allowlist; empty disables binds                                                                                                                       |
| Image supply        | Existing image reference plus pull policy; no Dockerfile builds or private registry auth                                                                                           |
| Process durability  | Live-session best effort; no reattach after Legion restart                                                                                                                         |
| Network default     | `none`; structured mode-aware network config; all Docker-supported modes available                                                                                                 |
| Privileges          | Safe defaults but no hard-coded bans; Docker capabilities/devices/namespaces/ports/hostConfig opt-ins allowed                                                                      |
| Shell               | Configurable POSIX-compatible shell on Linux (program + args)                                                                                                                      |
| Validation          | Provider validation hook at definition save when registered; allowlist/host checks at create                                                                                       |
| Transport/client    | Docker Engine API through `dockerode` behind a `DockerClient` boundary; no CLI dependency                                                                                          |
| Process integration | ProcessManager-owned records/logs with provider-supplied live backends                                                                                                             |
| Failure/recovery    | Reconciled startup, no silent container recreation, start retry from `error`, rollback on persistence failure                                                                      |
| UI scope            | Basic Docker definition fields/mount editor; advanced options via Advanced JSON; no provider-config UI                                                                             |
| Testing             | Fake-client unit suite + opt-in real-daemon integration suite + required existing gates                                                                                            |
