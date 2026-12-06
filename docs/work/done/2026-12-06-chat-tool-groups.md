---
status: done
base: 46d3acd
rigor:
  tests: tdd
  review: spec+code
  review_at: end
  rereview: always
  execution: inline
  triggers_fired: []
---

# Collapsible tool activity in Chat

Tool activity takes up space between chat messages and makes the conversation harder to scan.

## Intent

- Group consecutive tool activity between visible messages into one compact row, collapsed by default, including single calls. Use a count such as “1 tool call” or “4 tool calls.” Count calls once each, regardless of how many result or status updates they produce.
- Expanding the row shows the same per-call details, in the same order, with the existing controls. Collapsing it again leaves the surrounding messages in order.
- Show running activity and failures in the summary when the transcript knows their status. Keep pending approvals, branch controls, and any action the user needs to take directly visible; groups stop at those controls or at visible message content.
- Keep the disclosure stable as live results arrive and the saved transcript replaces the live turn. Newly viewed groups start collapsed; disclosure state is local to the current transcript and is not saved across reload.
- Keep the change in the web Chat transcript on PR #29. Respect the existing detail setting that hides tool calls. No runtime, API, persistence, or connector changes.

**Done when:**

- Two runs of tools separated by visible conversation text render as separate summaries, and a turn without tools renders no summary.
- A keyboard or touch user can expand a group, inspect the original tool details and results, and collapse it again.
- The count tracks live calls without counting results again, remains correct after the turn is saved and after reload, and opening live details keeps them open through the live-to-saved handoff.
- Pending approvals stay directly usable and failed calls remain discoverable while details are collapsed.

## Open Questions

None. The default collapsed state and local-only disclosure state are proposed for approval.

## Unknowns

- [x] How do live and saved transcript rows represent calls and results?
      `packages/web/src/chat/Thread.vue:117–128,436–482` builds a live assistant row per iteration. Saved history replaces matching live rows by call ID or final reply ID (`:173–207`). Tool calls are currently grouped only within each row. `packages/web/src/chat/MessagePart.vue:22–48,60–115` renders reasoning and text before the call chips and matches saved results by call ID. `packages/core/src/runtime/AgentRuntime.ts:425–435,491–513` saves one assistant message per tool-calling iteration.
- [x] How do approvals and failures appear alongside tool activity?
      Approvals render below a matching saved message or at the transcript tail (`packages/web/src/chat/Thread.vue:239–256,858–872`). Live chips show running until saved results replace them; failures are marked on the chip with details under Result (`packages/web/src/chat/MessagePart.vue:22–48,104–115`, `packages/web/src/chat/ToolCallChip.vue:20–26`). Send recovery already sits below the transcript (`packages/web/src/chat/ChatView.vue:506–549`).
- [x] Which tests cover inline tools and live-to-saved handoff?
      `packages/web/src/chat/Thread.test.ts:225–231,595–711` checks saved and live chips, argument previews, and separate calls across iterations. `:461–492` covers live-row reuse and disclosure preservation for reasoning. `packages/e2e/tests/web-ui/chat.spec.ts:103–127` covers reasoning and saved-chip interactivity after handoff. `packages/e2e/tests/web-ui/dock.spec.ts:51–59` expects per-call details to be hidden until the chip is clicked.
- [x] Which tool-only rows may expose message or fork actions?
      Any saved row may expose the message menu when its tools are authorized (`packages/web/src/chat/MessageActions.vue:38–43,123–174`). Preserve that menu in expanded tool-only rows. Fork controls require alternates (`packages/web/src/chat/ForkControls.vue:17,64–103`); keep those rows outside the group.
- [x] Do other browser suites assume tool chips are immediately visible?
      Only `packages/e2e/tests/web-ui/chat.spec.ts:126` and `packages/e2e/tests/web-ui/dock.spec.ts:52–55,143` do. `packages/e2e/tests/web-ui/approvals.spec.ts:81–88` uses the approval card directly.

## Tasks

- [x] 1. Group adjacent tool-only activity across transcript rows in one accessible disclosure. Reuse the existing per-call display, match disclosure state by call identity across live and saved rows, and leave approvals and branch controls outside. Cover boundaries, counts, failures, hidden detail mode, and live handoff with component tests.
      files: `packages/web/src/chat/Thread.vue`, `packages/web/src/chat/MessagePart.vue`, `packages/web/src/chat/ToolCallList.vue`, `packages/web/src/chat/toolActivity.ts`, `packages/web/src/chat/Thread.test.ts`, `packages/web/src/chat/MessageActions.vue`, `packages/web/src/chat/ChatView.vue`
      commits: [c95ced9, 3bae2e3, 55979df]
- [x] 2. Cover disclosure in Chromium and update existing browser assertions that assume immediate chip visibility where they exercise the grouped transcript.
      files: `packages/e2e/tests/web-ui/chat.spec.ts`, `packages/e2e/tests/web-ui/dock.spec.ts`
      commits: [31dbe5b, 3bae2e3]

## Verification

Write failing component coverage before implementation. Run the repo formatting check,
typecheck, and root and web test suites. In Chromium, check keyboard and touch-sized
disclosure, then verify the live-to-saved transition and saved transcript after reload.

## Log

- Scoped to PR #29. The cancellation cleanup draft is unrelated.
- Task 1: 36 focused component tests and typecheck passed. Shared call rendering retains the standalone MessagePart behavior.
- Task 2: nine Chromium tests passed, including keyboard, touch, reload, live handoff, and approval coverage.
- Consolidated review found that tool-only message actions were hidden when collapsed, an unnecessary group split followed branch controls, and an approval could close open details by splitting or joining groups. The fixes keep actions beside the summary, group calls up to actual visible boundaries, and retain open state by the reconciled rows. Dock focus returns to the summary if the originating chip is hidden.
- After the fixes: 465 web tests, typecheck, the web build, and 11 Chromium tests passed. The root suite passed 1,664 tests; there were no changes outside the web client and browser tests. Formatting passes on a clean copy of the tracked files; the working tree has existing local `.legion` formatting differences.
- Spec re-review passed. Code re-review found two minor issues: browser Find could leave disclosure state out of sync, and the action menus lacked a visible turn label. Both were fixed, regression-tested, and passed final code review.
