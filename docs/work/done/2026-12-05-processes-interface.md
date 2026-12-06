---
status: done
base: bc20a24
rigor:
  tests: tdd
  review: spec+code
  review_at: per-task
  execution: inline
  rereview: always
  triggers_fired: [public or consumed API contract, concurrency]
---

# Refine the Processes interface

## Intent

- **Problem:** The Processes page is awkward to use, and its terminal does not reliably handle interactive programs or special characters.
- **Behavior change:** Make the process list easy to scan and search, make process state and actions clear, and give an interactive process a usable terminal. Keep ordinary command output readable without requiring terminal interaction.
- **Out of scope:** Process tool policy changes, recovery across a Legion runtime restart, connector changes, and unrelated cleanup. Preserve existing launch and lifecycle capabilities and the ability to inspect output for finished processes.
- **Done when:**
  - In Chromium, an interactive shell accepts typing, paste, arrows, backspace, Ctrl+C and Ctrl+D. A full-screen terminal program can move its cursor, repaint, and follow a resize.
  - ANSI colors and cursor controls work in TTY mode. Accented text, box drawing, CJK text, and emoji display without corruption, including a UTF-8 character split across adjacent chunks in ordinary command output.
  - Opening a running terminal after output has already arrived, switching away and back, and reconnecting during output do not duplicate, reorder, or drop output within retained history. The UI indicates when the configured history limit cuts off older output.
  - On desktop and mobile, users can find a process, see whether it is running or how it ended, open its output, and launch or stop a process. Pending actions and failures are visible.
  - Run the repository format, typecheck, root/web tests and targeted Chromium process tests against an isolated workspace.

## Open Questions

None.

## Unknowns

- [x] Browser terminal behavior → `useProcess` applies `atob` directly to snapshots and chunks, without UTF-8 decoding (`packages/web/src/composables/useProcess.ts:16–22,65–85`). `AnsiOutput.vue` appends ANSI-to-HTML to a `<pre>` and cannot repaint the terminal screen (`packages/web/src/components/processes/AnsiOutput.vue:7–24,50–56`). `ProcessDetail.vue` sends textbox text unchanged on Enter and the browser sends no resize (`packages/web/src/components/processes/ProcessDetail.vue:64–70,182–203`, `packages/web/src/composables/useProcess.ts:101–109`).
- [x] PTY and output storage → `node-pty` launches at 80×24 by default, inherits host environment, exposes no runtime resize, and fails the launch if the native PTY is unavailable (`packages/core/src/process/ProcessManager.ts:48–57,105–112,155–177,348–365`). Output is stored as bytes with a memory tail and disk offset reads (`packages/core/src/process/ProcessManager.ts:230–244,524–559`). `watch_process` streams only new output for the owner/operator (`packages/core/src/tools/watch-process-tool.ts:21–51`). The browser reads a tail before watching and does not backfill on reconnect (`packages/web/src/composables/useProcess.ts:16–44,57–88`).
- [x] Process workflow → The list refreshes every five seconds and uses click-only rows without search or status filters (`packages/web/src/composables/useProcesses.ts:14–52`, `packages/web/src/components/processes/ProcessList.vue:17–72`). The launch form splits arguments on whitespace (`packages/web/src/components/processes/ProcessStartForm.vue:11–115`). Status dots conflate exited and abandoned processes, and delete is immediate (`packages/web/src/components/processes/ProcessStatusDot.vue:6–15`, `packages/web/src/components/processes/ProcessDetail.vue:90–101,150–203`). Existing component tests cover these controls; the Playwright suite has no Processes spec.
- [x] Resize authorization → The runtime registers process tools under normal tool policies (`packages/runtime/src/LegionProcess.ts:273–282,974–989`). Existing grants include `write_process_input` in the demo profile (`.legion/collective/participants/operator.json:27–44`). The process tools accept terminal dimensions only on launch today (`packages/core/src/process/process-tools.ts:23–39,243–252`).
- [x] Stream readiness → Historical reads expose offsets but live output does not (`packages/core/src/process/ProcessManager.ts:238,524–559`, `packages/types/src/streaming.ts:27–31`). `/api/execute` returns a stream ID before iteration and its sequence numbers reset on reconnect (`packages/runtime/src/server/routes/execute.ts:74–87`). `useWebSocket` buffers early frames (`packages/web/src/composables/useWebSocket.ts:62–116`), which does not close the history-to-live gap.
- [x] Replay order → Both modes append to one raw byte log in arrival order. The log does not retain stdout/stderr labels, and exit is a separate event (`packages/core/src/process/ProcessManager.ts:230–266,524–549`). Live TTY output already uses `combined` at runtime; the declared stream type currently omits that value (`packages/core/src/tools/watch-process-tool.ts:33–40`, `packages/types/src/streaming.ts:27–31`).

## Tasks

