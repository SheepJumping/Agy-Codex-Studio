import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import {
  OrchestratorEngine,
  OrchestratorStore,
  WorkspaceBusyError,
  acquireWorkspaceLock,
  captureGitBaseline,
  cleanCommandDisplay,
  collectGitEvidence,
  inspectCodexEnvironment,
  isNonRetryableResumeError,
  parseCodexJsonLine,
  parseCodexRolloutLine,
  SubagentRolloutTracker,
  parseRateLimitReset,
} from '../dist/server.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MOCK_CODEX = path.join(__dirname, 'mock-codex.mjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function setTestEnv(t, name, value) {
  const previous = process.env[name];
  t.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
  process.env[name] = value;
}

function makeTempGitWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-ws-'));
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Test Repo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

test('parseCodexJsonLine parses session, commands, file edits, and token usage', () => {
  const s = parseCodexJsonLine(JSON.stringify({ type: 'thread.started', thread_id: 'thr_abc' }));
  assert.equal(s?.sessionId, 'thr_abc');

  const cmd = parseCodexJsonLine(
    JSON.stringify({
      type: 'item.completed',
      item: {
        type: 'command_execution',
        command: 'npm test',
        exit_code: 0,
        aggregated_output: 'All tests passed',
      },
    }),
  );
  assert.equal(cmd?.timelineEvent?.kind, 'command');
  assert.equal(cmd?.timelineEvent?.status, 'ok');

  const fileEdit = parseCodexJsonLine(
    JSON.stringify({
      type: 'item.completed',
      item: {
        type: 'file_change',
        changes: [{ kind: 'modify', path: 'src/index.ts' }],
      },
    }),
  );
  assert.equal(fileEdit?.timelineEvent?.kind, 'file_edit');

  const done = parseCodexJsonLine(
    JSON.stringify({
      type: 'turn.completed',
      usage: { input_tokens: 100, output_tokens: 50 },
    }),
  );
  assert.equal(done?.tokenUsage?.totalTokens, 150);

  // Windows arg0 warning lines are filtered out cleanly
  assert.equal(
    parseCodexJsonLine('WARNING: failed to clean up stale arg0 temp dirs: access denied'),
    null,
  );
});

test('L1 parser extracts readable collab events and subagent IDs', () => {
  const parsed = parseCodexJsonLine(JSON.stringify({
    type: 'item.completed',
    item: { type: 'collab_tool_call', tool: 'spawn_agent', new_thread_id: 'sub-thread-001', nickname: 'explorer', agent_type: 'explorer', prompt: 'Inspect source files' },
  }));
  assert.equal(parsed?.subagentUpdate?.tool, 'spawn_agent');
  assert.deepEqual(parsed?.subagentUpdate?.ids, ['sub-thread-001']);
  assert.equal(parsed?.subagentUpdate?.prompt, 'Inspect source files');
  assert.equal(parsed?.timelineEvent?.title, 'Subagent spawn agent');
  assert.deepEqual(parsed?.timelineEvent?.meta?.subagentIds, ['sub-thread-001']);
});

