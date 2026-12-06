---
status: approved
base: 2af04a6
rigor:
  tests: tdd
  review: spec+code
  review_at: end
  execution: inline
  rereview: always
  triggers_fired: [concurrency]
---

# Make chat comfortable and reliable on desktop and mobile

The chat surface exposes the needed features, but everyday reading, writing, and navigation still feel unstable and high friction.

## Intent

- Make the conversation the main surface. Keep conversation navigation available alongside the thread on desktop and one clear action away on phones. Use a compact header, readable transcript width, and a consistent place for secondary actions.
- Give the chat a cohesive visual layout: shared alignment between the transcript and composer, clearer spacing and typography, quieter secondary actions, and distinct panel headers and empty states. Use the app’s existing theme tokens.
- Refine the right-side split view on wide screens so it reads as a separate pane without crowding the transcript. On narrower screens, use a single overlay with a labeled header, an obvious close control, and focus restored to the opener. Preserve the content and actions it exposes.
- Put Send at the bottom-right edge **inside** the composer, aligned with the last line of input. Keep Stop in that same action slot while a reply streams. Reserve space for the controls so neither overlaps text nor moves as the draft grows.
- Keep reading position predictable. Follow a reply while the reader is near the latest message. If they scroll up, leave them there and provide a clear way back to the latest message.
- Keep the composer easy to reach and safe to use. Keep drafts separate by conversation during navigation. Keep focus and draft text through reply completion and preserve text on a failed submission. Keep desktop keyboard shortcuts, multiline entry, and an explicit touch send button; composing text with an input method must not accidentally send.
- Make sending, streaming, stopping, reconnecting, and failure distinguishable. Never silently resend a message whose delivery is uncertain. Show enough information to let the user check the thread and recover safely.
- Retain existing conversation and branch actions, message actions, reasoning, tool calls, and approvals. Keep direct links and existing permissions working. Scope this to the web chat and the shared layout only where needed; no changes to the message model, API contract, or connectors.

### Done when

- At desktop and narrow phone widths, the conversation list, transcript, and composer remain reachable with keyboard or touch. Opening the mobile list and returning to the thread leaves focus in a sensible place. Long code and tables scroll inside their own content without widening the page.
- Opening the right pane leaves a readable thread on wide screens. On narrow screens, the overlay has one obvious way back to the thread and does not leave hidden controls in the tab order. At the breakpoint, the same content remains available without horizontal page scrolling.
- Send and Stop appear in the same visible corner in empty, multiline, and streaming states. Check portrait, landscape, and desktop screenshots for alignment, spacing, and visual hierarchy as well as the interaction tests.
- Opening the on-screen keyboard keeps the draft and Send control reachable. Check portrait and landscape and distinguish browser emulation from any physical-device testing.
- Streaming, opening a reasoning or tool disclosure, and replacing a live reply with saved history do not pull a reader away from earlier messages. Following the latest message and returning to it work without duplicate reply rows.
- Switch away from a draft and back, type a follow-up while a reply streams, and simulate a failed send and network interruption. Drafts stay with the right conversation and an interrupted request cannot silently send twice or insert a reply into the wrong thread.
- Desktop and narrow-viewport browser checks cover the core read, write, switch, and recovery flows. Focused unit tests cover timing cases that would otherwise make browser tests fragile.

## Open Questions

None that block the proposed scope.

## Unknowns

