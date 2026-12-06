---
status: done
base: 50c820a
rigor:
  tests: tdd
  review: spec+code
  review_at: end
  execution: inline
  rereview: always
  triggers_fired: [api-contract, concurrency]
---

# Chat branch actions

Re-run appears to append to the existing assistant reply, and the working edit-and-resend flow needs a clearer interface.

## Intent

- Re-run the selected assistant reply from its original parent. Once saved, make it the active alternative and keep the original reply and its descendants reachable through the branch controls. Preserve the existing background generation and history refresh.
- Keep the existing edit-and-resend behavior. Give the inline editor its own visually distinct area, a clearly labeled multiline field with room to edit, and a short explanation that the original stays available. Put **Cancel** and the primary **Send as new branch** action under the field, with room for both on phones. Focus the field on open; let Escape cancel and return focus to the message actions. While sending, show progress and prevent duplicate submissions. If sending fails, keep the edited text and show the error beside the form.
- Done when regression coverage shows a regenerated reply shares the selected reply's parent, including when re-running an earlier reply. Both alternatives remain navigable after history reload. Verify editing and canceling with the keyboard and check the editor at desktop and phone widths.

## Unknowns

- [x] Where is the editor and what behavior is already covered?
      `packages/web/src/chat/MessageActions.vue:64` opens a prefilled inline editor; the form is at `:129`. `packages/web/src/chat/MessageActions.test.ts:45` checks the edit request and mutation event. `packages/e2e/tests/web-ui/forks.spec.ts:48` verifies that the edit and the original remain navigable as siblings.
- [x] Where does Re-run lose the selected reply's branch position?
      `packages/web/src/chat/MessageActions.vue:84` sends `generate` with the conversation and agent IDs only. `packages/core/src/runtime/MessageRouter.ts:2459` derives context from the active chain, and `:415` persists through the thread. `packages/core/src/conversation/conversation-ops.ts:31` parents appends to the active head. Chat reloads saved history through its existing watcher (`packages/web/src/chat/Thread.vue:435`).
- [x] Is there an existing branch-scoped append and approval path?
      `packages/core/src/conversation/ConversationThread.ts:34` appends via atomic mutation; `packages/core/src/conversation/conversation-ops.ts:51` takes the current head as the parent. `packages/core/src/middleware/MiddlewareRunner.ts:850` rejects stale approval heads, so a checkpoint needs to record the regeneration branch separately from the observed saved head.

## Tasks

- [x] 1. Add an optional selected-reply target to `generate`. Validate the target, use its branch context and persist the replacement as a sibling. Keep untargeted generation compatible; cover failure and intervening branch changes so generation does not append to an unrelated head.
      files: `packages/core/src/tools/management-tools.ts`, `packages/core/src/tools/management-tools.test.ts`, `packages/core/src/tools/Tool.ts`, `packages/core/src/runtime/MessageRouter.ts`, `packages/core/src/runtime/MessageRouter.test.ts`, `packages/core/src/conversation/ConversationThread.ts`, `packages/core/src/middleware/MiddlewareRunner.ts`, `packages/core/src/auth/PendingApprovalRegistry.ts`, `packages/types/src/middleware.ts`, `packages/types/type-tests/middleware.type-test.ts`
      commits: [34932e8, 550875d, b4b296e, 7003237, 8c4e60b, 4028f76, 0ca9adc]
- [x] 2. Send the selected reply ID from Chat Re-run and verify that the branch pager can switch between the original and the new reply after a reload.
      files: `packages/web/src/chat/MessageActions.vue`, `packages/web/src/chat/MessageActions.test.ts`, `packages/e2e/tests/web-ui/forks.spec.ts`
      commits: [2630b9f, 7003237]
- [x] 3. Polish the inline branch editor's layout, keyboard focus, and submission feedback while preserving the existing edit tool behavior.
      files: `packages/web/src/chat/MessageActions.vue`, `packages/web/src/chat/MessageActions.test.ts`, `packages/web/src/chat/Thread.vue`, `packages/web/src/chat/ForkControls.vue`, `packages/e2e/tests/web-ui/forks.spec.ts`
      commits: [6dfa1c2, b4b296e, 9866d7c, 8c4e60b, 4028f76]

## Log

- Scoped to PR #29. The cancellation cleanup draft is unrelated. The earlier chat work file was already deleted in the local working tree when this follow-up started.
- Task 1: targeted generation pins the selected history, rejects intervening head changes, and preserves the branch across a durable middleware approval. Targeted tests and typecheck pass.
- Task 2: Chat sends the selected message and its agent, with no fallback to an unrelated agent. Unit tests pass; the browser regression is included at the ship gate.
- Task 3: The editor is a full-width inline form with accessible focus, actions, pending and error feedback. Component tests pass. The browser check covers desktop and phone sizing and cancellation.
- Consolidated review caught branch changes during model-tool approvals, missing middleware approval delivery, orphaned approvals after a failed tool-turn append, same-head compaction, accidental creation on an invalid conversation ID, and a fork switch interrupting an open editor. Repairs use the shared approval routes, reject inactive model-tool approvals until their branch is shown, and hide fork navigation while the inline editor is open. Browser coverage now checks descendant restoration.
- Re-review found that a branch can switch between a decision and its resume, and two decisions can overlap on the same tool turn. Approval resumption now follows the saved call's branch even if another branch is open, preserves the reader's selection, and serializes resumption for the requester. Runtime waits for every decision in the turn before running its approved calls. Middleware can resume after the approval recipient replies to the notice. Fork controls throughout the transcript stay hidden during editing.
- Connector compatibility: normal `communicate` and `approval_response` calls keep their existing behavior and response shapes. Only model-tool approvals created during a targeted run opt in to the branch-scoped resume path. Both external connectors are verified in scratch copies linked to this branch's built Legion packages; their repositories are untouched.
- Final checks also exercised both connectors' call shapes through a running Legion with a local test provider: each streamed turn paused for approval, executed the approved tool once, and delivered the resumed reply once. No live Teams or Telegram credentials were used.
- Spec and code re-review passed. Verified typecheck, builds, formatting for changed files, 1,664 root tests, 460 web tests, and 11 focused Chromium tests. Teams passed 521 tests (one opt-in live test skipped); Telegram passed 92 tests. Both connector builds and typechecks passed.
