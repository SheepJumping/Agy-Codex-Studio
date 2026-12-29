---
name: codex-orchestrator
description: >-
  Orchestrate software engineering tasks with Antigravity as Brain (planner &
  independent reviewer) and local Codex CLI as Executor, backed by the live
  AGY × Codex visual dashboard and automated review-rework loop. Use whenever
  the user asks to delegate coding execution to Codex, run a Brain+Executor
  review loop, or inspect the AGY × Codex dashboard.
---

# Agy-Codex-Studio v1.1.0 — Brain workflow

Antigravity plans and independently reviews each task. Local Codex CLI executes it.
Use the `agy-codex_orchestrator` tools `open_dashboard` and `studio_inspect` for
reads and `studio_action` for execution, verification and review.

**MCP has no automatic wake-up. Never end the user turn while any round dispatched
by this session is running or collecting evidence.** A progress update, a timeout
or a dashboard refresh still requires another wait when the round is active.

## Start and track the first round

1. Check repository instructions, Git status and verification commands. Plan
   ordered tasks with testable acceptance criteria. Keep local model and reasoning
   defaults unless the user requests overrides. The default sandbox is `workspace-write`.
2. Call `studio_action` with `action: "start_mission"`, `title`, `goal`,
   `workspacePath`, `tasks`, `verificationCommands` and first-task `instructions`.
   The default `waitSeconds: 0` returns immediately after dispatch. Take
   `missionId` from the result and `taskId` and `roundNumber` from `dispatched`.
3. On the next tool turn, run these calls **in parallel** within the same user turn.
   - `open_dashboard({ missionId })`
   - `studio_inspect({ action: "wait", missionId, taskId, roundNumber })`

Use the newer `wait` result if the dashboard still shows an earlier running
snapshot. Opening `open_dashboard({})` only displays the overview.

## Follow nextAction

| Value | Required action |
| --- | --- |
| `wait` | Repeat the exact round's `studio_inspect` wait, including after a timeout. Keep the user informed during long runs. |
| `verify` | Run `studio_action({ action: "verify", missionId, taskId })` and inspect the returned review package. |
| `inspect_failure` | Inspect the round's error, events and evidence before retrying or escalating. |
| `ask_user` | Check the blocker and request the missing decision. An undispatched round has `notDispatched: true` and cannot be approved. |
| `stop` | Respect cancellation. Do not restart automatically. |
| `done` | Summarize the verified changes and remaining risks once all session rounds have settled. |

## Verify, review and continue

- Check the real Git diff, files, command exit codes and every acceptance criterion.
  For read-only review, use `studio_inspect({ action: "review_package", missionId, taskId, roundNumber })`.
  If the structured summary is absent, `Codex Response` shows the last message.
  Treat any report as a claim to verify.
- Submit `studio_action` with `action: "review"`, `missionId`, `taskId`,
  `expectedRoundNumber`, `verdict`, `summary` and `criteriaResults`. Recheck the
  latest round after a stale review error.
- Use `approved` only after all checks pass. Include `nextTaskInstructions` to
  dispatch the next task. For `changes_requested`, give specific `issues` with
  file, line, severity, description and `requiredFix`. Include cleanup of dead
  code, temporary files and stale docs as rework. Leave edits to the executor.
- Subsequent `dispatch` and auto-dispatch via `review` share a **45-second total
  budget per call** by default, including dispatch time. With `waitSeconds: 0`,
  `execution` is null. Follow `nextAction` using the new target from `execution`,
  the dispatch result, `nextDispatched` or `autoDispatchedRound`. Rework keeps the
  same task ID. Never reuse the previous round number.
- If `reviewCommitted: true` and `dispatchError` are present, preserve the verdict.
  Resolve the conflict and retry only the pending dispatch. Stop automatic rework
  on `circuitBreakerTriggered` (default maximum of three rounds per task).
  Use `escalate_to_human` for blockers requiring user intervention.

## Concurrent work

Only read-only `research` or `browser` subagents may assist during execution and
evidence collection. Never write files or modify test caches concurrently in
the same workspace. Dispatch and verification share a Git worktree root lock.
Other windows or agents using that worktree can receive `workspace_busy`.
Respect the holder and let the server clear stale locks.