- [x] **Layout:** `ChatView.vue:33–61,170–226` owns route selection and the sidebar/drawer. `AppShell.vue:119,172` uses `h-screen` around a flex main. `Thread.vue:571,627` owns transcript scrolling; the composer sits below that scroller.
- [x] **Right pane:** `ChatView.vue:151–163,200,227–237` opens the dock from its edge toggle or a tool or sub-chat chip. `packages/web/src/panels/DockPanel.vue:39–86` and `packages/web/src/composables/useNarrowViewport.ts:3–4` switch between a resizable split and an overlay at 768 px. The dock owns tab selection, closing, and reordering. Preserve tool inputs, status, errors, and results (`packages/web/src/panels/ToolDetailPanel.vue:19–42`) and sub-chat context and navigation (`packages/web/src/panels/CommunicatePanel.vue:18–41`).
- [x] **Drafts and sending:** `Composer.vue:7–26,87–98` holds a single text value and clears it before send. The composer stays mounted across route changes (`ChatView.vue:217–225`), so unsent text can follow the user into an unrelated thread. `Thread.vue:489–501,527–544,575–577` reports errors and drops the old preview on switch. `Thread.vue:409–434` and `ChatView.vue:140–145` promote a new chat to its saved route.
- [x] **Composer controls:** Send lives in a separate row below the textarea. While streaming, Stop appears next to a disabled Send. The layout is the same at all widths; coarse-pointer detection changes Enter behavior and the placeholder (`Composer.vue:78–85,102–159`).
- [x] **Reading and handoff:** `Thread.vue:527–567` follows within 48 px of the bottom and can center a highlighted reply on reload; sends and thread changes reset following (`Thread.vue:464–466,527–544`). Live and saved rows share a keyed loop, with branch and message actions attached to saved rows (`Thread.vue:627–667`). The handoff reuses row keys where stored IDs match (`Thread.vue:72–156`).
- [x] **Verification:** `packages/e2e/playwright.config.ts:10–25` runs Chromium; `packages/e2e/global-setup.ts:52–56` starts the mock provider. `packages/e2e/tests/web-ui/chat.spec.ts:25–125` exercises real streaming and the handoff. Unit coverage includes drawer dismissal (`ChatView.test.ts:291–318`), keyboard behavior (`Composer.test.ts:220–249`), and the handoff (`Thread.test.ts:385–469`).

Chat file paths above are relative to `packages/web/src/chat/`, except `AppShell.vue`, which is in `packages/web/src/shell/`.

## Tasks

- [~] 1. Make the chat frame fit desktop and phone viewports. Give the thread the available space and keep the in-flow composer reachable when the visual viewport shrinks. Preserve scroll ownership and existing routes.
  files: `packages/web/src/shell/AppShell.vue`, `packages/web/src/chat/ChatView.vue`, `packages/web/src/chat/ChatView.test.ts`
  commits: [6eee6f2]
- [~] 2. Make conversations easy to find and switch. Give the list a clear active state and consistent selection behavior. On mobile, label the drawer, support Escape and backdrop dismissal, and restore focus appropriately on dismiss or selection.
  files: `packages/web/src/chat/ChatView.vue`, `packages/web/src/chat/ConversationList.vue`, `packages/web/src/chat/ChatView.test.ts`, `packages/web/src/chat/ConversationList.test.ts`
  commits: [2e12983, 77ce011]
- [~] 3. Refresh the visual hierarchy of the thread. Align the transcript and composer, make the primary and secondary controls visually distinct, and apply consistent spacing, type, surfaces, and empty states. Keep message and branch actions reachable on touch and keyboard, contain wide content, and retain shared rendering for live and saved replies.
  files: `packages/web/src/chat/Thread.vue`, `packages/web/src/chat/MessagePart.vue`, `packages/web/src/chat/MessagePart.test.ts`, `packages/web/src/chat/ChatView.vue`
  commits: [078003c]
- [~] 4. Make following the conversation predictable. Keep the reader’s position across live updates, content resizing, and the saved-reply handoff. Add a keyboard-accessible “Jump to latest” control and preserve intentional deep-link jumps.
  files: `packages/web/src/chat/Thread.vue`, `packages/web/src/chat/Thread.test.ts`
  commits: [e2aaa1d]
- [~] 5. Give each conversation its own draft during navigation in the open tab. Keep the multiline composer stable on touch and with a desktop keyboard. Preserve follow-up text when a new chat gains a saved ID. Cover input method composition and the transition with focused tests.
  files: `packages/web/src/chat/ChatView.vue`, `packages/web/src/chat/Composer.vue`, `packages/web/src/chat/Composer.test.ts`, `packages/web/src/chat/ChatView.test.ts`
  commits: [5d72cff]
