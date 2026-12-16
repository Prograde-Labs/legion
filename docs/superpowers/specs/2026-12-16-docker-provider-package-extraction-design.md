# Docker Workspace Provider Package Extraction — Design

Date: 2026-12-16
Status: Approved

## 1. Goal

Extract the Docker workspace provider into an optional workspace package so Legion
core and the default runtime distribution do not carry the Docker implementation or
its dependencies unless a deployment opts in.

The existing Docker provider behavior, definition config schema, provider state,
process backend behavior, and Web UI form remain unchanged. The extraction changes
package ownership, provider registration, and distribution packaging.

## 2. Non-goals

- Do not move Docker-specific definition config types out of
  `@legion-collective/types`.
- Do not change the Docker fields in the Web UI form or introduce a generic
  provider-schema/UI extension system.
- Do not rewrite the tested Docker client or replace `dockerode`.
- Do not publish a separate Docker-enabled image flavor in this pass. Opt-in
  deployments supply the provider module via a workspace-installed package,
  mounted path, or custom image.

## 3. Package boundary

Create a workspace package at `packages/workspace-provider-docker` named
`@legion-collective/workspace-provider-docker`.

- Move `packages/core/src/workspace/providers/docker/**` implementation, tests,
  options parsing, integration test, and fake test-support client into the new
  package under `src/`, changing import paths to use the public core/types package
  surfaces.
- Docker dependencies move with it:
  - `dependencies`: `@legion-collective/core`, `@legion-collective/types`,
    `dockerode`, `tar-stream`.
  - `devDependencies`: `@types/dockerode`, `@types/tar-stream` (plus existing
    package/workspace tooling conventions).
- Export a named provider factory `createProvider(context)` from the package entry
  point. It validates Docker provider options via `resolveDockerProviderOptions`,
  creates a `DockerodeDockerClient` factory from the resolved options, and returns a
  `DockerWorkspaceProvider` wired to `context.processManager`.
- Export the provider class and options types for direct tests and package
  consumers.
- Core exposes the public provider-SDK surface required by external providers:
  - `WorkspaceProviderModuleContext` containing `name`, `kind`, `options`,
    `collectiveRoot`, `processManager`, and optional `eventBus`;
  - `WorkspaceProviderFactory` accepting that context and returning
    `WorkspaceProvider | Promise<WorkspaceProvider>`;
  - needed shared exports: `ProcessBackend` types, workspace error classes, and
    `withKeyedLock`.
- Core must not import or depend on the Docker provider package, `dockerode`, or
  `tar-stream`.

## 4. Provider configuration and loader

Provider configuration gains an explicit module reference:

```json
{
  "workspaceProviders": [
    {
      "name": "docker",
      "kind": "docker",
      "module": "@legion-collective/workspace-provider-docker",
      "options": {
        "socketPath": "/var/run/docker.sock"
      }
    }
  ]
}
```

Core adds an external-provider loader used by `createWorkspaceRegistry`:

- Built-in `local` and `memory` handling is unchanged.
- Disabled entries and reserved-name behavior remain unchanged.
- Every other enabled provider (including `docker`) must provide a non-empty
  `module` string. Missing `module` fails registry creation with a
  `WorkspaceValidationError` naming the provider.
- Module resolution:
  1. absolute path → file URL;
  2. relative path → resolved from `collectiveRoot`;
  3. bare package specifier → resolve from the workspace root first (workspace
     add-on installation), then from Legion's own installation context (package
     installed alongside Legion or baked into a custom image).
- Dynamically import the module and require a named `createProvider` function.
  Accept both synchronous and asynchronous factories.
- Call the factory with the provider context, then validate the returned value is a
  usable `WorkspaceProvider` whose `name` and `kind` match the configured entry
  before registering it.
- Any resolution, import, export, factory, option-validation, or shape failure fails
  registry creation immediately; unlike connector loading there is no log-and-skip.
  Throw `WorkspaceValidationError` identifying the provider name and module,
  preserving the original error as `cause` and keeping its message visible.

## 5. Distribution and build changes

- Add `packages/workspace-provider-docker` to root `workspaces` and add its
  TypeScript project reference to root `tsconfig.json`; update `package-lock.json`.
- Root tests automatically include the package because the Vitest pattern covers
  `packages/**/src/**/*.test.ts` and integration tests.
- Remove Docker imports/exports from core's workspace barrel and registry.
- Dockerfile:
  - build stage continues to install full workspace dependencies and build all
    packages, including the Docker provider, so CI/build checks cover it;
  - production dependency install is scoped so the default runtime image excludes
    the Docker provider package, its compiled output, and its transitive
    dependencies;
  - runtime stage copies only needed `types`/`core`/`runtime`/`web` outputs;
  - configuring the Docker provider in the default image fails with the loader's
    clear module-not-found error.
- README:
  - update the Docker provider config example to include `module`;
  - document that the default image omits the optional Docker provider package and
    that opt-in deployments supply the module separately.
- `docs/testing.md`: update the Docker integration test path and command to the
  new package.
- Leave prior Docker design/implementation plan documents untouched as historical
  records.

## 6. Testing and verification

- Move all existing Docker provider tests with the package, updating only imports
  and registration setup where needed.
- Add package tests for:
  - `createProvider` constructing a provider with validated options;
  - invalid options raising `WorkspaceValidationError`;
  - context wiring of `name`, `options`, and `processManager`.
- Add core loader/registry tests with temporary module fixtures covering:
  - missing `module`, unresolvable modules, missing/non-function `createProvider`;
  - sync and async factories;
  - factory throws and invalid provider shape;
  - provider `name`/`kind` mismatch;
  - absolute, relative, and package-specifier resolution;
  - disabled entries skipped;
  - built-ins and reserved names unaffected;
  - provider/module attribution and preserved `cause` in errors.
- Update the opt-in Docker integration test to register through the external-module
  loading path while retaining `LEGION_DOCKER_INTEGRATION=1` behavior.
- Required verification:
  - `npm run format:check`
  - `npm run typecheck`
  - `npm test`
  - `npm run test --workspace=packages/web`
  - `npm run build --workspace=packages/web`
  - Docker image build check confirming the default runtime image starts and does
    not contain the Docker provider or `dockerode`.
- Deployment check: update the locally running Teams test instance config with the
  required `module` field, restart it on the new build, and smoke-test health plus
  Docker workspace create/exec/delete.