test('L1 wait preserves each subagent status and result message independently', () => {
  const update = parseCodexJsonLine(JSON.stringify({
    type: 'item.completed',
    item: {
      type: 'collab_tool_call',
      tool: 'wait',
      agents_states: {
        'sub-1': { status: 'completed', message: 'Report A' },
        'sub-2': { status: 'running', message: 'Still working on B' },
      },
    },
  }))?.subagentUpdate;
  assert.deepEqual(update?.agentUpdates, {
    'sub-1': { status: 'completed', message: 'Report A' },
    'sub-2': { status: 'running', message: 'Still working on B' },
  });

  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-agent-map-'));
  const tracker = new SubagentRolloutTracker({ codexHome, onUpdate: () => {} });
  try {
    assert.ok(update);
    tracker.applyCollabUpdate(update);
    const byId = Object.fromEntries(tracker.getSnapshot().map((agent) => [agent.id, agent]));
    assert.equal(byId['sub-1'].status, 'completed');
    assert.equal(byId['sub-1'].resultSummary, 'Report A');
    assert.equal(byId['sub-2'].status, 'running');
    assert.equal(byId['sub-2'].resultSummary, 'Still working on B');
  } finally {
    tracker.stop();
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
});

test('L2 parser handles session metadata, tools, reasoning, messages, and completion', () => {
  const parse = (payload, type = 'response_item') => parseCodexRolloutLine(JSON.stringify({ type, payload }));
  const meta = parse({ agent_nickname: 'explorer', agent_role: 'researcher', model: 'mock' }, 'session_meta');
  assert.equal(meta?.name, 'explorer');
  assert.equal(meta?.role, 'researcher');
  assert.equal(meta?.model, 'mock');
  const command = parse({ type: 'function_call', name: 'exec_command', arguments: '{"command":"npm test"}' });
  assert.equal(command?.isCommand, true);
  assert.match(command?.title ?? '', /npm test/);
  const edit = parse({ type: 'custom_tool_call', name: 'apply_patch', arguments: JSON.stringify({ patch: '*** Begin Patch\n*** Update File: src/file.ts\n*** End Patch' }) });
  assert.equal(edit?.isFileEdit, true);
  assert.match(edit?.title ?? '', /file.ts/);
  assert.equal(parse({ type: 'reasoning', summary: [{ text: 'Thinking carefully' }] })?.kind, 'reasoning');
  assert.equal(parse({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done' }] })?.resultSummary, 'Done');
  const complete = parse({ type: 'task_complete', last_agent_message: 'Finished' }, 'event_msg');
  assert.equal(complete?.completed, true);
  assert.equal(complete?.resultSummary, 'Finished');
});

test('L2 exec counts as a command and strips the Windows PowerShell wrapper', () => {
  const cmd = String.raw`"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -Command "git status"`;
  const activity = parseCodexRolloutLine(JSON.stringify({
    type: 'response_item', payload: { type: 'function_call', name: 'exec', arguments: JSON.stringify({ cmd }) },
  }));
  assert.equal(activity.isCommand, true);
  assert.equal(activity.title, 'Run: git status');
  assert.equal(activity.detail, 'git status');
});

test('L1 and L2 collaboration summaries redact Fernet payloads, including result text', () => {
  const message = '检查完成 gAAAAAB' + 'Ab9_-'.repeat(180) + '==';
  for (const [name, args, summary] of [
    ['spawn_agent', { task_name: 'review', message }, '派发子代理：review'],
    ['send_message', { target: 'review', message }, '向 review 发送协作消息'],
  ]) {
    const payload = { type: 'function_call', name, arguments: JSON.stringify(args) };
    const activity = parseCodexRolloutLine(JSON.stringify({ type: 'response_item', payload }));
    assert.equal(activity.title, summary);
    assert.equal(activity.detail, summary);
    assert.ok(activity.detail.length <= 500);
    assert.doesNotMatch(JSON.stringify(activity), /gAAAAAB/);
    const parent = parseCodexJsonLine(JSON.stringify({
      type: 'item.completed', item: { type: 'collab_tool_call', tool: name, ...args },
    }));
    assert.equal(parent.timelineEvent.detail, summary);
    assert.doesNotMatch(JSON.stringify(parent.subagentUpdate), /gAAAAAB/);
  }
  // Also cover tokens shorter than the generic long-string redaction threshold.
  const result = parseCodexRolloutLine(JSON.stringify({
    type: 'response_item', payload: { type: 'message', role: 'assistant', content: message + ' gAAAAAB' + 'x'.repeat(90) + '。'.repeat(600) },
  }));
  assert.match(result.resultSummary, /^检查完成 \[encrypted\]/);
  assert.ok(result.detail.length <= 500);
  assert.doesNotMatch(JSON.stringify(result), /gAAAAAB/);
});

test('cleanCommandDisplay removes shell wrappers while preserving quoted arguments', () => {
  for (const raw of [
    String.raw`"C:\Program Files\PowerShell\7\pwsh.exe" -NoProfile -Command "npm test"`,
    'cmd.exe /d /s /c "npm test"',
    "/bin/bash -lc 'npm test'",
    'powershell.exe -Command "cmd /c npm test"',
  ]) assert.equal(cleanCommandDisplay(raw), 'npm test');
  const direct = '"tools/my runner" "file with spaces"';
  assert.equal(cleanCommandDisplay(direct), direct);
});

test('E2E tracks L1 and L2 subagent state without leaking filesystem paths', async () => {
  const workspaceDir = makeTempGitWorkspace();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-subagent-data-'));
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-isolated-home-'));
  try {
    const engine = new OrchestratorEngine(dataDir, MOCK_CODEX);
    engine.saveProfile({ id: 'subagent-test', name: 'Subagent test', providerType: 'relay', codexHome, useOutputSchema: false, reworkStrategy: 'always_fresh' }, true);
    const mission = engine.createMission({ title: 'Subagent tracking', goal: 'SIMULATE_SUBAGENT', workspacePath: workspaceDir, tasks: [{ title: 'Track child agent', description: 'SIMULATE_SUBAGENT' }] });
    const task = mission.tasks[0];
    await engine.dispatchCodex({ missionId: mission.id, taskId: task.id, instructions: 'SIMULATE_SUBAGENT' });
    const result = await engine.waitForCodex(mission.id, task.id, 30);
    assert.equal(result.finished, true);
    const state = result.codexRun?.subagents?.[0];
    assert.ok(state);
    assert.equal(state.name, 'explorer');
    assert.equal(state.role, 'explorer');
    assert.equal(state.prompt, 'Inspect the repository and make a small change.');
    assert.equal(state.status, 'closed');
    assert.match(state.resultSummary ?? '', /finished the requested inspection/i);
    assert.equal(state.rolloutTracked, true);
    assert.equal(state.commandCount, 2);
    assert.ok(state.fileEditCount >= 1);
    assert.ok(state.recentActivities.some((activity) => activity.title === 'Run: git status'));
    assert.doesNotMatch(JSON.stringify(state), /agy-codex-isolated-home|[A-Z]:\\Users\\|\\\\Users\\/i);
  } finally {
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
});

test('E2E loop: Dispatch R1 -> Independent Verify Fails -> Brain Rejects -> Auto-Resume R2 -> Verify Passes -> Approve -> Advance Queue', async () => {
  const workspaceDir = makeTempGitWorkspace();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-data-'));

  try {
    const engine = new OrchestratorEngine(dataDir, MOCK_CODEX);
    const mission = engine.createMission({
      title: 'Build calc helper',
      goal: 'Implement add(a, b) accurately and verify with node check.',
      workspacePath: workspaceDir,
      maxRoundsPerTask: 3,
      verificationCommands: [
        'node -e "import(\'./calc.mjs\').then(m => { if (m.add(2, 3) !== 5) process.exit(1); })"',
      ],
      tasks: [
        {
          title: 'Implement add function',
          description: 'Create calc.mjs exporting add(a, b).',
          acceptanceCriteria: ['add(2, 3) returns 5'],
          targetFiles: ['calc.mjs'],
          executorChecks: ['node --check calc.mjs'],
        },
        {
          title: 'Follow-up subtask',
          description: 'Verify queue advances.',
          acceptanceCriteria: ['Queued cleanly'],
          executorChecks: ['node --check calc.mjs'],
        },
      ],
    });

    const task1 = mission.tasks[0];
    const task2 = mission.tasks[1];

    // Round 1: dispatch mock Codex (produces buggy add: a + b + 1)
    await engine.dispatchCodex({
      missionId: mission.id,
      taskId: task1.id,
      instructions: 'Implement add(a, b) in calc.mjs.',
    });

    const wait1 = await engine.waitForCodex(mission.id, task1.id, 30);
    assert.equal(wait1.finished, true);
    assert.equal(wait1.taskStatus, 'in_review');
    assert.equal(wait1.codexSessionId, 'sess-mock-12345');
    assert.equal(wait1.evidenceSummary?.filesChangedCount, 1);
    const initial = task1.rounds[0].promptSent;
    assert.match(initial, /## Target Scope \(Advisory\)\n- calc\.mjs/);
    assert.match(initial, /## Fast Targeted Checks \(Executor\)\n- `node --check calc\.mjs`/);
    assert.doesNotMatch(initial, /Expected Verification Commands|Previous Subtask Handoff/);
    assert.ok(!initial.includes(mission.config.verificationCommands[0]));

    // Independent verification catches the bug (exit code 1, no syntax error)!
    const ver1 = await engine.runVerification(mission.id, task1.id);
    assert.equal(ver1.ran, true);
    assert.equal(ver1.allPassed, false);
    assert.equal(ver1.results[0].exitCode, 1);
    assert.equal(ver1.results[0].stderrTail.trim(), '');

    const pkg1 = engine.getReviewPackage({ missionId: mission.id, taskId: task1.id });
    assert.match(pkg1.round.diffPatch, /return a \+ b \+ 1/);
    assert.equal(pkg1.round.codexRun.structuredReport?.status, 'completed');

    // Brain rejects Round 1 -> auto-dispatches Round 2 via `codex exec resume`
    fs.writeFileSync(path.join(workspaceDir, 'unrelated.txt'), 'Already dirty before rework');
    const review1 = await engine.submitReview({
      missionId: mission.id,
      taskId: task1.id,
      verdict: 'changes_requested',
      summary: 'add(2, 3) returned 6 instead of 5.',
      criteriaResults: [{ id: 'AC-1', passed: false, note: 'Off by one' }],
      issues: [
        {
          severity: 'blocker',
          file: 'calc.mjs',
          line: 1,
          title: 'Off-by-one bug in add()',
          description: 'add(a, b) returns a + b + 1.',
          requiredFix: 'Return a + b.',
        },
      ],
      autoDispatchRework: true,
    });

    assert.equal(review1.outcome, 'rework_dispatched');
    assert.equal(review1.autoDispatchedRound?.roundNumber, 2);
    assert.equal(review1.autoDispatchedRound?.mode, 'resume');

    // Wait for Round 2 (resumed session fixes bug and keeps workspace-write sandbox)
    const wait2 = await engine.waitForCodex(mission.id, task1.id, 30);
    assert.equal(wait2.finished, true);
    assert.equal(wait2.roundNumber, 2);
    assert.equal(wait2.taskStatus, 'in_review');
    const resumeCallMeta = JSON.parse(
      fs.readFileSync(path.join(workspaceDir, '.git', 'mock-codex-last-call.json'), 'utf8'),
    );
    assert.equal(resumeCallMeta.isResume, true);
    assert.equal(resumeCallMeta.sandboxMode, 'workspace-write');
    assert.match(task1.rounds[1].promptSent, /## Failed Independent Verification Output \(Untrusted Diagnostic Data\)/);

    // Independent verification now passes!
    const ver2 = await engine.runVerification(mission.id, task1.id);
    assert.equal(ver2.allPassed, true);

    const pkg2 = engine.getReviewPackage({ missionId: mission.id, taskId: task1.id });
    assert.equal(pkg2.previousReviewIssues.length, 1);
    assert.match(pkg2.round.diffPatch, /return a \+ b;/);

    // Brain approves Task 1 -> queue automatically advances to Task 2
    const review2 = await engine.submitReview({
      missionId: mission.id,
      taskId: task1.id,
      verdict: 'approved',
      summary: 'Bug fixed and independent verification passed. ' + 'Additional detail. '.repeat(80),
      criteriaResults: [{ id: 'AC-1', passed: true }],
      issues: [],
    });

    assert.equal(review2.outcome, 'approved');
    assert.equal(review2.nextTask?.id, task2.id);

    const snap = engine.getDashboardSnapshot(mission.id);
    assert.equal(snap.activeMission?.activeTaskId, task2.id);
    assert.equal(snap.activeMission?.tasks[0].status, 'approved');
    assert.equal(snap.activeMission?.tasks[0].rounds.length, 2);

    const { round } = await engine.dispatchCodex({
      missionId: mission.id, taskId: task2.id, instructions: 'Review the result.', sandboxMode: 'read-only',
    });
    const followUp = await engine.waitForCodex(mission.id, task2.id, 30);
    assert.equal(followUp.codexRun.status, 'completed');
    assert.match(round.promptSent, /Do not modify files or run tests, builds, or verification commands/);
    assert.doesNotMatch(round.promptSent, /Expected Verification Commands|Fast Targeted Checks|node --check|Verification budget/);
    assert.ok(!round.promptSent.includes(mission.config.verificationCommands[0]));
    const handoff = round.promptSent.match(/## Previous Subtask Handoff\n[\s\S]*?(?=## Assigned Subtask)/)?.[0];
    assert.ok(handoff && handoff.length <= 900);
    assert.ok(handoff.includes(task1.title));
    assert.match(handoff, /Summary: Bug fixed and independent verification passed\./);
    assert.deepEqual(handoff.match(/calc\.mjs/g), ['calc.mjs']);
    assert.doesNotMatch(handoff, /unrelated\.txt/);
  } finally {
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Circuit breaker pauses auto-rework when maxRoundsPerTask is reached and supports human extend', async () => {
  const workspaceDir = makeTempGitWorkspace();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-cb-'));

  try {
    const engine = new OrchestratorEngine(dataDir, MOCK_CODEX);
    const mission = engine.createMission({
      title: 'Circuit breaker test',
      goal: 'Ensure infinite rework loops are halted.',
      workspacePath: workspaceDir,
      maxRoundsPerTask: 2,
      tasks: [
        {
          title: 'Stubborn bug task',
          description: 'FAIL_FOREVER test case',
          acceptanceCriteria: ['Must pass'],
        },
      ],
    });
    const task = mission.tasks[0];

    await engine.dispatchCodex({
      missionId: mission.id,
      taskId: task.id,
      instructions: 'FAIL_FOREVER',
    });
    await engine.waitForCodex(mission.id, task.id, 30);

    // Round 1 rejected -> dispatches Round 2
    const r1 = await engine.submitReview({
      missionId: mission.id,
      taskId: task.id,
      verdict: 'changes_requested',
      summary: 'Still wrong (FAIL_FOREVER)',
      issues: [
        {
          severity: 'blocker',
          file: 'calc.mjs',
          title: 'Wrong operator',
          description: 'Subtracts instead of adds',
          requiredFix: 'Use +',
        },
      ],
    });
    assert.equal(r1.outcome, 'rework_dispatched');
    await engine.waitForCodex(mission.id, task.id, 30);

    // Round 2 rejected -> hits maxRoundsPerTask (2) -> circuit breaker triggers!
    const r2 = await engine.submitReview({
      missionId: mission.id,
      taskId: task.id,
      verdict: 'changes_requested',
      summary: 'Still failing after 2 rounds',
      issues: [
        {
          severity: 'blocker',
          file: 'calc.mjs',
          title: 'Still wrong',
          description: 'Did not fix',
          requiredFix: 'Use +',
        },
      ],
    });
    assert.equal(r2.outcome, 'circuit_breaker_triggered');
    assert.equal(r2.circuitBreakerTriggered, true);
    assert.equal(engine.store.getMission(mission.id)?.status, 'needs_human');
    assert.equal(engine.store.getTask(mission.id, task.id).task.status, 'blocked_max_rounds');

    // Human extends rounds by +2
    const ext = await engine.handleHumanAction({
      missionId: mission.id,
      taskId: task.id,
      action: 'extend_rounds',
      extraRounds: 2,
      note: 'Try once more with explicit hint',
    });
    assert.equal(ext.maxRoundsPerTask, 4);
    assert.equal(engine.store.getTask(mission.id, task.id).task.status, 'changes_requested');
  } finally {
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Relay profile disables --output-schema, auto-falls back when resume fails, and Official profile isolates CODEX_HOME', async () => {
  const workspaceDir = makeTempGitWorkspace();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-profiles-'));

  try {
    const engine = new OrchestratorEngine(dataDir, MOCK_CODEX);

    // Default should include built-in relay-compat and official presets
    const list = engine.listProfiles();
    assert.equal(list.defaultProfileId, 'relay-compat');
    assert.ok(list.profiles.some((p) => p.id === 'official'));

    // 1) Test Relay profile: no --output-schema + resume failure auto-fallback to fresh_retry
    const relayMission = engine.createMission({
      title: 'Relay fallback test',
      goal: 'Verify relay works without output-schema and falls back on resume failure.',
      workspacePath: workspaceDir,
      profileId: 'relay-compat',
      tasks: [
        {
          title: 'Build add',
          description: 'Create calc.mjs',
          acceptanceCriteria: ['add(2,3) === 5'],
        },
      ],
    });
    const t1 = relayMission.tasks[0];

    await engine.dispatchCodex({
      missionId: relayMission.id,
      taskId: t1.id,
      instructions: 'Implement add(a, b).',
    });
    const w1 = await engine.waitForCodex(relayMission.id, t1.id, 30);
    assert.equal(w1.finished, true);
    assert.equal(w1.codexRun?.useOutputSchema, false);
    // Fenced JSON block should still be parsed cleanly into structuredReport!
    assert.equal(w1.codexRun?.structuredReport?.status, 'completed');

    const call1 = JSON.parse(fs.readFileSync(path.join(workspaceDir, '.git', 'mock-codex-last-call.json'), 'utf8'));
    assert.equal(call1.hasOutputSchema, false);

    // Trigger rework with SIMULATE_RELAY_RESUME_FAIL so mock fails `exec resume` and runner falls back to `fresh_retry`
    const rev1 = await engine.submitReview({
      missionId: relayMission.id,
      taskId: t1.id,
      verdict: 'changes_requested',
      summary: 'SIMULATE_RELAY_RESUME_FAIL — fix off by one',
      issues: [
        {
          severity: 'blocker',
          file: 'calc.mjs',
          title: 'Off by one',
          description: 'Wrong formula',
          requiredFix: 'Return a + b',
        },
      ],
    });
    assert.equal(rev1.outcome, 'rework_dispatched');

    const w2 = await engine.waitForCodex(relayMission.id, t1.id, 30);
    assert.equal(w2.finished, true);
    assert.equal(w2.taskStatus, 'in_review');
    assert.equal(w2.codexRun?.fallbackTriggered, 'resume_to_fresh_retry');
    assert.match(fs.readFileSync(path.join(workspaceDir, 'calc.mjs'), 'utf8'), /return a \+ b;/);

    // 2) Test Official custom profile with isolated CODEX_HOME, -p profile, and auto schema fallback
    engine.saveProfile(
      {
        id: 'official-custom',
        name: 'Official Plus Isolated',
        providerType: 'official',
        codexHome: path.join(dataDir, 'official-home'),
        codexCliProfile: 'plus',
        useOutputSchema: true,
        reworkStrategy: 'auto_resume',
      },
      true,
    );
    assert.equal(engine.listProfiles().defaultProfileId, 'official-custom');

    const offMission = engine.createMission({
      title: 'Official profile test',
      goal: 'Verify official profile forwards CODEX_HOME, -p, and --output-schema.',
      workspacePath: workspaceDir,
      tasks: [
        {
          title: 'Run with official profile',
          description: 'FORCE_GOOD',
          acceptanceCriteria: ['Works with official profile'],
        },
      ],
    });
    await engine.dispatchCodex({
      missionId: offMission.id,
      taskId: offMission.tasks[0].id,
      instructions: 'FORCE_GOOD',
    });
    const w3 = await engine.waitForCodex(offMission.id, offMission.tasks[0].id, 30);
    assert.equal(w3.finished, true);
    const call3 = JSON.parse(fs.readFileSync(path.join(workspaceDir, '.git', 'mock-codex-last-call.json'), 'utf8'));
    assert.equal(call3.hasOutputSchema, true);
    assert.equal(call3.cliProfile, 'plus');
    assert.equal(call3.codexHome, path.join(dataDir, 'official-home'));
  } finally {
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('mission model overrides profile model and clearing both omits the Codex -m option', async () => {
  const workspaceDir = makeTempGitWorkspace();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-model-'));

  try {
    const engine = new OrchestratorEngine(dataDir, MOCK_CODEX);
    const profiles = engine.setProfileModel('relay-compat', 'profile-model');
    assert.equal(profiles.profiles.find((profile) => profile.id === 'relay-compat')?.model, 'profile-model');

    const mission = engine.createMission({
      title: 'Model selection test',
      goal: 'Verify mission-level Codex model selection.',
      workspacePath: workspaceDir,
      tasks: [
        {
          title: 'Run with selected model',
          description: 'FORCE_GOOD',
          acceptanceCriteria: ['The selected model is passed to Codex CLI'],
        },
      ],
    });
    const task = mission.tasks[0];

    const selected = engine.setModel({ missionId: mission.id, model: '  gpt-5.3-codex  ' });
    assert.equal(selected.model, 'gpt-5.3-codex');
    assert.equal(engine.store.getMission(mission.id)?.config.model, 'gpt-5.3-codex');
    const reloadedEngine = new OrchestratorEngine(dataDir, MOCK_CODEX);
    assert.equal(reloadedEngine.store.getMission(mission.id)?.config.model, 'gpt-5.3-codex');
    assert.equal(reloadedEngine.listProfiles().profiles.find((profile) => profile.id === 'relay-compat')?.model, 'profile-model');

    await engine.dispatchCodex({ missionId: mission.id, taskId: task.id, instructions: 'FORCE_GOOD' });
    await engine.waitForCodex(mission.id, task.id, 30);
    let call = JSON.parse(fs.readFileSync(path.join(workspaceDir, '.git', 'mock-codex-last-call.json'), 'utf8'));
    assert.equal(call.model, 'gpt-5.3-codex');

    engine.setProfileModel('relay-compat', '   ');
    const cleared = engine.setModel({ missionId: mission.id, model: '' });
    assert.equal(cleared.model, undefined);
    assert.equal(engine.store.getMission(mission.id)?.config.model, undefined);
    assert.equal(engine.listProfiles().profiles.find((profile) => profile.id === 'relay-compat')?.model, undefined);

    await engine.dispatchCodex({ missionId: mission.id, taskId: task.id, instructions: 'FORCE_GOOD' });
    await engine.waitForCodex(mission.id, task.id, 30);
    call = JSON.parse(fs.readFileSync(path.join(workspaceDir, '.git', 'mock-codex-last-call.json'), 'utf8'));
    assert.equal(call.model, null);
  } finally {
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('inspectCodexEnvironment discovers provider name, base_url, and cached models without exposing secrets', () => {
  const fakeCodexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-home-'));
  try {
    fs.writeFileSync(
      path.join(fakeCodexHome, 'config.toml'),
      [
        'model = "gpt-5.4-codex"',
        'model_provider = "my_relay"',
        '',
        '[model_providers.my_relay]',
        'name = "StarRelay Pro"',
        'base_url = "https://api.starrelay.example/v1"',
        'env_key = "STAR_RELAY_KEY"',
        'api_key = "sk-should-never-be-exposed-1234567890"',
        '',
        '[profiles.fast]',
        'model = "gpt-5.4-mini"',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(fakeCodexHome, 'models_cache.json'),
      JSON.stringify({
        models: [
          { slug: 'gpt-5.4-codex', display_name: 'GPT-5.4 Codex', visibility: 'list' },
          { slug: 'gpt-5.4', display_name: 'GPT-5.4', visibility: 'list' },
          { slug: 'hidden-internal', display_name: 'Hidden', visibility: 'hide' },
        ],
      }),
      'utf8',
    );

    const env = inspectCodexEnvironment(fakeCodexHome);
    assert.equal(env.hasConfig, true);
    assert.equal(env.activeProviderName, 'StarRelay Pro');
    assert.equal(env.activeBaseUrl, 'https://api.starrelay.example/v1');
    assert.equal(env.activeModel, 'gpt-5.4-codex');
    assert.equal(env.inferredProviderType, 'relay');
    assert.deepEqual(env.cliProfiles, ['fast']);
    assert.equal(env.cachedModels.length, 2);
    assert.ok(!JSON.stringify(env).includes('sk-should-never-be-exposed'));

    // Also verify Official direct ChatGPT login + reasoning effort auto-detection
    const officialHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-official-'));
    try {
      fs.writeFileSync(
        path.join(officialHome, 'config.toml'),
        'model = "gpt-5.4"\nmodel_reasoning_effort = "xhigh"\n',
        'utf8',
      );
      fs.writeFileSync(
        path.join(officialHome, 'auth.json'),
        JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'never-expose' } }),
        'utf8',
      );
      const offEnv = inspectCodexEnvironment(officialHome);
      assert.equal(offEnv.inferredProviderType, 'official');
      assert.equal(offEnv.activeProviderName, 'ChatGPT 官方直连');
      assert.equal(offEnv.activeReasoningEffort, 'xhigh');
      assert.ok(!JSON.stringify(offEnv).includes('never-expose'));
    } finally {
      fs.rmSync(officialHome, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(fakeCodexHome, { recursive: true, force: true });
  }
});

test('parseRateLimitReset parses reset timestamps and transient reconnect error is cleared on turn.completed', async () => {
  const fullReset = parseRateLimitReset("You've hit your usage limit. Please try again at Dec 10th, 2026 1:26 AM.");
  assert.ok(fullReset && fullReset.startsWith('2026-12-'));
  const clockReset = parseRateLimitReset("You've hit your usage limit. Try again at 11:45 PM");
  assert.ok(clockReset && !Number.isNaN(Date.parse(clockReset)));
  assert.equal(parseRateLimitReset('Normal syntax error'), undefined);

  const workspaceDir = makeTempGitWorkspace();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-reconnect-'));
  try {
    const engine = new OrchestratorEngine(dataDir, MOCK_CODEX);
    const mission = engine.createMission({
      title: 'Reconnect resilience test',
      goal: 'Ensure transient reconnect error does not linger after turn.completed.',
      workspacePath: workspaceDir,
      tasks: [
        {
          title: 'Handle reconnect smoothly',
          description: 'FORCE_GOOD SIMULATE_RECONNECT_ERROR',
          acceptanceCriteria: ['No stale error on completed round'],
        },
      ],
    });
    const task = mission.tasks[0];
    await engine.dispatchCodex({
      missionId: mission.id,
      taskId: task.id,
      instructions: 'FORCE_GOOD SIMULATE_RECONNECT_ERROR',
    });
    const waited = await engine.waitForCodex(mission.id, task.id, 30);
    assert.equal(waited.finished, true);
    assert.equal(waited.codexRun?.status, 'completed');
    assert.equal(waited.codexRun?.error, undefined);

    const call = JSON.parse(fs.readFileSync(path.join(workspaceDir, '.git', 'mock-codex-last-call.json'), 'utf8'));
    assert.ok(call.configOverrides.includes('approval_policy="never"'));
  } finally {
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('dashboard review, artifacts and run warnings', async (t) => {
  // The edge renderer avoids leaving the browser renderer's MessageChannel open in Node.
  const { outputFiles } = await build({
    stdin: {
      resolveDir: path.resolve(__dirname, '../src/ui'),
      contents: `
        export { classifyRunError, extractVisualArtifacts, formatMissionBreakdown, formatMissionMetrics } from './plainText';
        export { StageDetailPanel } from './components/StageDetailPanel';
        export { DualAgentHeader } from './components/DualAgentHeader';
        export { HumanControls } from './components/HumanControls';
        export { TaskQueueBar } from './components/TaskQueueBar';
        export { WorkflowStage } from './components/WorkflowStage';
        export { createElement } from 'react';
        export { renderToStaticMarkup } from 'react-dom/server.edge';
      `,
    },
    bundle: true, write: false, format: 'esm', minify: true,
  });
  const ui = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
  const render = (component, props) => ui.renderToStaticMarkup(ui.createElement(component, props));

  await t.test('extractVisualArtifacts accepts only local relative images and deduplicates paths', () => {
    const paths = ui.extractVisualArtifacts({ codexRun: {
      structuredReport: { files_changed: ['./art\\chart.png', 'art/chart.png', '../escape.jpg', 'C:\\out\\file.png', '/abs.png'] },
      lastMessage: '[预览](art/final%20view.jpg) http://example.test/a.png [remote.png](https://example.test/b.jpg) art/../bad.jpg D:/dir/bad.png',
    } });
    assert.deepEqual(paths, ['art/chart.png', 'art/final view.jpg']);
  });

  await t.test('read-only evidence and delivery show the review body and image button', () => {
    const round = {
      roundNumber: 1, mode: 'initial', evidence: { filesChanged: [], verificationRuns: [] },
      codexRun: { sandboxMode: 'read-only', lastMessage: '审查结论见 art/review.png', structuredReport: { summary: '摘要' } },
    };
    const task = { index: 0, title: 'Review', rounds: [round] };
    for (const step of [4, 6]) {
      const html = render(ui.StageDetailPanel, { round, task, step, liveStep: 6 });
      assert.match(html, /审查结论见 art\/review\.png/);
      assert.match(html, /aria-label="打开 art\/review\.png"/);
    }
  });

  await t.test('silence and high usage warnings respect time and incremental token thresholds', () => {
    const now = Date.now();
    t.mock.method(Date, 'now', () => now);
    function header(elapsed, idle, tokens) {
      const codexRun = {
        status: 'running', currentActivity: 'Running', startedAt: new Date(now - elapsed * 1000).toISOString(),
        lastActivityAt: new Date(now - idle * 1000).toISOString(),
        tokenUsage: { totalTokens: 12_000_000 }, incrementalTokenUsage: { totalTokens: tokens },
      };
      const activeTask = { rounds: [{ roundNumber: 2, codexRun }] };
      const mission = { tasks: [activeTask], brainState: { phase: 'monitoring' }, config: { maxRoundsPerTask: 3 } };
      return render(ui.DualAgentHeader, { mission, activeTask });
    }
    assert.doesNotMatch(header(899, 179, 9_999_999), /已静默|消耗较高/);
    assert.match(header(899, 180, 0), /已静默/);
    assert.match(header(900, 0, 0), /消耗较高/);
    assert.match(header(60, 0, 10_000_000), /消耗较高/);
  });

  await t.test('P0+P1 UI renders plain error banner, channel-switch retry, brain takeover badge, mission totals, and incremental diff split', () => {
    const balanceErr = ui.classifyRunError('unexpected status 403 Forbidden: insufficient balance');
    assert.equal(balanceErr?.title, '中转站或账户余额不足');
    assert.equal(balanceErr?.isChannelError, true);
    assert.equal(ui.classifyRunError('401 Unauthorized: invalid_api_key')?.isChannelError, true);
    assert.equal(ui.classifyRunError('429 Too Many Requests')?.isChannelError, true);
    assert.equal(ui.classifyRunError('502 Bad Gateway')?.isChannelError, true);

    const failedRound = {
      roundNumber: 1,
      mode: 'initial',
      evidence: {
        filesChanged: [
          { path: 'src/new.ts', status: 'modified', additions: 10, deletions: 2 },
          { path: 'src/prior.ts', status: 'modified', additions: 3, deletions: 1 },
        ],
        thisRoundFiles: ['src/new.ts'],
        priorUnchangedCount: 1,
        verificationRuns: [],
      },
      codexRun: {
        status: 'failed',
        profileId: 'relay-compat',
        providerType: 'relay',
        sandboxMode: 'workspace-write',
        startedAt: '2027-01-02T10:00:00.000Z',
        finishedAt: '2027-01-02T10:01:00.000Z',
        currentActivity: 'Failed (exit 1)',
        error: 'unexpected status 403 Forbidden: insufficient balance',
        tokenUsage: { inputTokens: 100_000, cachedInputTokens: 90_000, outputTokens: 2_000, totalTokens: 102_000 },
      },
    };
    const failedTask = {
      id: 't1', index: 0, title: 'Subtask 1', status: 'failed', currentRound: 1,
      acceptanceCriteria: [], rounds: [failedRound],
    };
    const mission = {
      id: 'm1', title: 'Test', status: 'running',
      brainState: { phase: 'waiting_user', message: 'Wait' },
      config: { maxRoundsPerTask: 3, sandboxMode: 'workspace-write', profileId: 'relay-compat' },
      tasks: [failedTask],
    };

    const headerHtml = render(ui.DualAgentHeader, { mission, activeTask: failedTask, providerName: 'Relay', model: 'gpt-5' });
    assert.match(headerHtml, /中转站或账户余额不足/);
    assert.match(headerHtml, /insufficient balance/);

    const controlsHtml = render(ui.HumanControls, {
      task: failedTask,
      maxRounds: 3,
      busy: false,
      canMessageBrain: true,
      profiles: [
        { id: 'relay-compat', name: 'Relay', providerType: 'relay' },
        { id: 'official', name: 'Official', providerType: 'official' },
      ],
      currentProfileId: 'relay-compat',
      onStopCodex: () => {},
      onAction: async () => true,
    });
    assert.match(controlsHtml, /重试本轮/);
    assert.match(controlsHtml, /切「OpenAI 官方直连」重试/);

    const stageDiffHtml = render(ui.StageDetailPanel, {
      round: failedRound,
      task: failedTask,
      detail: { round: failedRound, events: [], diffPatch: '+hello' },
      step: 4,
      liveStep: 4,
    });
    assert.match(stageDiffHtml, /本轮改动文件（1）/);
    assert.match(stageDiffHtml, /前置任务未改动脏文件（1 个，已从本轮 Diff 过滤）/);

    const takeoverTask = {
      ...failedTask,
      status: 'approved',
      rounds: [{
        ...failedRound,
        review: { verdict: 'approved', summary: 'Brain completed directly', criteriaResults: [], issues: [], takenOverByBrain: true },
      }],
    };
    const queueHtml = render(ui.TaskQueueBar, { tasks: [takeoverTask], selectedTaskId: 't1', maxRounds: 3, onSelectTask: () => {} });
    assert.match(queueHtml, /主脑接管/);
    const wfHtml = render(ui.WorkflowStage, { mission: { ...mission, status: 'completed', tasks: [takeoverTask] }, activeTask: takeoverTask });
    assert.match(wfHtml, /主脑接管通过/);

    const missionMetrics = ui.formatMissionMetrics(mission);
    assert.match(missionMetrics ?? '', /累计耗时 1m 0s/);
    assert.match(missionMetrics ?? '', /累计消耗 102\.0k tokens（缓存 90%）/);
    assert.match(ui.formatMissionBreakdown(mission) ?? '', /#1 Subtask 1: 1 轮/);
  });
});

for (const extraFiles of [0, 81]) {
  test(`Git without HEAD isolates round changes with ${extraFiles} extra untracked files`, async (t) => {
    const root = tempDir(t);
    execFileSync('git', ['init'], { cwd: root, stdio: 'ignore' });
    const write = (name, content) => fs.writeFileSync(path.join(root, name), content);
    write('preexisting.uasset', Buffer.from([0, 1, 2]));
    write('modified_pre.txt', 'before');
    for (let i = 0; i < extraFiles; i++) write(`000-${i}.txt`, 'unchanged');
    const baseline = await captureGitBaseline(root);
    assert.equal(baseline.isGitRepo, true);
    assert.equal(baseline.baseHead, undefined);
    assert.ok(baseline.untrackedSnapshot['preexisting.uasset']);
    write('modified_pre.txt', 'updated during this round');
    write('added_in_round.txt', 'new');
    const patch = path.join(root, '.git', 'round.patch');
    const evidence = await collectGitEvidence(root, baseline, patch, fs.writeFileSync);
    assert.deepEqual(evidence.filesChanged.map((file) => file.path).sort(), ['added_in_round.txt', 'modified_pre.txt']);
    assert.doesNotMatch(fs.readFileSync(patch, 'utf8'), /preexisting\.uasset/);
    if (extraFiles) {
      assert.equal(evidence.gitStatusBefore.length, 81);
      assert.equal(evidence.gitStatusBefore.at(-1), '... (+3 more entries)');
      assert.equal(evidence.gitStatusAfter.length, 81);
      assert.equal(evidence.gitStatusAfter.at(-1), '... (+4 more entries)');
    }
  });
}

test('event offsets, tails and counts stay consistent across internal and external JSONL appends', (t) => {
  const store = new OrchestratorStore(tempDir(t));
  const file = store.getRoundEventsPath('mission', 0, 1);
  const events = ['开始', '检查', '完成', '交付'].map((title, i) => ({
    id: String(i), ts: new Date(i).toISOString(), actor: 'codex', kind: 'status', title,
  }));
  function check(expected) {
    const total = expected.length;
    assert.equal(store.countEvents(file), total);
    assert.deepEqual(store.readEvents(file), { events: expected, total });
    assert.deepEqual(store.readEvents(file, 1, 2), { events: expected.slice(1, 3), total });
    assert.deepEqual(store.readTailEvents(file, 2), { events: expected.slice(-2), total });
  }
  check([]);
  store.appendEvent(file, events[0]);
  check(events.slice(0, 1));
  fs.appendFileSync(file, JSON.stringify(events[1]) + '\n');
  check(events.slice(0, 2));
  const line = Buffer.from(JSON.stringify(events[2]) + '\n');
  const split = line.indexOf('完') + 1;
  fs.appendFileSync(file, line.subarray(0, split));
  assert.deepEqual(store.readEvents(file, 2).events, []);
  fs.appendFileSync(file, line.subarray(split));
  store.appendEvent(file, events[3]);
  check(events);
  fs.truncateSync(file);
  check([]);
});

function roundFixture(t) {
  const root = makeTempGitWorkspace();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-round-'));
  const engine = new OrchestratorEngine(dataDir, MOCK_CODEX);
  const targets = [];
  t.after(async () => {
    try {
      for (const { missionId, taskId } of targets) {
        if (engine.store.getMission(missionId)) await engine.waitForCodex(missionId, taskId, 10);
      }
    } finally {
      for (const dir of [root, dataDir]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  function create(workspacePath = root) {
    const mission = engine.createMission({
      title: 'Round lifecycle', goal: 'Implement add', workspacePath,
      tasks: [{ title: 'Add', description: 'Create calc.mjs', acceptanceCriteria: ['Adds two numbers'] }],
    });
    const target = { missionId: mission.id, taskId: mission.tasks[0].id, instructions: 'FORCE_GOOD' };
    targets.push(target);
    return target;
  }
  return { root, dataDir, engine, create };
}

test('Official clears inherited OPENAI_BASE_URL and model 404 preserves the session with cached suggestions', async (t) => {
  const error = 'unexpected status 404 Not Found: Model "gpt-6.3-astra" is not supported';
  assert.equal(isNonRetryableResumeError(error), true);
  const { root, dataDir, engine, create } = roundFixture(t);
  const home = path.join(dataDir, 'official-home');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'models_cache.json'), JSON.stringify({
    models: [{ slug: 'cached-test-model' }, { slug: 'private-test-model', visibility: 'hidden' }],
  }));
  setTestEnv(t, 'CODEX_HOME', home);
  setTestEnv(t, 'OPENAI_BASE_URL', 'https://relay.invalid/v1');
  engine.setDefaultProfile('official');
  const target = create();
  const { missionId, taskId } = target;
  const lastCall = () => JSON.parse(fs.readFileSync(path.join(root, '.git', 'mock-codex-last-call.json'), 'utf8'));
  await engine.dispatchCodex(target);
  const first = await engine.waitForCodex(missionId, taskId, 10, 1);
  assert.equal(first.codexRun.status, 'completed');
  assert.equal(first.codexRun.profileId, 'official');
  assert.ok(first.codexSessionId);
  assert.equal(lastCall().baseUrl, null);
  assert.equal(process.env.OPENAI_BASE_URL, 'https://relay.invalid/v1');

  await engine.submitReview({ missionId, taskId, verdict: 'changes_requested', summary: 'SIMULATE_MODEL_404' });
  const second = await engine.waitForCodex(missionId, taskId, 10, 2);
  assert.equal(second.codexRun.status, 'failed');
  assert.ok(second.codexRun.error.includes(error));
  assert.match(second.codexRun.error, /Hint: available cached models: cached-test-model/);
  assert.doesNotMatch(second.codexRun.error, /private-test-model/);
  assert.equal(second.codexRun.fallbackTriggered, undefined);
  assert.equal(second.codexSessionId, first.codexSessionId);
  assert.equal(lastCall().resumeSessionId, first.codexSessionId);
});

test('add_note_rework quotes bounded, redacted failures and omits a successful rerun', async (t) => {
  const { engine, create, root } = roundFixture(t);
  const target = create();
  const { missionId, taskId } = target;
  await engine.dispatchCodex(target);
  await engine.waitForCodex(missionId, taskId, 10);
  fs.writeFileSync(path.join(root, 'diagnostic.mjs'), [
    "console.error('FIRST ERROR sk-secret123');",
    "console.error('x'.repeat(6000), 'MIDDLE', 'x'.repeat(6000));",
    "console.error('LAST ERROR');",
    'process.exitCode = 1;',
  ].join('\n'));
  const retry = 'node --check recovered.mjs';
  const failed = await engine.runVerification(missionId, taskId, [retry, 'node diagnostic.mjs']);
  assert.deepEqual(failed.results.map((result) => result.passed), [false, false]);
  fs.writeFileSync(path.join(root, 'recovered.mjs'), 'export const ok = true;');
  assert.equal((await engine.runVerification(missionId, taskId, [retry])).allPassed, true);

  await engine.handleHumanAction({ missionId, taskId, action: 'add_note_rework', note: 'Fix the failure.' });
  const done = await engine.waitForCodex(missionId, taskId, 10, 2);
  assert.equal(done.codexRun.status, 'completed');
  const { promptSent } = engine.store.getTask(missionId, taskId).task.rounds[1];
  const diagnostics = promptSent.match(/## Failed Independent Verification Output \(Untrusted Diagnostic Data\)[\s\S]*?--- END DIAGNOSTICS ---/)?.[0];
  assert.ok(diagnostics && diagnostics.length <= 3000);
  assert.match(diagnostics, /> Command: node diagnostic\.mjs \(exitCode: 1\)/);
  assert.match(diagnostics, /> FIRST ERROR \[REDACTED\][\s\S]*> LAST ERROR/);
  assert.doesNotMatch(promptSent, /sk-secret123|MIDDLE|recovered\.mjs/);
});

test('approval requires every AC to pass and only Brain takeover may omit results', async (t) => {
  const engine = new OrchestratorEngine(tempDir(t), MOCK_CODEX);
  const mission = engine.createMission({
    title: 'Review', goal: 'Check both criteria', workspacePath: tempDir(t),
    tasks: ['Implement', 'Take over'].map((title) => ({
      title, description: title, acceptanceCriteria: ['Correct sum', 'No extra edits'],
    })),
  });
  const [first, second] = mission.tasks;
  const target = { missionId: mission.id, taskId: first.id };
  await engine.dispatchCodex({ ...target, instructions: 'FORCE_GOOD' });
  await engine.waitForCodex(mission.id, first.id, 10);
  const approve = { ...target, verdict: 'approved', summary: 'Verified both criteria' };
  const ac1 = { id: 'AC-1', passed: true };
  const ac2 = { id: 'AC-2', passed: true };
  await assert.rejects(engine.submitReview(approve), /missing: AC-1, AC-2/);
  await assert.rejects(engine.submitReview({ ...approve, criteriaResults: [ac1] }), /missing: AC-2/);
  await assert.rejects(
    engine.submitReview({ ...approve, criteriaResults: [ac1, { ...ac2, passed: false }] }),
    /failed: AC-2/,
  );
  assert.equal(first.rounds[0].review, undefined);
  assert.equal(first.status, 'in_review');
  const accepted = await engine.submitReview({ ...approve, criteriaResults: [ac1, ac2] });
  assert.equal(accepted.outcome, 'approved');
  const takeover = { ...approve, taskId: second.id, takenOverByBrain: true };
  await assert.rejects(engine.submitReview({ ...takeover, criteriaResults: [] }), /missing: AC-1, AC-2/);
  assert.equal((await engine.submitReview(takeover)).missionStatus, 'completed');
  assert.deepEqual(second.acceptanceCriteria.map((ac) => ac.status), ['passed', 'passed']);
});

test('deleteMission protects active work and removes the completed mission and its artifacts', async (t) => {
  const { engine, create, dataDir } = roundFixture(t);
  const target = create();
  const { missionId, taskId } = target;
  const dir = path.join(dataDir, 'missions', missionId);
  await engine.dispatchCodex(target);
  assert.throws(() => engine.deleteMission(missionId), /active or locked/);
  assert.ok(fs.existsSync(dir));
  const { codexRun } = await engine.waitForCodex(missionId, taskId, 10);
  assert.equal(codexRun.status, 'completed');
  const lastActivity = Date.parse(codexRun.lastActivityAt);
  assert.ok(lastActivity >= Date.parse(codexRun.startedAt) && lastActivity <= Date.parse(codexRun.finishedAt));
  const saved = new OrchestratorStore(dataDir).getTask(missionId, taskId).task;
  assert.equal(saved.rounds[0].codexRun.lastActivityAt, codexRun.lastActivityAt);
  await engine.submitReview({
    missionId, taskId, verdict: 'approved', summary: 'Accepted', criteriaResults: [{ id: 'AC-1', passed: true }],
  });
  assert.equal(engine.store.getMission(missionId).status, 'completed');
  assert.equal(engine.deleteMission(missionId), true);
  assert.equal(engine.store.getMission(missionId), undefined);
  assert.equal(fs.existsSync(dir), false);
});

function historyMission(engine, workspacePath, status) {
  const mission = engine.createMission({
    title: 'History', goal: 'Check retention', workspacePath, tasks: [{ title: 'Check', description: 'Check' }],
  });
  mission.status = status;
  engine.store.saveMission(mission);
  return mission.id;
}

test('pruneMissions limits bulk deletion to completed and cancelled missions in the chosen workspace', async (t) => {
  const { engine, create, root, dataDir } = roundFixture(t);
  setTestEnv(t, 'AGY_CODEX_MAX_MISSIONS', '60');
  const completed = historyMission(engine, root, 'completed');
  const cancelled = historyMission(engine, root, 'cancelled');
  const other = historyMission(engine, dataDir, 'completed');
  const pending = historyMission(engine, root, 'needs_human');
  const active = create();
  await engine.dispatchCodex(active);
  const result = engine.pruneMissions({ deleteAllCompleted: true, workspacePath: root });
  assert.deepEqual(result.deletedIds.sort(), [completed, cancelled].sort());
  assert.equal(result.remainingCount, 3);
  const remaining = new OrchestratorStore(dataDir).listMissionSummaries();
  assert.deepEqual(remaining.map((item) => item.id).sort(), [other, pending, active.missionId].sort());
});

test('creating a mission automatically retains the newest eligible history across workspaces', (t) => {
  const root = tempDir(t);
  const engine = new OrchestratorEngine(path.join(root, 'data'), MOCK_CODEX);
  setTestEnv(t, 'AGY_CODEX_MAX_MISSIONS', '1');
  const pending = historyMission(engine, root, 'needs_human');
  const older = historyMission(engine, root, 'completed');
  const newest = historyMission(engine, tempDir(t), 'cancelled');
  assert.ok(engine.store.getMission(older));
  const created = historyMission(engine, root, 'planning');
  assert.equal(fs.existsSync(path.join(engine.store.missionsDir, older)), false);
  assert.deepEqual(engine.store.listMissionSummaries().map((item) => item.id).sort(), [pending, newest, created].sort());
});

test('concurrent dispatches reserve the same task before baseline capture and start only one R1', async (t) => {
  const { engine, create } = roundFixture(t);
  const target = create();
  const results = await Promise.allSettled([engine.dispatchCodex(target), engine.dispatchCodex(target)]);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected']);
  assert.match(results[1].reason.message, /already running/);
  assert.deepEqual(results[0].value.task.rounds.map((r) => r.roundNumber), [1]);
});

test('missions in sibling Git subdirectories share one worktree lock, including Windows case aliases', async (t) => {
  const { root, engine, create } = roundFixture(t);
  const left = path.join(root, 'left');
  const right = path.join(root, 'right');
  fs.mkdirSync(left);
  fs.mkdirSync(right);
  const first = create(left);
  const second = create(right);
  const [owner, blocked] = await Promise.allSettled([engine.dispatchCodex(first), engine.dispatchCodex(second)]);
  assert.equal(owner.status, 'fulfilled');
  assert.equal(blocked.status, 'rejected');
  assert.ok(blocked.reason instanceof WorkspaceBusyError);
  assert.equal(blocked.reason.code, 'workspace_busy');
  assert.equal(blocked.reason.holder.missionId, first.missionId);
  if (process.platform === 'win32') {
    await assert.rejects(engine.dispatchCodex(create(left.toUpperCase())), {
      name: 'WorkspaceBusyError', code: 'workspace_busy',
    });
  }
  await engine.waitForCodex(first.missionId, first.taskId, 10);
  assert.equal((await engine.dispatchCodex(second)).round.roundNumber, 1);
});

test('a live disk lock blocks dispatch and a dead PID is replaced and cleaned up', async (t) => {
  const { root, dataDir, engine, create } = roundFixture(t);
  const target = create();
  const locks = path.join(dataDir, 'locks');
  // Use the real lock format and filename, then remove the in-process reservation.
  const handle = acquireWorkspaceLock({
    dataDir, workspacePath: root, kind: 'codex', missionId: 'other', taskId: 'other-task', roundNumber: 1,
  });
  const file = path.join(locks, fs.readdirSync(locks)[0]);
  const holder = JSON.parse(fs.readFileSync(file, 'utf8'));
  handle.release();
  fs.writeFileSync(file, JSON.stringify({ ...holder, serverPid: process.pid }));
  await assert.rejects(engine.dispatchCodex(target), { name: 'WorkspaceBusyError', code: 'workspace_busy' });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).ownerId, holder.ownerId);

  const deadPid = 999999;
  assert.throws(() => process.kill(deadPid, 0), { code: 'ESRCH' });
  fs.writeFileSync(file, JSON.stringify({ ...holder, serverPid: deadPid }));
  await engine.dispatchCodex(target);
  const current = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(current.missionId, target.missionId);
  assert.equal(current.serverPid, process.pid);
  await engine.waitForCodex(target.missionId, target.taskId, 10);
  assert.deepEqual(fs.readdirSync(locks), []);
});

test('a second store preserves a live round on disk and recovers an orphan as interrupted', async (t) => {
  const { engine, dataDir, create } = roundFixture(t);
  const target = create();
  const { mission, task } = await engine.dispatchCodex(target);
  const running = structuredClone(mission);
  const file = path.join(dataDir, 'missions', mission.id, 'mission.json');
  const before = fs.readFileSync(file, 'utf8');
  const live = new OrchestratorStore(dataDir).getTask(mission.id, task.id);
  assert.equal(live.task.status, 'codex_running');
  assert.equal(live.task.rounds[0].codexRun.status, 'running');
  assert.notEqual(live.mission.status, 'needs_human');
  assert.equal(fs.readFileSync(file, 'utf8'), before);

  await engine.waitForCodex(mission.id, task.id, 10);
  engine.store.saveMission(running);
  const orphan = new OrchestratorStore(dataDir).getTask(mission.id, task.id);
  assert.equal(orphan.task.rounds[0].codexRun.status, 'interrupted');
  assert.equal(orphan.task.status, 'failed');
  assert.equal(orphan.mission.status, 'needs_human');
});

test('verification and manual approval or rework are blocked during execution', async (t) => {
  const { engine, create } = roundFixture(t);
  const { mission, task } = await engine.dispatchCodex(create());
  await assert.rejects(engine.runVerification(mission.id, task.id, ['node -v']), /still running/);
  for (const action of ['force_approve', 'add_note_rework']) {
    await assert.rejects(engine.handleHumanAction({
      missionId: mission.id, taskId: task.id, action, note: 'Please retry',
    }), /still running/);
  }
  assert.equal(task.status, 'codex_running');
  assert.equal(task.rounds.length, 1);
});

test('wait never reports an undispatched task as finished', async (t) => {
  const { engine, create } = roundFixture(t);
  const { missionId, taskId } = create();
  const result = await engine.waitForCodex(missionId, taskId, 0);
  assert.equal(result.finished, false);
  assert.equal(result.notDispatched, true);
  assert.equal(result.timedOut, false);
});

test('wait stays pending through Git evidence collection and binds R1 independently of active R2', async (t) => {
  const { engine, create } = roundFixture(t);
  const target = create();
  const { missionId, taskId } = target;
  const { round } = await engine.dispatchCodex(target);
  let collecting;
  const observe = () => {
    if (round.codexRun.status !== 'collecting_evidence') return;
    engine.store.off('mission:updated', observe);
    collecting = engine.waitForCodex(missionId, taskId, 0, 1);
  };
  engine.store.on('mission:updated', observe);
  const completed = await engine.waitForCodex(missionId, taskId, 10, 1);
  assert.ok(collecting, 'must observe the evidence phase');
  const during = await collecting;
  assert.equal(during.finished, false);
  assert.equal(during.evidenceReady, false);
  assert.equal(completed.evidenceReady, true);
  assert.ok(completed.evidenceSummary.filesChanged.some((file) => file.path === 'calc.mjs'));

  await engine.dispatchCodex(target);
  const r1 = await engine.waitForCodex(missionId, taskId, 0, 1);
  const r2 = await engine.waitForCodex(missionId, taskId, 0, 2);
  assert.equal(r1.roundNumber, 1);
  assert.equal(r1.finished, true);
  assert.equal(r1.codexRun.status, 'completed');
  assert.equal(r2.roundNumber, 2);
  assert.equal(r2.finished, false);
  assert.equal(r2.codexRun.status, 'running');
});

test('resume failure on rate-limit/auth/network error skips blind fresh_retry and preserves session', async () => {
  assert.equal(isNonRetryableResumeError('HTTP 429 Too Many Requests'), true);
  assert.equal(isNonRetryableResumeError('401 Unauthorized: invalid_api_key'), true);
  assert.equal(isNonRetryableResumeError('502 Bad Gateway'), true);
  assert.equal(isNonRetryableResumeError('ECONNRESET socket hang up'), true);
  assert.equal(isNonRetryableResumeError('Error: relay does not support previous_response_id resume'), false);

  const workspaceDir = makeTempGitWorkspace();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-nonretry-'));
  try {
    const engine = new OrchestratorEngine(dataDir, MOCK_CODEX);
    const mission = engine.createMission({
      title: 'Rate limit resume guard',
      goal: 'Ensure rate limit on resume does not double-burn via fresh_retry',
      workspacePath: workspaceDir,
      profileId: 'relay-compat',
      tasks: [{ title: 'Build add', description: 'Create calc.mjs', acceptanceCriteria: ['add works'] }],
    });
    const task = mission.tasks[0];

    await engine.dispatchCodex({
      missionId: mission.id,
      taskId: task.id,
      instructions: 'Implement add(a, b).',
    });
    const w1 = await engine.waitForCodex(mission.id, task.id, 30, 1);
    assert.equal(w1.finished, true);
    const savedSession = engine.store.getTask(mission.id, task.id).task.codexSessionId;
    assert.ok(savedSession, 'Round 1 should record codexSessionId');

    await engine.submitReview({
      missionId: mission.id,
      taskId: task.id,
      verdict: 'changes_requested',
      summary: 'Trigger SIMULATE_RESUME_RATE_LIMIT on rework resume',
      issues: [{ severity: 'major', title: 'Fix', description: 'Needs fix', requiredFix: 'Apply fix' }],
    });
    const w2 = await engine.waitForCodex(mission.id, task.id, 30, 2);
    assert.equal(w2.finished, true);
    assert.equal(w2.codexRun?.status, 'failed');
    assert.equal(w2.codexRun?.mode, undefined);
    assert.equal(w2.codexRun?.fallbackTriggered, undefined);
    assert.ok(w2.codexRun?.limitedUntil, 'Should parse rate-limit reset timestamp');
    assert.equal(
      engine.store.getTask(mission.id, task.id).task.codexSessionId,
      savedSession,
      'Must preserve codexSessionId for future resume once rate limit clears',
    );
    const lastCall = JSON.parse(fs.readFileSync(path.join(workspaceDir, '.git', 'mock-codex-last-call.json'), 'utf8'));
    assert.equal(lastCall.isResume, true, 'Must NOT have spawned a fresh_retry fallback call');
  } finally {
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('collectGitEvidence isolates this-round diff from prior dirty files and fast-paths read-only rounds', async (t) => {
  const workspaceDir = makeTempGitWorkspace();
  t.after(() => fs.rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 3 }));

  // Commit prior.txt, then leave it dirty from an earlier subtask
  fs.writeFileSync(path.join(workspaceDir, 'prior.txt'), 'line 1\n', 'utf8');
  execFileSync('git', ['add', 'prior.txt'], { cwd: workspaceDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'add prior'], { cwd: workspaceDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(workspaceDir, 'prior.txt'), 'line 1\nprior dirty edit\n', 'utf8');

  const baseline = await captureGitBaseline(workspaceDir);

  // Fast read-only check with no new changes skips diff entirely
  let readOnlyPatchWritten = false;
  const roEvidence = await collectGitEvidence(
    workspaceDir,
    baseline,
    'unused.patch',
    () => { readOnlyPatchWritten = true; },
    { readOnly: true },
  );
  assert.equal(readOnlyPatchWritten, false);
  assert.deepEqual(roEvidence.thisRoundFiles, []);
  assert.equal(roEvidence.filesChanged.length, 0);
  assert.match(roEvidence.diffStat, /read-only/i);

  // Now simulate Task 2 touching only round2.txt while prior.txt stays untouched
  fs.writeFileSync(path.join(workspaceDir, 'round2.txt'), 'brand new round 2 content\n', 'utf8');
  let writtenPatch = '';
  const evidence = await collectGitEvidence(
    workspaceDir,
    baseline,
    'round2.patch',
    (_file, content) => { writtenPatch = content; },
  );
  assert.deepEqual(evidence.thisRoundFiles, ['round2.txt']);
  assert.equal(evidence.priorUnchangedCount, 1);
  assert.match(writtenPatch, /round2\.txt/);
  assert.doesNotMatch(writtenPatch, /prior dirty edit/);
});

test('collectGitEvidence warns about scope, new conflict markers and temporary files only for this round', async (t) => {
  const root = makeTempGitWorkspace();
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  fs.writeFileSync(path.join(root, 'prior.tmp'), 'Already present\n');
  const baseline = await captureGitBaseline(root);
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'edit.mjs'), '<<<<<<< HEAD\n');
  fs.writeFileSync(path.join(root, 'src', 'scratch.tmp'), 'Temporary\n');
  fs.appendFileSync(path.join(root, 'README.md'), 'Outside the target directory\n');
  const evidence = await collectGitEvidence(root, baseline, 'unused.patch', () => {}, { targetFiles: ['src'] });
  const warnings = evidence.hygieneWarnings;
  assert.ok(warnings.includes('Out-of-scope edits (advisory): README.md'));
  assert.ok(warnings.includes('New Git conflict markers detected in added lines.'));
  assert.ok(warnings.includes('Temporary files left behind: src/scratch.tmp'));
  assert.doesNotMatch(warnings.join('\n'), /prior\.tmp/);
});

test('parseCodexJsonLine turns workspace file_change paths into concise relative paths', () => {
  const line = JSON.stringify({
    type: 'item.started',
    item: {
      type: 'file_change',
      changes: [{ kind: 'update', path: 'D:\\Data\\Antigravity\\agy-codex-workspace\\src\\ui\\components\\StageDetailPanel.tsx' }],
    },
  });
  const parsed = parseCodexJsonLine(line, 'd:\\Data\\Antigravity\\agy-codex-workspace');
  assert.equal(parsed?.currentActivity, 'Editing: update src/ui/components/StageDetailPanel.tsx');
  assert.doesNotMatch(parsed?.currentActivity ?? '', /D:\\Data/i);
});

test('handleHumanAction(retry_round) retries failed rounds, auto-extends round cap, and rejects approved tasks', async (t) => {
  const workspaceDir = makeTempGitWorkspace();
  const dataDir = tempDir(t);
  t.after(() => fs.rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 3 }));

  const engine = new OrchestratorEngine(dataDir, MOCK_CODEX);
  const mission = engine.createMission({
    title: 'Retry round test',
    goal: 'Verify one-click retry_round',
    workspacePath: workspaceDir,
    maxRoundsPerTask: 1,
    tasks: [
      { title: 'Fix', description: 'Fix add', acceptanceCriteria: ['add works'] },
      { title: 'Force approve after fail', description: 'Edge case', acceptanceCriteria: ['blocked'] },
    ],
  });
  const task = mission.tasks[0];
  const task2 = mission.tasks[1];

  await engine.dispatchCodex({
    missionId: mission.id,
    taskId: task.id,
    instructions: 'SIMULATE_FAIL_INITIAL',
  });
  const r1 = await engine.waitForCodex(mission.id, task.id, 30, 1);
  assert.equal(r1.finished, true);
  assert.equal(r1.codexRun?.status, 'failed');
  assert.match(r1.codexRun?.error ?? '', /insufficient balance/i);

  const retried = await engine.handleHumanAction({
    missionId: mission.id,
    taskId: task.id,
    action: 'retry_round',
    note: 'FORCE_GOOD',
  });
  assert.equal(retried.ok, true);
  assert.equal(retried.roundNumber, 2);
  assert.equal(engine.store.getMission(mission.id)?.config.maxRoundsPerTask, 2);

  const r2 = await engine.waitForCodex(mission.id, task.id, 30, 2);
  assert.equal(r2.finished, true);
  assert.equal(r2.codexRun?.status, 'completed');

  await engine.submitReview({
    missionId: mission.id,
    taskId: task.id,
    expectedRoundNumber: 2,
    verdict: 'approved',
    summary: 'Passed on retry',
    criteriaResults: [{ id: 'AC-1', passed: true }],
  });
  await assert.rejects(
    engine.handleHumanAction({ missionId: mission.id, taskId: task.id, action: 'retry_round' }),
    /Only failed, cancelled or interrupted rounds can be retried/,
  );

  // Force-approving a task whose latest round failed must also reject retry_round
  await engine.dispatchCodex({
    missionId: mission.id,
    taskId: task2.id,
    instructions: 'SIMULATE_FAIL_INITIAL',
  });
  const t2r1 = await engine.waitForCodex(mission.id, task2.id, 30, 1);
  assert.equal(t2r1.codexRun?.status, 'failed');
  await engine.handleHumanAction({
    missionId: mission.id,
    taskId: task2.id,
    action: 'force_approve',
    note: 'Handled manually',
  });
  await assert.rejects(
    engine.handleHumanAction({ missionId: mission.id, taskId: task2.id, action: 'retry_round' }),
    /Only failed, cancelled or interrupted rounds can be retried/,
  );
});

test('retry_round switches backup channel with fresh_retry and review supports Brain takeover closure', async (t) => {
  const workspaceDir = makeTempGitWorkspace();
  const dataDir = tempDir(t);
  t.after(() => fs.rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 3 }));

  const engine = new OrchestratorEngine(dataDir, MOCK_CODEX);
  const mission = engine.createMission({
    title: 'Channel switch and Brain takeover',
    goal: 'Verify backup channel retry and Brain takeover closure',
    workspacePath: workspaceDir,
    profileId: 'relay-compat',
    tasks: [
      { title: 'Switch channel on retry', description: 'Task 1', acceptanceCriteria: ['done'] },
      { title: 'Brain direct takeover', description: 'Task 2', acceptanceCriteria: ['verified'] },
    ],
  });
  const [task1, task2] = mission.tasks;

  await engine.dispatchCodex({
    missionId: mission.id,
    taskId: task1.id,
    instructions: 'SIMULATE_FAIL_INITIAL',
  });
  const r1 = await engine.waitForCodex(mission.id, task1.id, 30, 1);
  assert.equal(r1.codexRun?.status, 'failed');
  assert.match(
    engine.store.getTask(mission.id, task1.id).task.rounds[0].promptSent,
    /Verification budget: run ONLY the fast targeted check/,
  );

  // Unknown backup profile is rejected cleanly
  await assert.rejects(
    engine.handleHumanAction({
      missionId: mission.id,
      taskId: task1.id,
      action: 'retry_round',
      profileId: 'non-existent-profile',
    }),
    /Profile not found/,
  );

  // Switching channel uses fresh_retry and updates mission profileId
  const switched = await engine.handleHumanAction({
    missionId: mission.id,
    taskId: task1.id,
    action: 'retry_round',
    profileId: 'official',
    note: 'FORCE_GOOD',
  });
  assert.equal(switched.ok, true);
  assert.equal(switched.switchedChannel, true);
  assert.equal(switched.profileId, 'official');
  const r2 = await engine.waitForCodex(mission.id, task1.id, 30, 2);
  assert.equal(r2.codexRun?.status, 'completed');
  assert.equal(engine.store.getMission(mission.id)?.config.profileId, 'official');
  assert.equal(engine.store.getTask(mission.id, task1.id).task.rounds[1].mode, 'fresh_retry');

  await engine.submitReview({
    missionId: mission.id,
    taskId: task1.id,
    expectedRoundNumber: 2,
    verdict: 'approved',
    summary: 'Task 1 passed after channel switch',
    criteriaResults: [{ id: 'AC-1', passed: true }],
  });

  // takenOverByBrain requires verdict === 'approved'
  await assert.rejects(
    engine.submitReview({
      missionId: mission.id,
      taskId: task2.id,
      verdict: 'changes_requested',
      takenOverByBrain: true,
      summary: 'Invalid combination',
    }),
    /only be set when verdict is "approved"/,
  );

  // Task 2 has 0 Codex rounds yet; Brain takes over and closes mission cleanly
  const takeover = await engine.submitReview({
    missionId: mission.id,
    taskId: task2.id,
    verdict: 'approved',
    takenOverByBrain: true,
    summary: 'Brain completed Task 2 directly and verified all checks.',
  });
  assert.equal(takeover.outcome, 'approved');
  assert.equal(takeover.takenOverByBrain, true);
  assert.equal(takeover.missionStatus, 'completed');
  const finalMission = engine.store.getMission(mission.id);
  assert.equal(finalMission?.status, 'completed');
  assert.equal(finalMission?.brainState.phase, 'done');
  assert.equal(finalMission?.tasks[1].rounds[0]?.review?.takenOverByBrain, true);
});
