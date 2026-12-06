---
status: done
base: 5d66c07be286591034af62fc3995b52ea85a0807
rigor:
  tests: tdd
  review: code
  review_at: end
  rereview: always
  execution: inline
  triggers_fired: []
---

# Improve the Configuration interface

Bring the clarity and responsive navigation of Participants to Configuration so operators can find and edit settings quickly.

## Intent

- Give Configuration clear section names and short descriptions so operators know where to look. Keep the current section obvious on desktop and mobile.
- Make providers and model rules searchable. Group related form fields and keep the primary action easy to reach.
- Keep error, loading, empty, and read-only states distinct. A failed save should leave the editor open with its draft intact and the error near the action.
- Keep this pass in the web client. Preserve configuration tools, payloads, persisted settings, permission checks, and existing credential handling.

### Done when

- At desktop and phone widths, every available Configuration section can be reached with a keyboard, the selected section is identifiable, and the page does not scroll horizontally.
- Filtering an existing list does not change its contents or clear the current draft. Clearing the query restores the full list. Empty results explain how to recover.
- Operators can still complete the existing workflows, and save failures leave drafts available to retry.
- Run formatting, typecheck, root and web tests, and focused Configuration browser coverage. Check desktop and phone layouts against the running app.

## Open Questions

None for the proposed web-only scope.

## Unknowns

- [x] Where is Configuration navigation rendered, and how is section visibility decided?
  - The authenticated `/config` route renders a single `ConfigView` with Providers, System and Workspace model routing, and MCP sources stacked vertically. Mutating actions already check their respective tool grants. `packages/web/src/router/index.ts:29–44`; `packages/web/src/views/ConfigView.vue:11–14,131–298`; `packages/web/src/views/McpSourcesEditor.vue:15–18`.
- [x] What are the current editor workflows, credential handling, and test coverage?
  - Providers have a slide-over with masked credentials and a separate Codex sign-in flow; leaving an existing key blank keeps it. `packages/web/src/components/config/ProviderSlideOver.vue:128,238–266,438`; `packages/web/src/components/config/ProviderSlideOver.test.ts:344`.
  - Routing edits ordered provider lists and saves each scope separately. MCP source editing submits the full list, confirms commands, and requires restart. `packages/web/src/components/config/RoutingEditor.vue:78–98`; `packages/web/src/views/McpSourcesEditor.vue:68–118`. Existing coverage: `packages/web/src/components/config/RoutingEditor.test.ts:17`; `packages/web/src/views/McpSourcesEditor.test.ts:59`; `packages/e2e/tests/config/providers.spec.ts:4`.
- [x] Which Participants patterns can Configuration reuse?
  - Directory/Live map and mobile Back are inline in `packages/web/src/views/ParticipantsView.vue:139–166,238–246`; the section navigation and action footer are in `packages/web/src/components/participants/ParticipantEditorLayout.vue:26–60`. Searchable model selection already uses the shared combobox in `packages/web/src/views/AgentEditor.vue:359–376`.

## Tasks

- [x] 1. Replace the stacked page with accessible Providers, Model routing, and MCP sources navigation. Use a side list on wide screens and compact navigation on phones. Keep each editor mounted across section changes so drafts survive.
  - Files: `packages/web/src/views/ConfigView.vue`, `packages/web/src/views/ConfigView.test.ts`.
  - Commits: `9f529ec`.
- [x] 2. Make the provider list searchable by name or type, with a mobile-friendly layout and distinct loading, empty, and no-match states. Keep existing edit, delete, and usage actions available.
  - Files: `packages/web/src/views/ConfigView.vue`, `packages/web/src/views/ConfigView.test.ts`.
  - Commits: `7638ded`.
- [x] 3. Group the provider form into connection, credentials or sign-in, and priority. Keep Save and Cancel visible while the form scrolls, and show save errors beside them.
  - Files: `packages/web/src/components/config/ProviderSlideOver.vue`, `packages/web/src/components/config/ProviderSlideOver.test.ts`.
  - Commits: `0b5892b`.
- [x] 4. Clarify System and Workspace scopes. Let operators filter model rules by model ID without changing the draft or the full save payload. Keep provider ordering and per-scope Save controls visible.
  - Files: `packages/web/src/views/ConfigView.vue`, `packages/web/src/views/ConfigView.test.ts`, `packages/web/src/components/config/RoutingEditor.vue`, `packages/web/src/components/config/RoutingEditor.test.ts`.
  - Commits: `56f2143`, `72bf4ec`, `236771f`.
- [x] 5. Make MCP source cards easier to scan with a name and transport label. Group transport-specific fields, keep Save reachable, and show the restart notice beside the save result.
  - Files: `packages/web/src/views/McpSourcesEditor.vue`, `packages/web/src/views/McpSourcesEditor.test.ts`.
  - Commits: `60aafef`, `6597242`.
- [x] 6. Exercise Configuration in Chromium at desktop and phone widths. Cover finding a provider, switching sections with an unsaved draft, and saving through the existing API.
  - Files: `packages/e2e/tests/config/providers.spec.ts`, `packages/e2e/tests/web-ui/config-mcp.spec.ts`.
  - Commits: `f55aaf1`, `fa15cba`.

## Log

- Scoped to web presentation and local interaction. New search and navigation behavior gets regression tests; configuration tool calls and their authorization remain on the existing paths.
- Task 1: 15 Configuration view tests passed; awaiting final review.
- Task 2: 16 Configuration view tests passed; awaiting final review.
- Task 3: 24 provider editor tests passed; awaiting final review.
- Task 4: 20 view and routing editor tests passed; awaiting final review.
- Task 5: 24 MCP and Configuration view tests passed; awaiting final review.
- Task 6: Chromium passed at 1280px and 390px against a freshly built web client.
- Review found a stale MCP browser test, missing provider-load feedback in Model routing, and an empty rule left visible after saving. Fixed all three; independent re-review passed with no findings.
- Typecheck, production web build, 1,637 root tests, and 440 web tests passed. Repository-wide formatting reports unrelated `.legion` JSON files.
- The full Chromium suite under an isolated home passed 39 tests, including all three Configuration tests. Seven baseline failures remain in legacy management tools, WebSocket events, logout, and the auth tool list.
