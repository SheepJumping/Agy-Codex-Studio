/**
 * Mock Codex CLI script used by automated end-to-end tests.
 * Simulates `codex exec --json ... -` and `codex exec resume <session_id> --json ... -`
 * including relay compatibility behaviors (no --output-schema, resume failure fallback,
 * CODEX_HOME and -p profile forwarding).
 */
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const args = process.argv.slice(2);
const resumeIdx = args.indexOf('resume');
const isResume = args[0] === 'exec' && resumeIdx > 0;
const resumeSessionId = isResume ? args[resumeIdx + 1] : null;
const hasOutputSchema = args.includes('--output-schema');

let lastMsgFile = null;
let cdDir = process.cwd();
let cliProfile = null;
let sandboxMode = null;
let model = null;
const configOverrides = [];

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--output-last-message' && args[i + 1]) {
    lastMsgFile = args[++i];
  } else if (args[i] === '--cd' && args[i + 1]) {
    cdDir = args[++i];
  } else if (args[i] === '-p' && args[i + 1]) {
    cliProfile = args[++i];
  } else if (args[i] === '-m' && args[i + 1]) {
    model = args[++i];
  } else if (args[i] === '-c' && args[i + 1]) {
    configOverrides.push(args[++i]);
  } else if ((args[i] === '--sandbox' || args[i] === '-s') && args[i + 1]) {
    sandboxMode = args[++i];
  }
}

const chunks = [];
for await (const chunk of process.stdin) {
  chunks.push(chunk);
}
const prompt = Buffer.concat(chunks).toString('utf8');

// Keep a round active until the test releases it, even on fast machines.
const gate = path.join(cdDir, '.mock-hold');
const deadline = Date.now() + 10000;
while (fs.existsSync(gate)) {
  if (Date.now() >= deadline) throw new Error('Mock Codex gate was not released');
  await delay(20);
}

// Record invocation metadata inside .git/ so git status only sees real code changes
const metaDir = fs.existsSync(path.join(cdDir, '.git')) ? path.join(cdDir, '.git') : cdDir;
fs.writeFileSync(
  path.join(metaDir, 'mock-codex-last-call.json'),
  JSON.stringify({
    isResume,
    resumeSessionId,
    hasOutputSchema,
    cliProfile,
    model,
    sandboxMode,
    configOverrides,
    codexHome: process.env.CODEX_HOME || null,
    baseUrl: process.env.OPENAI_BASE_URL ?? null,
  }),
  'utf8',
);

// Simulate a relay that fails on `codex exec resume`
if (isResume && prompt.includes('SIMULATE_RELAY_RESUME_FAIL')) {
  process.stderr.write('Error: relay does not support previous_response_id resume\n');
  process.exit(2);
}

if (isResume && prompt.includes('SIMULATE_MODEL_404')) {
  process.stderr.write('unexpected status 404 Not Found: Model "gpt-6.3-astra" is not supported\n');
  process.exit(1);
}

// Simulate a non-retryable rate-limit error on `codex exec resume`
if (isResume && prompt.includes('SIMULATE_RESUME_RATE_LIMIT')) {
  process.stderr.write('HTTP 429 Too Many Requests: You have hit your usage limit. Try again at Jan 2nd, 2027 8:30 PM.\n');
  process.exit(1);
}

if (!isResume && prompt.includes('SIMULATE_FAIL_INITIAL') && !prompt.includes('FORCE_GOOD')) {
  process.stderr.write('unexpected status 403 Forbidden: insufficient balance\n');
  process.exit(1);
}

// Simulate a relay that rejects `--output-schema`
if (hasOutputSchema && prompt.includes('SIMULATE_SCHEMA_ERROR')) {
  process.stderr.write('HTTP 400: unsupported parameter text.format json_schema\n');
  process.exit(1);
}

const sessionId = resumeSessionId || 'sess-mock-12345';
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

