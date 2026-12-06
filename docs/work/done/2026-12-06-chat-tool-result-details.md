---
status: done
base: 7ef656e
rigor:
  tests: tdd
  review: spec+code
  review_at: end
  rereview: always
  execution: inline
  triggers_fired: [api-contract]
---

# Make tool results easier to read in Chat Details

Chat Details should make it easy to read a tool result and copy its raw text.

## Intent

- Put **Inputs** above a single **Tool Result** section. Show an explicit `content` string first, preserving whitespace. Otherwise, keep the tool-specific renderer or a formatted data view, and put an available error message up front.
- Include **Copy raw result** in the same section: copy `content` when present (including the empty string), otherwise the serialized result. Use terminology that applies to any participant.
- Keep existing tool-specific views and arguments available, including the `communicate` sub-chat. Use the same presentation in the desktop Details split and the mobile Details dialog.
- Leave changes to MCP interpretation and provider requests to [issue #30](https://github.com/Prograde-Labs/legion/issues/30). This work should not change what models receive.

### Done when

- Explicit text, empty text, structured results, and errors render clearly; copy preserves the exact model-facing text even when the displayed result is prettified.
- Results opened after a turn finishes and results opened from loaded history show equivalent Details. Missing results do not appear to be completed or copyable. Running-call previews continue to follow the existing inspection behavior.
- Long text and JSON remain usable at desktop and phone widths, and existing specialized views remain reachable.

## Open Questions

None. The presentation above is proposed for approval.

## Unknowns

- [x] How is model-facing text derived? `packages/core/src/runtime/AgentRuntime.ts:66–72` uses the `content` string when present; otherwise it serializes the result.
- [x] How does Chat Details get and render results? Saved chips pass the full result (`packages/web/src/chat/ToolCallList.vue:23–34`), but Details passes `result.data ?? result` to its renderer (`packages/web/src/panels/ToolDetailPanel.vue:9–48`). Live previews have no result and can't be opened; history reload supplies the saved result (`packages/web/src/chat/toolActivity.ts:5–19`, `packages/web/src/chat/Thread.vue:551–574`).
- [x] Is there an existing browser-safe shared import for the formatting rule? Core and web already depend on `@legion-collective/types` (`packages/core/package.json:18–19`, `packages/web/package.json:14–15`). The web already uses a runtime helper from it (`packages/web/src/views/TopologyParticipantDetails.vue:3`). `packages/types/src/index.ts:1` exports the tool module, where the result type lives. The rule itself is currently inline in `AgentRuntime`.
- [x] How is the dedicated `communicate` result displayed? `packages/web/src/panels/CommunicatePanel.vue:9–42` uses args or result data to find the sub-chat and gives the transcript the remaining height. It previously omitted the result and errors.
- [x] Why can an existing tab go stale? `packages/web/src/panels/registry.ts:104–116` reselects a tab by call ID without replacing its snapshot; `packages/web/src/chat/Thread.vue:204–215` loads the fresh result in history.
- [x] Are provider call IDs unique across turns? The OpenAI-compatible adapter and AgentRuntime preserve the provider's ID (`packages/core/src/providers/OpenAICompatibleProvider.ts:265`, `packages/core/src/runtime/AgentRuntime.ts:101,426`). The transcript already pairs results within each message (`packages/web/src/chat/toolActivity.ts:5–19`), so the dock also needs the message ID.

## Tasks

- [x] 1. Extract the existing model-facing formatting rule into the shared tool module. Verify parity for explicit content, empty content, errors, and the JSON fallback.
      files: `packages/types/src/tool.ts`, `packages/core/src/runtime/AgentRuntime.ts`, `packages/core/src/runtime/AgentRuntime.test.ts`
      commits: [c1960b1, bcc0b87, 82b3f79]
- [x] 2. Present Inputs first and one readable Tool Result section with exact raw copy. Keep the existing specialized renderers, status, arguments, and `communicate` sub-chat. Refresh result snapshots on existing dock tabs when history loads.
      files: `packages/web/src/panels/ToolDetailPanel.vue`, `packages/web/src/panels/ToolDetailPanel.test.ts`, `packages/web/src/panels/ToolResultDetails.vue`, `packages/web/src/panels/ToolInputs.vue`, `packages/web/src/panels/CommunicatePanel.vue`, `packages/web/src/panels/registry.ts`, `packages/web/src/panels/registry.test.ts`, `packages/web/src/chat/Thread.vue`, `packages/web/src/chat/ChatView.vue`, `packages/web/src/chat/MessagePart.vue`, `packages/web/src/chat/ToolCallList.vue`
      commits: [975b7dc, 82b3f79, 8c9c83b, 212ad93, 94f8eed]
- [x] 3. Verify opening and reading tool results in the desktop split and mobile dialog in Chromium.
      files: `packages/e2e/tests/web-ui/dock.spec.ts`
      commits: [8f21ee3, 82b3f79, 8c9c83b, 212ad93, 94f8eed]

## Log

- Task 1: all 48 AgentRuntime tests passed after rebuilding the shared package. Existing provider behavior is unchanged.
- Task 2: five component tests passed, including exact copy, empty results, error and clipboard failure feedback, and missing results.
- Task 3: both dock Chromium tests passed. The desktop and phone views display identical model output for a saved tool call.
- Consolidated review found missing Model output in the dedicated `communicate` panel, stale result payloads on open tabs, and gaps in exact error, history reload, long text, and specialized renderer coverage.
- User follow-up: put Inputs first and merge the duplicate output view into a single Tool Result section. Keep the raw copy action inside Tool Result.
- Re-review caught reused provider call IDs and missing Inputs and status-only errors in sub-chat tabs. Dock refresh now matches both the turn and the call. Sub-chat tabs also put Inputs first and open failed results even when there is no error text.
- Legacy tabs without a turn ID keep their saved snapshot. Only turn-scoped tabs refresh; the app cannot safely infer which branch an old call ID came from. Scoped IDs use a distinct prefix so that no legacy provider call ID can collide with them.
- Final spec and code re-review passed. Typecheck, 1,665 root tests, 472 web tests, the build, and 12 focused Chromium tests passed. After the final tab ID prefix fix, 16 registry tests and three Chromium dock tests passed again against a fresh web build. Formatting passes on a clean copy of tracked files.
