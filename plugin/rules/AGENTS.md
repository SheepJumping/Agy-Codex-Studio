Use the `codex-orchestrator` skill and `agy-codex_orchestrator` MCP tools for Agy-Codex-Studio, Codex delegation, Brain/Executor workflows and dashboard requests. Avoid invoking raw Codex CLI commands.

- After `start_mission` with instructions, open the targeted dashboard and wait for the dispatched round in parallel. Prefer the newer wait result. Subsequent dispatch and review auto-dispatch default to a 45-second total budget.
- **MCP cannot wake this session automatically. Never end the user turn while a round dispatched here is running or collecting evidence.** Follow `nextAction` (`wait`, `verify`, `inspect_failure`, `ask_user`, `stop`, `done`). Repeat `wait` with the exact `missionId`, `taskId` and `roundNumber` after timeouts.
- Only read-only `research` or `browser` subagents may run alongside Codex. Concurrent writes and test-cache changes in the same workspace are forbidden. Other windows or agents can encounter `workspace_busy` on the same Git worktree.
- Independently check Git diffs, files and verification results before approval. Keep review read-only. Report redundant code, temporary files and stale documentation as specific rework items for the executor to clean up.