- [~] 6. Make submission and recovery explicit. Keep draft text when a request fails, preserve any newer text, and apply delayed results only to the originating conversation. Give send, stop, and interrupted delivery distinct states. One reply can be sent at a time from the chat view, including while browsing another conversation. Refresh saved history before offering recovery from uncertain delivery; do not automatically resend.
  files: `packages/web/src/chat/Thread.vue`, `packages/web/src/chat/Thread.test.ts`, `packages/web/src/chat/ChatView.vue`, `packages/web/src/chat/ChatView.test.ts`, `packages/web/src/chat/Composer.vue`, `packages/web/src/composables/useToolStream.ts`, `packages/web/src/composables/useConversations.ts`
  commits: [3165859]
- [~] 7. Redesign the right-side dock. Give the dock a clearly labeled opener and header. On desktop, bound the resizable pane so the thread stays readable; use the overlay before the split becomes cramped. Keep tabs and their actions usable at both widths. In the overlay, keep focus within the pane, support Escape and an explicit Close control, and return focus to the opener on dismissal.
  files: `packages/web/src/chat/ChatView.vue`, `packages/web/src/chat/ChatView.test.ts`, `packages/web/src/chat/MessagePart.vue`, `packages/web/src/panels/DockPanel.vue`, `packages/web/src/panels/DockPanel.test.ts`
  commits: [356b371]
- [~] 8. Reposition Send and Stop in the same bottom-right composer slot. Keep a full touch target, accessible control names, and consistent alignment as the input grows. Preserve the existing keyboard shortcuts.
  files: `packages/web/src/chat/Composer.vue`, `packages/web/src/chat/Composer.test.ts`
  commits: [51325fc]
- [~] 9. Exercise the finished flow in Chromium at desktop and narrow touch viewports. Cover switch-and-return with drafts, composing during streaming, reading position and handoff, focus, and recovery from failure or interruption. Inspect screenshots with the right pane open and the composer empty, multiline, and streaming. Check a reduced-height viewport and record what remains unverified on physical devices.
  files: `packages/e2e/tests/web-ui/chat.spec.ts`, `packages/e2e/tests/web-ui/dock.spec.ts`, `packages/web/src/chat/ChatView.vue`, `packages/web/src/chat/ChatView.test.ts`, `packages/web/src/chat/ConversationList.vue`, `packages/web/src/chat/Thread.vue`, `packages/web/src/composables/useConversations.ts`, `packages/web/src/panels/ToolDetailPanel.vue`

## Log

- Started a chat-specific draft for PR #29. The existing cancellation follow-up draft is a separate change.
- User requested one consolidated spec and code review at the end. Keep test-first coverage for behavior changes.
- User approved the revised plan.
- User asked to match the Processes directory style. Conversation navigation uses the same desktop widths, inset search, top action, and selected-row treatment.
- Inspected desktop and phone screenshots from Chromium. Gave untitled chats participant-name labels, moved compaction into the desktop/mobile thread header, and opened tool results by default. On phones, moving focus to the directory heading avoids opening the keyboard until the reader selects Search.
- All six focused Chromium cases passed against the built web client. Physical-device keyboard behavior has not been tested.
- Consolidated review caught early-history duplication, loss of the draft on app navigation, recovery routed to the wrong conversation after a failed first send, late or abandoned watches, and overflow inside long sub-chats. Kept chat state across app sections for the signed-in identity, reconciled reply rows during the gap before the terminal packet, checked the known conversation after failure, and released obsolete watch IDs even when their responses arrive late. Also kept narrow search above the keyboard, preserved earlier text until restored, handled overlapped refreshes, and bounded the dock’s keyboard resize value.
- Re-review found two remaining handoff gaps and three lifecycle gaps. Saved replies now stay reserved behind a reasoning-only preview until the terminal ID arrives. Created-thread follow-ups merge with an existing draft instead of replacing it. A pending conversation selection takes precedence over draft promotion. Recovery refresh follows the newest history request without waiting for a stalled one. Abandoned watches retry transient cancellation failures while the same socket stays open. Each case has focused unit coverage. The follow-up re-reviews stopped at the provider usage limit and did not return a verdict.
- The Processes test `accepts terminal input and replays output after a socket reconnect` fails the same way on the unchanged base `2af04a6`. Its first run is intermittent, and repeated runs collide with bash sessions left running by earlier repeats. This is outside chat scope and needs a separate fix.