- [x] Add PTY resize using the existing `write_process_input` authorization. Accept a validated dimensions-only request alongside the existing input/EOF request shapes; retain existing access checks and return clear errors for non-TTY or exited processes. Give interactive PTYs an explicit terminal type, while honoring an explicit caller override.
      files: `packages/core/src/process/ProcessManager.ts`, `packages/core/src/process/ProcessManager.test.ts`, `packages/core/src/process/process-tools.ts`, `packages/core/src/process/process-tools.test.ts`
      commits: [225f946, 7b3c57b]

- [x] Make output replay opt-in on `watch_process`. Subscribe before reading a bounded history snapshot, send a byte cursor with replay and live output, and trim overlap at the snapshot boundary. Keep the existing live-only mode and represent `combined` accurately on the wire. Cover output and exit arriving while the watch opens, reopening after exit, and reconnecting from a prior byte offset.
      files: `packages/core/src/process/ProcessManager.ts`, `packages/core/src/process/ProcessManager.test.ts`, `packages/core/src/tools/watch-process-tool.ts`, `packages/core/src/tools/watch-process-tool.test.ts`, `packages/types/src/streaming.ts`
      commits: [4c10901]

- [x] Consume ordered replay in the web output view. Reconnect at the last consumed byte, show when history was truncated, and keep a streaming UTF-8 decoder for ordinary log output. Preserve finished-process output and keep log output usable while scrolling back.
      files: `packages/web/src/composables/useProcess.ts`, `packages/web/src/composables/useProcess.test.ts`, `packages/web/src/composables/useToolStream.ts`, `packages/web/src/composables/useWebSocket.ts`, `packages/web/src/components/processes/AnsiOutput.vue`
      commits: [52aa7df]

- [x] Add an xterm.js output surface for interactive processes. Lazy-load it with the fit and Unicode width addons; feed it byte output; route keyboard/paste input through the existing write tool; debounce resize and release terminal resources on navigation. Keep finished terminals readable and view-only when input is unavailable. Display concise terminal focus and input guidance.
      files: `packages/web/package.json`, `package-lock.json`, `packages/web/src/components/processes/ProcessTerminal.vue`, `packages/web/src/components/processes/ProcessDetail.vue`, `packages/web/src/components/processes/ProcessDetail.test.ts`, `packages/web/src/composables/useProcess.ts`
      commits: [52aa7df]

- [x] Preserve argument boundaries in the launch form. Provide an explicit argument list where a value containing spaces is a single argument, and explain interactive terminal versus ordinary output in the form. Cover payloads, including empty arguments, and errors.
      files: `packages/web/src/components/processes/ProcessStartForm.vue`, `packages/web/src/components/processes/ProcessStartForm.test.ts`, `packages/core/src/process/ProcessManager.ts`, `packages/core/src/process/ProcessManager.test.ts`
      commits: [4c10901, 52aa7df]

- [x] Make the process list searchable and keyboard navigable. Add status filters and labeled status, responsive list/detail navigation with a route-backed selection, and clear loading, empty, and retry states. Preserve selection across refresh.
      files: `packages/web/src/views/ProcessesView.vue`, `packages/web/src/components/processes/ProcessList.vue`, `packages/web/src/composables/useProcesses.ts`, `packages/web/src/composables/useProcesses.test.ts`, `packages/web/src/composables/useLegionApi.ts`
      commits: [52aa7df]

- [x] Make process lifecycle actions clear. Show running/exit status and action feedback, and confirm permanent deletion. Keep existing permissions.
      files: `packages/web/src/components/processes/ProcessDetail.vue`, `packages/web/src/components/processes/ProcessDetail.test.ts`, `packages/web/src/components/processes/ProcessStatusDot.vue`, `packages/web/src/components/processes/ProcessStatusDot.test.ts`, `packages/core/src/process/process-tools.ts`, `packages/core/src/process/process-tools.test.ts`
      commits: [4c10901, 52aa7df]

- [x] Verify the entire workflow in Chromium on desktop and a narrow viewport, including an actual PTY shell and full-screen fixture, Unicode, keyboard input, resize, and reconnect with no duplicate output.
      files: `packages/e2e/tests/web-ui/processes.spec.ts`
      commits: [8c91d52]

## Log

- Approved by the user. Resize review found an EOF-only regression and malformed EOF input; fixed both and covered them. Re-review passed with the request for an additional invalid-EOF test, now covered.
- Replay review caught fast signal exits, incorrect normal PTY exit classification, and cancellation after a snapshot. Fixed and tested these paths, including a real manager reconnect across a split UTF-8 character. Pipe output drains for at most 100 ms after exit, preserving the existing bounded wait for descendants that inherit pipes.
- UI reviews caught reattachment races, historical terminal replies, focus handling, slow list requests, and a shell quoting issue. Addressed the findings and verified with unit coverage and Chromium. If `cancel_stream` is denied, the browser drops frames from the detached watch; server cancellation still follows the configured tool policy. Historical terminal screen layout is approximate across window sizes.
- Verification on Node 24.15.0: typecheck, production web build, 1,655 root tests, 443 web tests, and both focused Chromium tests passed. npm audit reported zero production vulnerabilities. Repository formatting passed outside local `.legion` state.