emit({ type: 'thread.started', thread_id: sessionId });
emit({ type: 'turn.started' });
if (prompt.includes('SIMULATE_SUBAGENT')) {
  emit({ type: 'item.started', item: { type: 'collab_tool_call', tool: 'spawn_agent', new_thread_id: 'sub-thread-001', nickname: 'explorer', agent_type: 'explorer', prompt: 'Inspect the repository and make a small change.' } });
  const codexHome = process.env.CODEX_HOME;
  if (codexHome) {
    const rolloutDir = path.join(codexHome, 'sessions', '2026', '12', '28');
    fs.mkdirSync(rolloutDir, { recursive: true });
    const rollout = [
      { type: 'session_meta', payload: { agent_nickname: 'explorer', agent_role: 'explorer', model: 'mock-codex' } },
      { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ command: 'node -e "console.log(\'subagent\')"' }) } },
      { type: 'response_item', payload: { type: 'function_call', name: 'exec', arguments: JSON.stringify({ cmd: 'powershell.exe -Command "git status"' }) } },
      { type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', arguments: JSON.stringify({ patch: '*** Begin Patch\n*** Update File: src/example.ts\n*** End Patch' }) } },
      { type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Reviewed the requested files and applied a focused change.' }] } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Subagent finished the requested inspection.' }] } },
      { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'Subagent finished the requested inspection.' } },
    ];
    fs.writeFileSync(path.join(rolloutDir, 'rollout-2026-12-28T01-00-00-sub-thread-001.jsonl'), rollout.map((entry) => JSON.stringify(entry)).join('\n') + '\n', 'utf8');
  }
  emit({ type: 'item.completed', item: { type: 'collab_tool_call', tool: 'wait', receiver_thread_ids: ['sub-thread-001'], agents_states: { 'sub-thread-001': { status: 'completed', message: 'Subagent finished the requested inspection.' } }, message: 'Subagent finished the requested inspection.' } });
  emit({ type: 'item.completed', item: { type: 'collab_tool_call', tool: 'close_agent', receiver_thread_id: 'sub-thread-001', status: 'closed' } });
}
if (prompt.includes('SIMULATE_RECONNECT_ERROR')) {
  emit({ type: 'error', message: 'Reconnecting... transient transport drop' });
}
emit({
  type: 'item.completed',
  item: { type: 'reasoning', text: isResume ? 'Applying review fixes from Brain.' : 'Implementing initial version.' },
});

const targetFile = path.join(cdDir, 'calc.mjs');
const isReworkFresh = prompt.includes('Fresh Session Rework');
const shouldFix = isResume || isReworkFresh || prompt.includes('FORCE_GOOD');

if (sandboxMode !== 'read-only') {
  if (prompt.includes('FAIL_FOREVER')) {
    fs.writeFileSync(targetFile, 'export function add(a, b) { return a - b; }\n', 'utf8');
  } else if (!shouldFix) {
    fs.writeFileSync(targetFile, 'export function add(a, b) { return a + b + 1; }\n', 'utf8');
  } else {
    fs.writeFileSync(targetFile, 'export function add(a, b) { return a + b; }\n', 'utf8');
  }

  emit({
    type: 'item.completed',
    item: {
      type: 'file_change',
      changes: [{ kind: 'modify', path: 'calc.mjs' }],
    },
  });
}
emit({
  type: 'item.started',
  item: { type: 'command_execution', command: 'node -e "console.log(1+1)"' },
});
emit({
  type: 'item.completed',
  item: {
    type: 'command_execution',
    command: 'node -e "console.log(1+1)"',
    exit_code: 0,
    aggregated_output: '2\n',
  },
});

const report = {
  status: 'completed',
  summary: isResume
    ? `Resumed session ${sessionId} and fixed add() per Brain review.`
    : isReworkFresh
      ? 'Fresh fallback session fixed add() per Brain review.'
      : 'Created calc.mjs with add() implementation.',
  files_changed: ['calc.mjs'],
  commands_run: ['node -e "console.log(1+1)" -> exit 0'],
  acceptance_self_check: [
    { criterion_id: 'AC-1', status: 'passed', notes: 'Implemented add(a, b).' },
  ],
  risks_or_blockers: [],
};

// When --output-schema is off (relay mode), simulate markdown + fenced JSON output
const reportText = hasOutputSchema
  ? JSON.stringify(report)
  : `Done implementing changes.\n\n\`\`\`json\n${JSON.stringify(report, null, 2)}\n\`\`\``;

const finalMessageText = prompt.includes('PLAIN_RESPONSE')
  ? 'Reviewed calc.mjs without a structured report.'
  : reportText;
emit({
  type: 'item.completed',
  item: { type: 'agent_message', text: finalMessageText },
});
emit({
  type: 'turn.completed',
  usage: { input_tokens: 420, output_tokens: 180 },
});

if (lastMsgFile) {
  fs.mkdirSync(path.dirname(lastMsgFile), { recursive: true });
  fs.writeFileSync(lastMsgFile, finalMessageText, 'utf8');
}
