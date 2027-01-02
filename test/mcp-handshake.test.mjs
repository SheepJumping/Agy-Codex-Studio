import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { OrchestratorEngine, OrchestratorStore, acquireWorkspaceLock, createMcpServer } from '../dist/server.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SERVER_PATH = path.join(REPO_ROOT, 'dist', 'server.mjs');
const UI_HTML_PATH = path.join(REPO_ROOT, 'dist', 'ui', 'app.html');

test('MCP stdio server exposes streamlined 3-tool model surface with annotations, app-only tools, and works end-to-end', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-mcp-'));
  const child = spawn(
    process.execPath,
    [SERVER_PATH, '--data-dir', dataDir, '--ui-html', UI_HTML_PATH],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );

  const pending = new Map();
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl = buf.indexOf('\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) {
          pending.get(msg.id)(msg);
          pending.delete(msg.id);
        }
      }
      nl = buf.indexOf('\n');
    }
  });

  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC timeout for ${method}`)), 8000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    const init = await rpc(1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    assert.ok(init.result?.capabilities?.tools);
    assert.ok(init.result?.capabilities?.resources);
    assert.equal(init.result.serverInfo.version, JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version);

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    const toolsResp = await rpc(2, 'tools/list');
    const tools = toolsResp.result.tools;
    const modelTools = tools.filter((t) => !t._meta?.ui?.visibility || t._meta.ui.visibility.includes('model'));
    assert.deepEqual(
      modelTools.map((t) => t.name).sort(),
      ['open_dashboard', 'studio_action', 'studio_inspect'],
      'Model-visible surface must stay streamlined to exactly 3 tools',
    );

    const openDash = tools.find((t) => t.name === 'open_dashboard');
    assert.equal(openDash._meta?.ui?.resourceUri, 'ui://agy-codex/dashboard.html');
    assert.equal(openDash._meta?.['com.google.antigravity/ui']?.entrypoints?.length, 2);
    assert.equal(openDash.annotations?.readOnlyHint, true);
    assert.equal(openDash.annotations?.destructiveHint, false);

    const inspectTool = tools.find((t) => t.name === 'studio_inspect');
    assert.equal(inspectTool.annotations?.readOnlyHint, true);
    assert.equal(inspectTool.annotations?.destructiveHint, false);

    const actionTool = tools.find((t) => t.name === 'studio_action');
    assert.equal(actionTool.annotations?.readOnlyHint, false);
    assert.equal(actionTool.annotations?.destructiveHint, false);

    const appTools = ['app_get_snapshot', 'app_get_round_detail', 'app_cancel_codex', 'app_human_action', 'app_open_workspace', 'app_delete_mission'];
    assert.equal(tools.length, 3 + appTools.length);
    for (const appToolName of appTools) {
      const tool = tools.find((t) => t.name === appToolName);
      assert.deepEqual(tool?._meta?.ui?.visibility, ['app'], `${appToolName} must be app-only`);
    }

    const resResp = await rpc(3, 'resources/read', { uri: 'ui://agy-codex/dashboard.html' });
    const content = resResp.result.contents[0];
    assert.equal(content.mimeType, 'text/html;profile=mcp-app');
    assert.ok(content.text.includes('<!DOCTYPE html>') || content.text.includes('<!doctype html>'));
    assert.ok(content.text.length < 10 * 1024 * 1024);

    // Entrypoint launches call open_dashboard with {}
    const openResp = await rpc(4, 'tools/call', { name: 'open_dashboard', arguments: {} });
    assert.equal(openResp.result.isError, undefined);
    assert.ok(Array.isArray(openResp.result.structuredContent.missions));

    // Unified studio_action(start_mission) + studio_inspect(list_missions) + studio_action(configure)
    const startResp = await rpc(5, 'tools/call', {
      name: 'studio_action',
      arguments: {
        action: 'start_mission',
        title: 'Handshake smoke mission',
        goal: 'Verify unified 3-tool MCP flow',
        workspacePath: REPO_ROOT,
        tasks: [{ title: 'Step 1', description: 'Check', acceptanceCriteria: ['Works'] }],
      },
    });
    assert.equal(startResp.result.isError, undefined);
    const missionId = startResp.result.structuredContent.missionId;
    assert.ok(missionId);

    const listResp = await rpc(6, 'tools/call', {
      name: 'studio_inspect',
      arguments: { action: 'list_missions' },
    });
    assert.equal(listResp.result.isError, undefined);
    assert.equal(listResp.result.structuredContent.missions.length, 1);

    const cfgResp = await rpc(7, 'tools/call', {
      name: 'studio_action',
      arguments: { action: 'configure', missionId, model: 'gpt-5.4', reasoningEffort: 'high' },
    });
    assert.equal(cfgResp.result.isError, undefined);
    assert.equal(cfgResp.result.structuredContent.modelConfig.model, 'gpt-5.4');
  } finally {
    child.kill();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

async function studio(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-contract-'));
  const dataDir = path.join(root, 'data');
  const workspacePath = path.join(root, 'workspace');
  fs.mkdirSync(workspacePath);
  const gate = path.join(workspacePath, '.mock-hold');
  const hold = () => fs.writeFileSync(gate, '');
  const release = () => fs.rmSync(gate, { force: true });
  const engine = new OrchestratorEngine(dataDir, path.join(__dirname, 'mock-codex.mjs'));
  const server = createMcpServer(engine, UI_HTML_PATH);
  const client = new Client({ name: 'contract-client', version: '1.0.0' });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    release();
    try {
      const mission = engine.store.getLatestMission();
      if (mission) {
        for (const task of mission.tasks) await engine.waitForCodex(mission.id, task.id, 10);
      }
    } finally {
      await client.close();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  await server.connect(remote);
  await client.connect(local);
  const call = (name, args) => client.callTool({ name, arguments: args });
  if (options.hold) hold();
  const start = await call('studio_action', {
    action: 'start_mission', title: 'MCP contract', goal: 'Test sequential execution', workspacePath,
    tasks: ['First', 'Next'].map((title) => ({ title, description: title, acceptanceCriteria: ['Works'] })),
    instructions: options.instructions,
  });
  assert.ok(!start.isError, start.content[0].text);
  const { missionId, tasks } = start.structuredContent;
  const target = { missionId, taskId: tasks[0].id };
  const action = (args) => call('studio_action', { ...target, ...args });
  const inspect = (args) => call('studio_inspect', { ...target, ...args });
  return { call, action, inspect, start: start.structuredContent, target, dataDir, workspacePath, hold, release };
}

test('start_mission returns immediately and only a targeted running dashboard prompts an exact wait', async (t) => {
  const { call, inspect, start, target, release } = await studio(t, { instructions: 'FORCE_GOOD', hold: true });
  assert.equal(start.execution, null);
  assert.equal(start.nextAction, 'wait');
  assert.equal(start.dispatched.roundNumber, 1);
  const { missionId, taskId } = target;
  const invalid = await call('open_dashboard', { missionId: 'missing' });
  assert.equal(invalid.isError, true);
  const overview = await call('open_dashboard', {});
  assert.ok(!overview.isError);
  assert.doesNotMatch(overview.content[0].text, /DO NOT END TURN/);
  const [dashboard, pending] = await Promise.all([
    call('open_dashboard', { missionId }),
    inspect({ action: 'wait', roundNumber: 1, timeoutSeconds: 0 }),
  ]);
  assert.equal(pending.structuredContent.nextAction, 'wait');
  assert.ok(Number.isInteger(pending.structuredContent.idleSeconds) && pending.structuredContent.idleSeconds >= 0);
  const summary = dashboard.content[0].text;
  assert.match(summary, /CODEX RUNNING — DO NOT END TURN/);
  assert.ok(summary.includes(`missionId: "${missionId}", taskId: "${taskId}", roundNumber: 1`));
  release();
  const done = await inspect({ action: 'wait', roundNumber: 1, timeoutSeconds: 10 });
  assert.equal(done.structuredContent.nextAction, 'verify');
  assert.equal(done.structuredContent.idleSeconds, undefined);
  const inactive = await call('open_dashboard', { missionId });
  assert.doesNotMatch(inactive.content[0].text, /DO NOT END TURN/);
});

for (const waitSeconds of [0, 5, 1]) {
  test(`dispatch and review rework honor waitSeconds=${waitSeconds}`, async (t) => {
    const { action, inspect, hold, release } = await studio(t);
    for (const roundNumber of [1, 2]) {
      if (waitSeconds !== 5) hold();
      const response = roundNumber === 1
        ? await action({ action: 'dispatch', instructions: 'FORCE_GOOD', waitSeconds })
        : await action({
            action: 'review', verdict: 'changes_requested', summary: 'Revise add',
            expectedRoundNumber: 1, autoDispatchRework: true, waitSeconds,
          });
      assert.ok(!response.isError, response.content[0].text);
      const { execution, nextAction } = response.structuredContent;
      if (waitSeconds === 5) {
        assert.equal(execution.roundNumber, roundNumber);
        assert.equal(execution.finished, true);
        assert.equal(execution.evidenceReady, true);
        assert.equal(nextAction, 'verify');
        continue;
      }
      assert.equal(nextAction, 'wait');
      assert.match(response.content[0].text, /DO NOT END TURN/);
      if (waitSeconds === 0) {
        assert.equal(execution, null);
      } else {
        assert.equal(execution.roundNumber, roundNumber);
        assert.equal(execution.finished, false);
        assert.equal(execution.timedOut, true);
      }
      release();
      const done = await inspect({ action: 'wait', roundNumber, timeoutSeconds: 10 });
      assert.equal(done.structuredContent.nextAction, 'verify');
    }
  });
}

test('review waits for the next task and app_delete_mission refreshes the snapshot after final approval', async (t) => {
  const { action, call, start, dataDir } = await studio(t);
  const first = await action({ action: 'dispatch', instructions: 'FORCE_GOOD' });
  assert.equal(first.structuredContent.nextAction, 'verify');
  const approve = { action: 'review', verdict: 'approved', summary: 'Accepted', expectedRoundNumber: 1 };
  const next = await action({ ...approve, nextTaskInstructions: 'FORCE_GOOD' });
  const taskId = start.tasks[1].id;
  assert.equal(next.structuredContent.execution.taskId, taskId);
  assert.equal(next.structuredContent.execution.finished, true);
  assert.equal(next.structuredContent.nextAction, 'verify');
  const done = await action({ ...approve, taskId });
  assert.equal(done.structuredContent.nextAction, 'done');
  const { missionId } = start;
  const before = await call('app_get_snapshot', { missionId });
  assert.equal(before.structuredContent.activeMission.status, 'completed');
  const removed = await call('app_delete_mission', { missionId });
  assert.ok(!removed.isError, removed.content[0].text);
  const { deletedIds, snapshot } = removed.structuredContent;
  assert.deepEqual(deletedIds, [missionId]);
  assert.deepEqual(snapshot.missions, []);
  assert.equal(snapshot.activeMission, null);
  assert.equal(snapshot.activeRoundEventCount, 0);
  assert.equal(fs.existsSync(path.join(dataDir, 'missions', missionId)), false);
});

test('review rejects a stale round and preserves approval when the next dispatch is blocked', async (t) => {
  const { action, target, dataDir, workspacePath, start } = await studio(t);
  const dispatch = await action({ action: 'dispatch', instructions: 'FORCE_GOOD' });
  assert.equal(dispatch.structuredContent.nextAction, 'verify');
  const review = { action: 'review', verdict: 'approved', summary: 'Accepted', nextTaskInstructions: 'Next' };
  const stale = await action({ ...review, expectedRoundNumber: 2 });
  assert.equal(stale.isError, true);
  assert.match(stale.content[0].text, /Stale review/);
  const reload = () => new OrchestratorStore(dataDir).getMission(target.missionId);
  assert.equal(reload().tasks[0].rounds[0].review, undefined);

  const lock = acquireWorkspaceLock({
    dataDir, workspacePath, kind: 'verify', missionId: 'other', taskId: 'busy', roundNumber: 1,
  });
  try {
    const result = await action({ ...review, expectedRoundNumber: 1 });
    const { reviewCommitted, dispatchError, dispatchErrorCode, nextDispatched, nextAction } = result.structuredContent;
    assert.equal(result.isError, false);
    assert.equal(reviewCommitted, true);
    assert.match(dispatchError, /workspace_busy/);
    assert.equal(dispatchErrorCode, 'workspace_busy');
    assert.equal(nextDispatched, null);
    assert.equal(nextAction, 'ask_user');
    const saved = reload();
    assert.equal(saved.tasks[0].status, 'approved');
    assert.equal(saved.tasks[0].rounds[0].review.summary, review.summary);
    assert.equal(saved.activeTaskId, start.tasks[1].id);
    assert.equal(saved.tasks[1].rounds.length, 0);
  } finally {
    lock.release();
  }
});

test('review_package uses the plain Codex lastMessage when no structured summary exists', async (t) => {
  const { action, inspect } = await studio(t);
  const dispatch = await action({ action: 'dispatch', instructions: 'PLAIN_RESPONSE', waitSeconds: 5 });
  assert.equal(dispatch.structuredContent.nextAction, 'verify');
  const result = await inspect({ action: 'review_package', roundNumber: 1 });
  const { codexRun } = result.structuredContent.round;
  assert.equal(codexRun.structuredReport?.summary, undefined);
  assert.equal(codexRun.lastMessage, 'Reviewed calc.mjs without a structured report.');
  assert.ok(result.content[0].text.includes(`## Codex Response\n${codexRun.lastMessage}`));
});
