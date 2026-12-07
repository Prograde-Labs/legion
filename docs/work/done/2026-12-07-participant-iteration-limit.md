---
status: done
base: 2f26ce8
rigor:
  tests: tdd
  review: code
  review_unit: task
  rereview: on-nontrivial
  fresh_after: 2
  triggers_fired: []
---

# Honor the participant iteration limit

## Intent

- The Participant Editor writes top-level `maxIterations`, but Legion previously ignored it.
- Done when the runtime and editor agree on precedence, valid edits are enforced, and invalid edits cannot report a successful save.
- Out of scope: management API changes, migrations, and changes to existing asynchronous save lifecycle.

## Unknowns

- The runtime previously read only `runtimeConfig.maxIterations` (`packages/core/src/runtime/AgentRuntime.ts:308` at base).
- The editor reads participant JSON from `get_participant` and writes the numeric top-level setting for both create and update (`packages/web/src/views/AgentEditor.vue:134–142,236–266` at base).

## Design

- Both runtime and editor choose the first positive safe integer from top-level `maxIterations`, legacy `runtimeConfig.maxIterations`, and default 20. Ignore malformed persisted values without rewriting configs.
- Keep iteration input as text with a numeric keyboard hint. The common save handler trims it, requires ASCII digits, and converts it only if the result is a positive safe integer. Invalid input shows an error, preserves raw text and other edits, and returns before any save. A valid submission clears any prior validation error synchronously before starting the existing save sequence and passes the parsed number to the existing create or update payload. When switching participants, the existing `load()` clears the shared error synchronously before reading the next participant; use that same error ref, with no new asynchronous operations or lifecycle changes.
- Tests observe provider counts and limit message, editor hydration including legacy/malformed/default, and actual input submission. Exercise blank, zero, negative, fractional (including near-integer), unsafe, and non-ASCII input; verify visible error, retained input and another edited field, and no write. Verify switching participants after rejection clears the error and shows the new participant’s value. Verify a corrected value with surrounding whitespace clears the error and produces the numeric payload; cover both create and update paths.

## Tasks

- [x] 1. Review the existing precedence fix with the revised editor input validation and regression tests.
      files: packages/core/src/runtime/AgentRuntime.ts, packages/core/src/runtime/AgentRuntime.test.ts, packages/web/src/views/AgentEditor.vue, packages/web/src/views/AgentEditor.test.ts
      commits: [7fe2cc3, 41cc679, 0311ccb]
      review_rounds: 1

## Log

- Initial direct implementation at 7fe2cc3 after user waived separate plan approval for the small fix. Code review flagged a blank-field override that could prevent any provider calls.
- Follow-up at 41cc679 preserves valid legacy/default fallback for invalid persisted settings. Type checks, web build, formatting, 1,670 root tests and 475 web tests passed. Re-review flagged invalid editor submissions that report success without taking effect. Two consecutive major findings in the same setting path triggered redesign.
- Design reviews identified raw-input rounding, scope creep into pending-save lifecycle, and stale validation feedback. The revised design keeps raw text, leaves pending-save lifecycle unchanged, and explicitly clears the validation error before a corrected save. Final independent design verdict: pass after specifying that the existing participant-load error reset clears validation feedback, and adding regression checks for the switch and retained edits.
- Human approved the redesign. Task 1: added raw-input validation and regression tests; missing validation reproduced in the targeted run, then all 41 editor tests passed.
- Task 1 code review round 1: pass, no findings.
- Task 1 verdict applied.
- Ship gate passed: format, typecheck, root and web builds, 1,670 root tests (22 skipped), 488 web tests, and diff scope/whitespace check.
