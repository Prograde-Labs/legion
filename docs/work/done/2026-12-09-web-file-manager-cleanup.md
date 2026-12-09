---
status: approved
base: 41c9daa58924ce3f9017b5274197026c06008355
rigor:
  tests: tdd
  review: code
  review_unit: phase
  design_review: skip
  rereview: on-nontrivial
  execution: inline
  triggers_fired: [consumed API contract]
---

# Workspace file manager cleanup

## Intent

- Remove the bloat and over-engineering identified in the 2026-12-09 review of
  `2026-12-07-web-file-manager.md` without changing approved behavior.
- Keep the guarded filesystem contract intact: enrollment, queue, staging,
  observations, generations, and fail-closed behavior must remain identical.
- Close the explicit design test gaps that are cheap to cover: moved open
  buffer, baseline staleness, same-path move no-op, delete clearing a buffer,
  unusual delete labels, hard-link refusal, empty-directory delete, directory
  rename, and Find on unsaved text.
- Reduce duplicate access refresh work between `AppShell` and `FilesView`.
- Resolve the operator grant ambiguity by granting the existing `file_edit`
  tool alongside the other native file tools, and document it.

## Non-goals

- No change to the guarded queue, staging, observation/journal, or authorization
  semantics.
- No new UI feature, no redesign of the explorer/editor.
- No change to legacy tool defaults outside the Files flow.
- No attempt to make external concurrent writers safe; the single-writer
  deployment contract remains.

## Design

1. **Module split.** Move the guarded engine out of `file-tools.ts` into
   `packages/core/src/tools/guarded-file-tools.ts`: observations, journal,
   staging, exact read, conditional/create writes, guarded listing, and the
   mkdir/rename/delete operations. `file-tools.ts` keeps the legacy helpers and
   the tool definitions, calling the engine functions. No behavior change.
2. **View split.** Move the scoped stylesheet to
   `packages/web/src/views/files-view.css` and the icon paths to
   `packages/web/src/views/files-icons.ts`. Keep the template and logic in
   `FilesView.vue`.
3. **Path helpers.** Move `parentPath`, `under`, and `displayFilePath` into
   `packages/web/src/composables/workspace-file-paths.ts`; update imports.
4. **Refresh deduplication.** `AppShell` skips its focus refresh while the
   Files route is active, because `FilesView` already verifies on focus. Token
   changes still refresh the shell nav.
5. **Conflict recovery.** A delete conflict refreshes the affected parent
   listing so the next confirmation captures a fresh token. `mutate` awaits an
   async failure hook.
6. **Small fixes.** `file_rename` reports `invalid_destination` for a folder
   moved into itself before checking destination collision. Tool descriptions
   document guarded modes. `useToolAccess.__resetForTests` invalidates in-flight
   refreshes.
7. **Tests.** Add the missing core and web tests listed in Intent.

## Tasks

### Phase 1: Module and view extraction

- [x] 1. Extract the guarded engine into `guarded-file-tools.ts`; keep
      `file-tools.ts` tool definitions and legacy helpers. Files:
      `packages/core/src/tools/guarded-file-tools.ts`,
      `packages/core/src/tools/file-tools.ts`.
- [x] 2. Move `FilesView` scoped CSS and icon paths into separate files. Files:
      `packages/web/src/views/FilesView.vue`,
      `packages/web/src/views/files-view.css`,
      `packages/web/src/views/files-icons.ts`.
- [x] 3. Move path/display helpers into
      `packages/web/src/composables/workspace-file-paths.ts`. Files:
      `packages/web/src/composables/useWorkspaceFiles.ts`,
      `packages/web/src/composables/workspace-file-paths.ts`,
      `packages/web/src/views/FilesView.vue`.

### Phase 2: Refresh and behavior fixes

- [x] 4. Skip the shell focus refresh on the Files route. Files:
      `packages/web/src/shell/AppShell.vue`.
- [x] 5. Refresh the parent listing after a delete conflict. Files:
      `packages/web/src/composables/useWorkspaceFiles.ts`.
- [x] 6. Fix `file_rename` self-descendant ordering, document guarded modes,
      and reset `useToolAccess` generation in tests. Files:
      `packages/core/src/tools/guarded-file-tools.ts`,
      `packages/core/src/tools/file-tools.ts`,
      `packages/web/src/composables/useToolAccess.ts`.
- [x] 7. Grant `file_edit` to the checked-in operator and update the README.
      Files: `.legion/collective/participants/operator.json`, `README.md`.
- [x] 8. Make the connector root-isolation assertion meaningful (outside
      sentinel). Files: `packages/runtime/src/server/WebConnector.test.ts`.

### Phase 3: Test gaps

- [x] 9. Core tests: hard-link read/mutation and non-actionable listing;
      empty-directory delete; directory rename subtree and self-descendant.
      Files: `packages/core/src/tools/file-tools.test.ts`.
- [x] 10. Web tests: moved open file/parent revision invalidation, baseline
      staleness, same-path move no-op, delete clearing a buffer, unusual delete
      labels, Find on unsaved text, and delete-current-directory navigation.
      Files: `packages/web/src/views/FilesView.test.ts`.

## Log

- 2026-12-09: User requested the cleanup after the review. Scope recorded;
  treated as approval to proceed. No behavior changes beyond the small fixes.

- 2026-12-09: Phase 1 extracted the guarded engine into `guarded-file-tools.ts`, moved the Files view stylesheet/icons, and moved the workspace path helpers. Core and web typechecks pass.
- 2026-12-09: Phase 2 skipped the duplicate shell focus refresh on `/files`, refreshed the parent after a delete conflict, reordered the self-descendant rename check, documented guarded modes, granted `file_edit`, reset the tool-access generation in tests, and strengthened the connector root-isolation assertion.
- 2026-12-09: Phase 3 added core hard-link, empty-directory delete, and directory-rename tests plus web moved-buffer, baseline-staleness, same-path no-op, delete-buffer, delete-conflict, current-directory, unsaved-Find, and label-escape tests. Full core/runtime suite: 1788 passed, 22 skipped. Web suite: 520 passed. Build, typecheck, and Prettier pass.
- 2026-12-09: Targeted Chromium Workspace e2e: 5 passed. Code review dispatched.
- 2026-12-09: Code review verdict: pass-with-nits. Fixed the nav-staleness regression by sharing `useToolAccess` from `FilesView.verify`; strengthened the rename self-descendant test to use an existing descendant and preserve `invalid_path` for malformed destinations; made the delete-conflict test prove the refresh is awaited and yields a fresh token; moved the connector sentinel to the call that passes the other root; clarified the `file_edit`/`file_edit` refusal in README; documented that exact read requires an enrolled workspace.
- 2026-12-09: Deferred focus-verification UX (content hide/in-flight open cancel) and tree-filter scope to triage.
- 2026-12-09: Final verification after review fixes: 1788 core/runtime passed (22 skipped), 520 web passed, 5 Chromium Workspace e2e passed, typecheck/build/Prettier clean.
