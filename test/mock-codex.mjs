/**
 * Mock Codex CLI script used by automated end-to-end tests.
 * Simulates `codex exec --json ... -` and `codex exec resume <session_id> --json ... -`
 * including relay compatibility behaviors (no --output-schema, resume failure fallback,
 * CODEX_HOME and -p profile forwarding).
 */
import fs from 'node:fs';
import path from 'node:path';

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
    baseUrl: process.env.OPENAI_BASE_URL || null,
  }),
  'utf8',
);

// Simulate a relay that fails on `codex exec resume`
if (isResume && prompt.includes('SIMULATE_RELAY_RESUME_FAIL')) {
  process.stderr.write('Error: relay does not support previous_response_id resume\n');
  process.exit(2);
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
const finalMessageText = hasOutputSchema
  ? JSON.stringify(report)
  : `Done implementing changes.\n\n\`\`\`json\n${JSON.stringify(report, null, 2)}\n\`\`\``;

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
