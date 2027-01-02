import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { dispatchFailure, OrchestratorEngine } from './engine.js';
import { WorkspaceBusyError } from './workspace-lock.js';
export { OrchestratorEngine } from './engine.js';
export { OrchestratorStore } from './store.js';
export { ProfileManager, BUILTIN_PROFILES } from './profiles.js';
export { parseCodexConfigToml, inspectCodexEnvironment, readCodexModelsCache } from './codex-discovery.js';
export { cleanCommandDisplay, parseCodexJsonLine, parseRateLimitReset, resolveCodexBinary, isNonRetryableResumeError } from './codex-runner.js';
export { parseCodexRolloutLine, SubagentRolloutTracker, extractSubagentCollabUpdate } from './subagent-tracker.js';
export { captureGitBaseline, collectGitEvidence, runVerificationCommand } from './git-evidence.js';
export { acquireWorkspaceLock, isMissionTaskLockedByLiveProcess, WorkspaceBusyError } from './workspace-lock.js';
import type {
  BrainPhase,
  CodexRunState,
  CodexProviderType,
  IssueSeverity,
  ReviewVerdict,
  ReworkStrategy,
  SandboxMode,
} from './types.js';

export const DASHBOARD_RESOURCE_URI = 'ui://agy-codex/dashboard.html';
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';

function parseCliArgs(argv: string[]): { dataDir: string; uiHtmlPath: string } {
  let dataDir = process.env.AGY_CODEX_DATA_DIR || path.join(os.homedir(), '.gemini', 'agy-codex-data');
  let uiHtmlPath =
    process.env.AGY_CODEX_UI_HTML ||
    path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'ui', 'app.html');

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--data-dir' && argv[i + 1]) {
      dataDir = argv[++i];
    } else if (arg.startsWith('--data-dir=')) {
      dataDir = arg.slice('--data-dir='.length);
    } else if (arg === '--ui-html' && argv[i + 1]) {
      uiHtmlPath = argv[++i];
    } else if (arg.startsWith('--ui-html=')) {
      uiHtmlPath = arg.slice('--ui-html='.length);
    }
  }

  return { dataDir, uiHtmlPath };
}

function loadUiHtml(uiHtmlPath: string): string {
  if (fs.existsSync(uiHtmlPath)) {
    return fs.readFileSync(uiHtmlPath, 'utf8');
  }
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /><title>AGY × Codex Dashboard Missing</title></head>
<body style="font-family: system-ui, sans-serif; padding: 24px;">
  <h2>AGY × Codex UI bundle not found</h2>
  <p>Expected HTML file at: <code>${uiHtmlPath}</code></p>
  <p>Run <code>npm run build</code> in the plugin workspace to generate the UI bundle.</p>
</body>
</html>`;
}

function workspaceTarget(workspacePath: string, relativePath?: string): string {
  const root = fs.realpathSync.native(workspacePath);
  if (!relativePath) return root;
  const assertInside = (candidate: string) => {
    const rel = path.relative(root, candidate);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new Error('Path escapes mission workspace.');
    }
  };
  if (path.isAbsolute(relativePath)) throw new Error('Expected a relative workspace path.');
  const candidate = path.resolve(root, relativePath);
  assertInside(candidate);
  const target = fs.realpathSync.native(candidate);
  assertInside(target);
  return target;
}

function openInFileManager(resolved: string, revealFile = false): Promise<void> {
  let cmd: string;
  let args: string[];
  if (process.platform === 'win32') {
    cmd = path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe');
    args = revealFile ? [`/select,${resolved}`] : [resolved];
  } else if (process.platform === 'darwin') {
    cmd = 'open';
    args = revealFile ? ['-R', resolved] : [resolved];
  } else {
    cmd = 'xdg-open';
    args = [revealFile ? path.dirname(resolved) : resolved];
  }

  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.once('error', (err) => reject(err));
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

function textAndJson(summaryText: string, data: unknown) {
  return {
    content: [
      {
        type: 'text' as const,
        text: summaryText,
      },
    ],
    structuredContent: data as Record<string, unknown>,
  };
}

type NextAction = 'wait' | 'verify' | 'inspect_failure' | 'ask_user' | 'stop' | 'done';
type WaitResult = Awaited<ReturnType<OrchestratorEngine['waitForCodex']>>;
type RunTarget = Pick<WaitResult, 'missionId' | 'taskId' | 'roundNumber'>;

function nextAfterWait(res: WaitResult): NextAction {
  if (res.notDispatched) return 'ask_user';
  if (!res.finished) return 'wait';
  switch (res.codexRun?.status) {
    case 'completed': return 'verify';
    case 'cancelled': return 'stop';
    case 'failed':
    case 'interrupted': return 'inspect_failure';
    default: return 'ask_user';
  }
}

function idleSeconds(res: WaitResult): number | undefined {
  if (res.finished || !res.codexRun?.lastActivityAt) return undefined;
  const last = Date.parse(res.codexRun.lastActivityAt);
  return Number.isFinite(last) ? Math.max(0, Math.floor((Date.now() - last) / 1000)) : undefined;
}

function buildExecutionSummary(res: WaitResult) {
  return {
    missionId: res.missionId,
    taskId: res.taskId,
    roundNumber: res.roundNumber,
    finished: res.finished,
    timedOut: res.timedOut,
    notDispatched: res.notDispatched,
    status: res.codexRun?.status ?? 'not_dispatched',
    taskStatus: res.taskStatus,
    currentActivity: res.codexRun?.currentActivity,
    idleSeconds: idleSeconds(res),
    filesChangedCount: res.evidenceSummary?.filesChangedCount ?? 0,
    error: res.codexRun?.error,
    remainingRounds: res.remainingRounds,
    evidenceReady: res.evidenceReady,
    nextAction: nextAfterWait(res),
  };
}

function waitDeadline(waitSeconds: unknown = 45) {
  if (typeof waitSeconds !== 'number' || !Number.isInteger(waitSeconds) || waitSeconds < 0) {
    throw new Error('waitSeconds must be a non-negative integer.');
  }
  return waitSeconds === 0 ? undefined : Date.now() + waitSeconds * 1000;
}

async function waitForDispatch(engine: OrchestratorEngine, target: RunTarget, deadline?: number) {
  if (deadline === undefined) return null;
  const { missionId, taskId, roundNumber } = target;
  const remainingSec = Math.max(0, (deadline - Date.now()) / 1000);
  const pending = engine.waitForCodex(missionId, taskId, remainingSec, roundNumber);
  // The runner rounds positive subsecond timeouts up to one second.
  const waited = remainingSec > 0 && remainingSec < 1
    ? await Promise.race([pending, delay(remainingSec * 1000, undefined, { ref: false })])
    : await pending;
  const res = waited ?? await engine.waitForCodex(missionId, taskId, 0, roundNumber);
  return buildExecutionSummary({
    ...res,
    missionId,
    taskId,
    roundNumber,
    timedOut: res.timedOut || (!res.finished && (!waited || remainingSec === 0)),
  });
}

function runningReminder(target: RunTarget, verb = 'call', when = 'now') {
  return `[CODEX RUNNING — DO NOT END TURN: ${verb} studio_inspect({ action: "wait", missionId: "${target.missionId}", taskId: "${target.taskId}", roundNumber: ${target.roundNumber} }) ${when}.]`;
}

function executionText(target: RunTarget, execution: ReturnType<typeof buildExecutionSummary> | null) {
  const nextAction = execution?.nextAction ?? 'wait';
  const status = execution?.status ?? 'dispatched';
  const errNote = execution?.error ? `\nError: ${execution.error}` : '';
  const line = `Execution: task ${target.taskId}, Round ${target.roundNumber} — ${status}. Next: ${nextAction}.${errNote}`;
  return nextAction === 'wait' ? `${line}\n${runningReminder(target)}` : line;
}

function readOnlyResponse(run: CodexRunState): string | undefined {
  let body = run.lastMessage?.trim();
  let summary = run.structuredReport?.summary;
  const fence = body?.match(/```json\s*((?:(?!```)[\s\S])*)```$/i);
  if (fence && body) {
    try {
      const report = JSON.parse(fence[1]);
      if (typeof report?.summary === 'string') {
        body = body.slice(0, fence.index).trimEnd();
        summary = run.structuredReport?.summary ?? report.summary;
      }
    } catch {
      // An invalid JSON example is part of the response.
    }
  }
  return (body || summary?.trim())?.slice(0, 12000);
}

function formatCompactReviewPackage(pkg: ReturnType<OrchestratorEngine['getReviewPackage']>): string {
  const lines: string[] = [
    `# Review Package: #${pkg.task.index + 1} ${pkg.task.title} (Round ${pkg.round.roundNumber}/${pkg.mission.maxRoundsPerTask}, ${pkg.round.mode})`,
    `Status: task=${pkg.task.status} | codex=${pkg.round.codexRun.status} | remainingRounds=${pkg.task.remainingRounds}`,
  ];

  if (pkg.round.codexRun.error) {
    lines.push(`Error: ${pkg.round.codexRun.error}`);
  }

  if (pkg.task.acceptanceCriteria.length > 0) {
    lines.push('\n## Acceptance Criteria');
    for (const c of pkg.task.acceptanceCriteria) {
      lines.push(`- [${c.status}] ${c.id}: ${c.text}${c.note ? ` (${c.note})` : ''}`);
    }
  }

  if (pkg.previousReviewIssues.length > 0) {
    lines.push('\n## Previous Round Issues (Must Verify Fixed)');
    for (const iss of pkg.previousReviewIssues) {
      lines.push(`- [${iss.severity}] ${iss.title}${iss.file ? ` (${iss.file}${iss.line ? `:${iss.line}` : ''})` : ''}: ${iss.requiredFix}`);
    }
  }

  if (pkg.round.evidence.verificationRuns.length > 0) {
    lines.push('\n## Verification Runs');
    for (const v of pkg.round.evidence.verificationRuns) {
      lines.push(`- ${v.passed ? 'PASS' : `FAIL (exit ${v.exitCode ?? '?'})`} ${(v.durationMs / 1000).toFixed(1)}s: \`${v.command}\``);
      if (!v.passed) {
        const tail = [v.stdoutTail, v.stderrTail].filter(Boolean).join('\n').trim().slice(-1200);
        if (tail) lines.push('```\n' + tail + '\n```');
      }
    }
  }

  const { filesChanged, thisRoundFiles, priorUnchangedCount, hygieneWarnings } = pkg.round.evidence;
  if (hygieneWarnings?.length) {
    lines.push('\n## Hygiene Warnings', ...hygieneWarnings.map((warning) => `- ${warning}`));
  }
  const current = thisRoundFiles && priorUnchangedCount ? new Set(thisRoundFiles) : undefined;
  const files = current ? filesChanged.filter((file) => current.has(file.path)) : filesChanged;
  lines.push(`\n## Files Changed${current ? ' This Round' : ''} (${files.length})`);
  if (files.length > 0) {
    for (const f of files) {
      lines.push(`- ${f.status} ${f.path} (+${f.additions}/-${f.deletions})`);
    }
  } else {
    lines.push('- (none)');
  }
  if (current) lines.push(`Prior uncommitted files unchanged this round: ${priorUnchangedCount}`);

  const { structuredReport, lastMessage } = pkg.round.codexRun;
  if (structuredReport?.summary?.trim()) {
    lines.push(`\n## Codex Summary\n${structuredReport.summary}`);
  } else if (lastMessage?.trim()) {
    const response = lastMessage.trim();
    lines.push(`\n## Codex Response\n${response.slice(0, 12000)}`);
    if (response.length > 12000) lines.push('[Codex Response truncated at 12000 characters.]');
  }

  if (pkg.round.diffPatch.trim()) {
    lines.push(`\n## Diff${pkg.round.diffTruncated ? ' (truncated)' : ''}\n\`\`\`diff\n${pkg.round.diffPatch}\n\`\`\``);
  }

  return lines.join('\n');
}

export function createMcpServer(engine: OrchestratorEngine, uiHtmlPath: string): Server {
  const server = new Server(
    {
      name: 'agy-codex-orchestrator',
      version: '1.3.0',
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    },
  );

  const PANE_META = {
    ui: { resourceUri: DASHBOARD_RESOURCE_URI },
    'com.google.antigravity/ui': {
      entrypoints: [
        { type: 'aux_pane', title: 'Agy-Codex-Studio', hideFloatingComposer: true },
        { type: 'global', title: 'Agy-Codex-Studio' },
      ],
    },
  };

  const APP_ONLY_META = {
    ui: { visibility: ['app'] },
  };

  const READ_ONLY_ANNOTATIONS = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };

  const LOCAL_ACTION_ANNOTATIONS = {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
  };

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [
      {
        uri: DASHBOARD_RESOURCE_URI,
        name: 'Agy-Codex-Studio Dashboard',
        description: 'Live dual-agent visual studio showing Antigravity Brain and Codex Executor status, logs, diffs, provider profiles, and review rounds.',
        mimeType: MCP_APP_MIME_TYPE,
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    if (request.params.uri !== DASHBOARD_RESOURCE_URI) {
      throw new Error(`Unknown resource URI: ${request.params.uri}`);
    }
    const html = loadUiHtml(uiHtmlPath);
    return {
      contents: [
        {
          uri: DASHBOARD_RESOURCE_URI,
          mimeType: MCP_APP_MIME_TYPE,
          text: html,
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    };
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'open_dashboard',
        description:
          'Open or refresh the Agy-Codex-Studio live visual workbench in the side pane and sidebar. Accepts {} to show the latest mission.',
        annotations: READ_ONLY_ANNOTATIONS,
        inputSchema: {
          type: 'object',
          properties: {
            missionId: {
              type: 'string',
              description: 'Optional mission ID to focus in the dashboard.',
            },
          },
        },
        _meta: PANE_META,
      },
      {
        name: 'studio_inspect',
        description:
          'Read-only inspection tool for Agy-Codex-Studio (auto-approved in Auto mode). Actions: "wait" (wait for active Codex round), "review_package" (fetch compact diff/verification/criteria package), "list_missions", "list_profiles".',
        annotations: READ_ONLY_ANNOTATIONS,
        inputSchema: {
          type: 'object',
          required: ['action'],
          properties: {
            action: {
              type: 'string',
              enum: ['wait', 'review_package', 'list_missions', 'list_profiles'],
              description: 'Read-only inspection action to perform.',
            },
            missionId: { type: 'string' },
            taskId: { type: 'string' },
            timeoutSeconds: {
              type: 'number',
              default: 120,
              maximum: 150,
              description: 'For wait: seconds before returning a progress update (default 120, maximum 150).',
            },
            roundNumber: { type: 'number', description: 'For wait or review_package: specific round (defaults to latest).' },
            includeDiff: { type: 'boolean', description: 'For review_package: include git diff (default true).' },
            maxDiffChars: { type: 'number', description: 'For review_package: max diff chars (default 16000).' },
            workspacePath: { type: 'string', description: 'For list_missions: optional workspace filter.' },
          },
        },
      },
      {
        name: 'studio_action',
        description:
          'Unified workflow action tool for Agy-Codex-Studio (single approval unlocks all actions). Actions: "start_mission" (create mission + optionally dispatch Task 1 immediately), "dispatch" (run Codex on a task), "verify" (run verification commands AND return compact review package + diff in one call), "review" (approve/reject with auto-rework or auto-dispatch nextTask), "cancel" (stop Codex), "brain_status" (custom status note), "configure" (model/reasoningEffort/profile settings).',
        annotations: LOCAL_ACTION_ANNOTATIONS,
        inputSchema: {
          type: 'object',
          required: ['action'],
          properties: {
            action: {
              type: 'string',
              enum: ['start_mission', 'dispatch', 'verify', 'review', 'cancel', 'brain_status', 'configure'],
              description: 'Workflow action to execute.',
            },
            missionId: { type: 'string' },
            taskId: { type: 'string' },
            // start_mission
            title: { type: 'string', description: 'For start_mission: short mission title.' },
            goal: { type: 'string', description: 'For start_mission: overall mission goal.' },
            workspacePath: { type: 'string', description: 'For start_mission: absolute path to target workspace.' },
            maxRoundsPerTask: { type: 'number', description: 'For start_mission: circuit breaker max rounds (default 3, max 10).' },
            verificationCommands: {
              type: 'array',
              items: { type: 'string' },
              description: 'For start_mission: independent verification commands (e.g. npm run typecheck, npm test).',
            },
            tasks: {
              type: 'array',
              items: {
                type: 'object',
                required: ['title', 'description', 'acceptanceCriteria'],
                properties: {
                  title: { type: 'string' },
                  description: { type: 'string' },
                  acceptanceCriteria: { type: 'array', items: { type: 'string' } },
                  executorChecks: { type: 'array', items: { type: 'string' }, description: 'Fast targeted checks for Codex in writable rounds.' },
                  targetFiles: { type: 'array', items: { type: 'string' }, description: 'Advisory file or directory paths for this task.' },
                },
              },
              description: 'For start_mission: ordered sequential subtasks.',
            },
            // dispatch / start_mission fast-path
            targetFiles: { type: 'array', items: { type: 'string' }, description: 'Override the advisory file or directory paths for this dispatch.' },
            waitSeconds: {
              type: 'number',
              minimum: 0,
              multipleOf: 1,
              description: 'Total RPC wait budget in seconds. Defaults to 0 for start_mission and 45 for dispatch and review. Set 0 to skip waiting.',
            },
            instructions: {
              type: 'string',
              description: 'For dispatch (or start_mission to immediately dispatch Task 1 in the same call): concise instructions for Codex.',
            },
            mode: {
              type: 'string',
              enum: ['auto', 'initial', 'resume', 'fresh_retry'],
              description: 'For dispatch: auto uses initial on R1 and resume (with fallback) on later rounds.',
            },
            sandboxMode: {
              type: 'string',
              enum: ['read-only', 'workspace-write', 'danger-full-access'],
            },
            profileId: { type: 'string' },
            model: { type: 'string', description: 'Optional Codex model override (empty string clears override).' },
            reasoningEffort: {
              type: 'string',
              description: 'Optional Codex reasoning effort (minimal|low|medium|high|xhigh; empty string clears).',
            },
            // verify
            failFast: { type: 'boolean', default: false, description: 'Stop after the first failure and return skippedCommands.' },
            commands: {
              type: 'array',
              items: { type: 'string' },
              description: 'For verify: optional override commands; defaults to mission verificationCommands.',
            },
            includeDiff: { type: 'boolean', description: 'For verify: include diff in returned review package (default true).' },
            maxDiffChars: { type: 'number', description: 'For verify: max diff chars (default 16000).' },
            // review
            expectedRoundNumber: { type: 'number', description: 'For review: reject if the latest round differs.' },
            verdict: {
              type: 'string',
              enum: ['approved', 'changes_requested', 'escalate_to_human'],
            },
            summary: { type: 'string' },
            criteriaResults: {
              type: 'array',
              description: 'Approval requires passed: true for every acceptance criterion ID. Brain takeover may omit this list.',
              items: {
                type: 'object',
                required: ['id', 'passed'],
                properties: {
                  id: { type: 'string' },
                  passed: { type: 'boolean' },
                  note: { type: 'string' },
                },
              },
            },
            issues: {
              type: 'array',
              items: {
                type: 'object',
                required: ['severity', 'title', 'description', 'requiredFix'],
                properties: {
                  id: { type: 'string' },
                  severity: { type: 'string', enum: ['blocker', 'major', 'minor'] },
                  file: { type: 'string' },
                  line: { type: 'number' },
                  title: { type: 'string' },
                  description: { type: 'string' },
                  requiredFix: { type: 'string' },
                },
              },
            },
            autoDispatchRework: { type: 'boolean', description: 'For review: auto-dispatch rework on changes_requested (default true).' },
            reworkMode: { type: 'string', enum: ['resume', 'fresh_retry'] },
            humanNote: { type: 'string' },
            takenOverByBrain: {
              type: 'boolean',
              description: 'For review (when verdict="approved"): mark that Brain directly took over and verified this subtask (e.g., after a Codex channel/balance failure).',
            },
            nextTaskInstructions: {
              type: 'string',
              description: 'For review (when verdict="approved" and nextTask exists): immediately dispatch nextTask in the same call.',
            },
            // cancel / brain_status / configure
            reason: { type: 'string', description: 'For cancel: cancellation reason.' },
            phase: {
              type: 'string',
              enum: ['idle', 'planning', 'dispatching', 'monitoring', 'reviewing', 'waiting_user', 'done'],
              description: 'For brain_status: Brain phase.',
            },
            message: { type: 'string', description: 'For brain_status: Brain status text.' },
            defaultProfileId: { type: 'string', description: 'For configure: set global default profile ID.' },
            profile: {
              type: 'object',
              description: 'For configure: create or update a Codex connection profile.',
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
                providerName: { type: 'string' },
                providerType: { type: 'string', enum: ['relay', 'official', 'inherit'] },
                description: { type: 'string' },
                codexCliProfile: { type: 'string' },
                codexHome: { type: 'string' },
                model: { type: 'string' },
                baseUrl: { type: 'string' },
                apiKeyEnv: { type: 'string' },
                useOutputSchema: { type: 'boolean' },
                reworkStrategy: { type: 'string', enum: ['auto_resume', 'always_fresh'] },
                setAsDefault: { type: 'boolean' },
              },
            },
          },
        },
      },
      // --- App-only tools (hidden from model, callable only by the MCP App iframe) ---
      {
        name: 'app_get_snapshot',
        description: 'App-only polling endpoint returning mission list, profiles, active mission, and detected Codex environment.',
        annotations: READ_ONLY_ANNOTATIONS,
        inputSchema: {
          type: 'object',
          properties: {
            missionId: { type: 'string' },
          },
        },
        _meta: APP_ONLY_META,
      },
      {
        name: 'app_get_round_detail',
        description: 'App-only endpoint returning full events, diff patch, and verification results for a round.',
        annotations: READ_ONLY_ANNOTATIONS,
        inputSchema: {
          type: 'object',
          required: ['missionId', 'taskId', 'roundNumber'],
          properties: {
            missionId: { type: 'string' },
            taskId: { type: 'string' },
            roundNumber: { type: 'number' },
            eventOffset: { type: 'number' },
            maxDiffChars: { type: 'number' },
          },
        },
        _meta: APP_ONLY_META,
      },
      {
        name: 'app_cancel_codex',
        description: 'App-only endpoint allowing the user to stop Codex directly from the dashboard.',
        annotations: LOCAL_ACTION_ANNOTATIONS,
        inputSchema: {
          type: 'object',
          required: ['missionId', 'taskId'],
          properties: {
            missionId: { type: 'string' },
            taskId: { type: 'string' },
            reason: { type: 'string' },
          },
        },
        _meta: APP_ONLY_META,
      },
      {
        name: 'app_human_action',
        description: 'App-only endpoint for human override controls (extend rounds, force approve, manual rework, retry round).',
        annotations: LOCAL_ACTION_ANNOTATIONS,
        inputSchema: {
          type: 'object',
          required: ['missionId', 'taskId', 'action'],
          properties: {
            missionId: { type: 'string' },
            taskId: { type: 'string' },
            action: {
              type: 'string',
              enum: ['extend_rounds', 'force_approve', 'add_note_rework', 'retry_round'],
            },
            note: { type: 'string' },
            extraRounds: { type: 'number' },
            profileId: { type: 'string', description: 'Optional backup channel profile ID when using retry_round.' },
          },
        },
        _meta: APP_ONLY_META,
      },
      {
        name: 'app_delete_mission',
        description: 'Delete one inactive mission or prune completed and cancelled missions, optionally within a workspace.',
        annotations: LOCAL_ACTION_ANNOTATIONS,
        inputSchema: {
          type: 'object',
          properties: {
            missionId: { type: 'string' },
            pruneCompleted: { type: 'boolean', const: true },
            workspacePath: { type: 'string' },
          },
          oneOf: [{ required: ['missionId'] }, { required: ['pruneCompleted'] }],
        },
        _meta: APP_ONLY_META,
      },
      {
        name: 'app_open_workspace',
        description: 'App-only endpoint to open a registered mission workspace directory (or reveal a file inside it) in the local OS file manager.',
        annotations: LOCAL_ACTION_ANNOTATIONS,
        inputSchema: {
          type: 'object',
          required: ['missionId'],
          properties: {
            missionId: { type: 'string' },
            relativePath: { type: 'string' },
          },
        },
        _meta: APP_ONLY_META,
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: rawArgs } = request.params;
    const args = (rawArgs ?? {}) as Record<string, unknown>;

    try {
      switch (name) {
        case 'open_dashboard': {
          const missionId = typeof args.missionId === 'string' ? args.missionId.trim() : undefined;
          const snapshot = missionId ? engine.getDashboardSnapshot(missionId, true) : engine.getDashboardSnapshot();
          let summary = snapshot.activeMission
            ? `Opened Agy-Codex-Studio for "${snapshot.activeMission.title}" (${snapshot.activeMission.status}, Brain: ${snapshot.activeMission.brainState.phase}).`
            : 'Opened Agy-Codex-Studio (no missions yet).';
          const active = missionId && engine.getMissionActiveRun(missionId);
          if (active) summary += `\n${runningReminder(active, 'Call')}`;
          return textAndJson(summary, snapshot);
        }

        case 'studio_inspect': {
          const action = String(args.action ?? '');
          switch (action) {
            case 'wait': {
              const total = typeof args.timeoutSeconds === 'number' ? Math.min(args.timeoutSeconds, 150) : 120;
              const progressToken = request.params._meta?.progressToken;
              let progress = 0;
              const heartbeat = progressToken === undefined ? undefined : setInterval(async () => {
                progress += 15;
                try {
                  await server.notification({
                    method: 'notifications/progress',
                    params: { progressToken, progress, total, message: `Waiting for Codex (${progress}s)` },
                  });
                } catch {
                  // A disconnected progress listener must not interrupt the round.
                }
              }, 15_000);
              let res: WaitResult;
              try {
                res = await engine.waitForCodex(
                  String(args.missionId),
                  String(args.taskId),
                  total,
                  typeof args.roundNumber === 'number' ? args.roundNumber : undefined,
                );
              } finally {
                clearInterval(heartbeat);
              }
              const payload = { ...res, idleSeconds: idleSeconds(res), nextAction: nextAfterWait(res) };
              if (res.notDispatched) return textAndJson('该任务尚未派发轮次。', payload);
              const subCount = res.codexRun?.subagents?.length ?? 0;
              const subNote = subCount > 0 ? ` Subagents: ${subCount}.` : '';
              if (!res.finished) {
                return textAndJson(`Round ${res.roundNumber} running.${subNote}\n${res.progressSummary}\n${runningReminder(res, 'call', 'again')}`, payload);
              }
              const errNote = res.codexRun?.status === 'failed' && res.codexRun.error ? `\nError: ${res.codexRun.error}` : '';
              const msg = `Round ${res.roundNumber} finished (${res.codexRun?.status}, task: ${res.taskStatus}). Changed files: ${res.evidenceSummary?.filesChangedCount ?? 0}.${subNote}${errNote}`;
              if (res.codexRun?.sandboxMode === 'read-only' && res.codexRun.status === 'completed') {
                const codexResponse = readOnlyResponse(res.codexRun);
                if (codexResponse) return textAndJson(`${msg}\n\n## Codex Response\n${codexResponse}`, { ...payload, codexResponse });
              }
              return textAndJson(msg, payload);
            }

            case 'review_package': {
              const pkg = engine.getReviewPackage({
                missionId: String(args.missionId),
                taskId: String(args.taskId),
                roundNumber: typeof args.roundNumber === 'number' ? args.roundNumber : undefined,
                includeDiff: typeof args.includeDiff === 'boolean' ? args.includeDiff : true,
                maxDiffChars: typeof args.maxDiffChars === 'number' ? args.maxDiffChars : 16000,
              });
              return textAndJson(formatCompactReviewPackage(pkg), pkg);
            }

            case 'list_missions': {
              const missions = engine.store.listMissionSummaries(
                typeof args.workspacePath === 'string' ? args.workspacePath : undefined,
              );
              const lines = missions.map(
                (m) => `- ${m.id}: "${m.title}" [${m.status}] (${m.completedTasks}/${m.totalTasks})`,
              );
              return textAndJson(
                missions.length ? `Missions (${missions.length}):\n${lines.join('\n')}` : 'No missions yet.',
                { missions },
              );
            }

            case 'list_profiles': {
              const list = engine.listProfiles();
              return textAndJson(
                `Default profile: ${list.defaultProfileId}. Available: ${list.profiles.map((p) => `${p.id} (${p.providerType})`).join(', ')}.`,
                list,
              );
            }

            default:
              return {
                isError: true,
                content: [{ type: 'text' as const, text: `Unknown studio_inspect action: ${action}` }],
              };
          }
        }

        case 'studio_action': {
          const action = String(args.action ?? '');
          switch (action) {
            case 'start_mission': {
              const deadline = waitDeadline(args.waitSeconds === undefined ? 0 : args.waitSeconds);
              const mission = engine.createMission({
                title: String(args.title ?? ''),
                goal: String(args.goal ?? ''),
                workspacePath: String(args.workspacePath ?? ''),
                maxRoundsPerTask:
                  typeof args.maxRoundsPerTask === 'number' ? args.maxRoundsPerTask : undefined,
                sandboxMode: args.sandboxMode as SandboxMode | undefined,
                profileId: typeof args.profileId === 'string' ? args.profileId : undefined,
                model: typeof args.model === 'string' ? args.model : undefined,
                reasoningEffort: typeof args.reasoningEffort === 'string' ? args.reasoningEffort : undefined,
                verificationCommands: Array.isArray(args.verificationCommands)
                  ? args.verificationCommands.map(String)
                  : [],
                tasks: Array.isArray(args.tasks)
                  ? (args.tasks as Array<Record<string, unknown>>).map((t) => ({
                      title: String(t.title ?? ''),
                      description: String(t.description ?? ''),
                      executorChecks: Array.isArray(t.executorChecks) ? t.executorChecks.map(String) : undefined,
                      targetFiles: Array.isArray(t.targetFiles) ? t.targetFiles.map(String) : undefined,
                      acceptanceCriteria: Array.isArray(t.acceptanceCriteria)
                        ? t.acceptanceCriteria.map(String)
                        : [],
                    }))
                  : [],
              });

              const firstTask = mission.tasks[0];
              let dispatched: {
                taskId: string;
                roundNumber: number;
                mode: string;
                pid?: number;
                status: string;
              } | null = null;

              if (firstTask && typeof args.instructions === 'string' && args.instructions.trim()) {
                const d = await engine.dispatchCodex({
                  missionId: mission.id,
                  taskId: firstTask.id,
                  instructions: args.instructions.trim(),
                  targetFiles: Array.isArray(args.targetFiles) ? args.targetFiles.map(String) : undefined,
                  mode: (args.mode as 'auto' | 'initial' | 'resume' | 'fresh_retry' | undefined) ?? 'auto',
                  profileId: typeof args.profileId === 'string' ? args.profileId : undefined,
                  model: typeof args.model === 'string' ? args.model : undefined,
                  reasoningEffort: typeof args.reasoningEffort === 'string' ? args.reasoningEffort : undefined,
                  sandboxMode: args.sandboxMode as SandboxMode | undefined,
                });
                dispatched = {
                  taskId: d.task.id,
                  roundNumber: d.round.roundNumber,
                  mode: d.round.mode,
                  pid: d.round.codexRun.pid,
                  status: d.round.codexRun.status,
                };
              }

              const taskList = mission.tasks.map((t) => `${t.id} (#${t.index + 1} ${t.title})`).join(', ');
              const target = dispatched && { missionId: mission.id, ...dispatched };
              const execution = target && await waitForDispatch(engine, target, deadline);
              let msg = `Created mission ${mission.id} (${mission.tasks.length} task(s): ${taskList}).`;
              if (target) msg += `\n${executionText(target, execution)}`;

              return textAndJson(msg, {
                missionId: mission.id,
                profileId: mission.config.profileId,
                activeTaskId: mission.activeTaskId,
                dispatched,
                execution,
                nextAction: execution?.nextAction ?? (target ? 'wait' : 'ask_user'),
                tasks: mission.tasks.map((t) => ({
                  id: t.id,
                  index: t.index,
                  title: t.title,
                  acceptanceCriteria: t.acceptanceCriteria,
                  executorChecks: t.executorChecks,
                  targetFiles: t.targetFiles,
                })),
              });
            }

            case 'dispatch': {
              const deadline = waitDeadline(args.waitSeconds);
              const res = await engine.dispatchCodex({
                missionId: String(args.missionId),
                taskId: String(args.taskId),
                instructions: String(args.instructions ?? ''),
                targetFiles: Array.isArray(args.targetFiles) ? args.targetFiles.map(String) : undefined,
                mode: (args.mode as 'auto' | 'initial' | 'resume' | 'fresh_retry' | undefined) ?? 'auto',
                profileId: typeof args.profileId === 'string' ? args.profileId : undefined,
                model: typeof args.model === 'string' ? args.model : undefined,
                reasoningEffort: typeof args.reasoningEffort === 'string' ? args.reasoningEffort : undefined,
                sandboxMode: args.sandboxMode as SandboxMode | undefined,
              });
              const dispatched = {
                missionId: res.mission.id,
                taskId: res.task.id,
                roundNumber: res.round.roundNumber,
                mode: res.round.mode,
                profileId: res.round.codexRun.profileId,
                providerType: res.round.codexRun.providerType,
                pid: res.round.codexRun.pid,
                status: res.round.codexRun.status,
              };
              const execution = await waitForDispatch(engine, dispatched, deadline);
              return textAndJson(executionText(dispatched, execution), {
                ...dispatched,
                execution,
                nextAction: execution?.nextAction ?? 'wait',
              });
            }

            case 'verify': {
              const ver = await engine.runVerification(
                String(args.missionId),
                String(args.taskId),
                Array.isArray(args.commands) ? args.commands.map(String) : undefined,
                args.failFast === true,
              );
              const pkg = engine.getReviewPackage({
                missionId: String(args.missionId),
                taskId: String(args.taskId),
                includeDiff: typeof args.includeDiff === 'boolean' ? args.includeDiff : true,
                maxDiffChars: typeof args.maxDiffChars === 'number' ? args.maxDiffChars : 16000,
              });
              const verLine = !ver.ran
                ? 'Verification: none configured.'
                : `Verification: ${ver.results.length} command(s) — ${ver.allPassed ? 'ALL PASSED' : 'FAILURES DETECTED'}.`;
              const skipped = ver.skippedCommands.length ? `\nSkipped: ${ver.skippedCommands.join(', ')}` : '';
              return textAndJson(`${verLine}${skipped}\n\n${formatCompactReviewPackage(pkg)}`, {
                verification: ver,
                reviewPackage: pkg,
              });
            }

            case 'review': {
              const deadline = waitDeadline(args.waitSeconds);
              const missionId = String(args.missionId);
              const taskId = String(args.taskId);
              if (args.expectedRoundNumber !== undefined && typeof args.expectedRoundNumber !== 'number') {
                throw new Error('expectedRoundNumber must be a number.');
              }
              if (args.criteriaResults !== undefined && !Array.isArray(args.criteriaResults)) {
                throw new Error('criteriaResults must be an array.');
              }
              const res = await engine.submitReview({
                missionId,
                taskId,
                expectedRoundNumber: args.expectedRoundNumber,
                verdict: args.verdict as ReviewVerdict,
                summary: String(args.summary ?? ''),
                criteriaResults: Array.isArray(args.criteriaResults)
                  ? (args.criteriaResults as Array<Record<string, unknown>>).map((c) => ({
                      id: String(c.id),
                      passed: c.passed === true,
                      note: typeof c.note === 'string' ? c.note : undefined,
                    }))
                  : undefined,
                issues: Array.isArray(args.issues)
                  ? (args.issues as Array<Record<string, unknown>>).map((iss) => ({
                      id: typeof iss.id === 'string' ? iss.id : undefined,
                      severity: iss.severity as IssueSeverity,
                      file: typeof iss.file === 'string' ? iss.file : undefined,
                      line: typeof iss.line === 'number' ? iss.line : undefined,
                      title: String(iss.title ?? ''),
                      description: String(iss.description ?? ''),
                      requiredFix: String(iss.requiredFix ?? ''),
                    }))
                  : undefined,
                autoDispatchRework:
                  typeof args.autoDispatchRework === 'boolean' ? args.autoDispatchRework : true,
                reworkMode: args.reworkMode as 'resume' | 'fresh_retry' | undefined,
                humanNote: typeof args.humanNote === 'string' ? args.humanNote : undefined,
                takenOverByBrain: args.takenOverByBrain === true,
              });

              let failure: ReturnType<typeof dispatchFailure> | undefined;
              let nextDispatched: {
                taskId: string;
                roundNumber: number;
                mode: string;
                pid?: number;
              } | null = null;

              if (
                res.outcome === 'approved' &&
                res.nextTask &&
                typeof args.nextTaskInstructions === 'string' &&
                args.nextTaskInstructions.trim()
              ) {
                try {
                  const d = await engine.dispatchCodex({
                    missionId,
                    taskId: res.nextTask.id,
                    instructions: args.nextTaskInstructions.trim(),
                    mode: 'auto',
                  });
                  nextDispatched = {
                    taskId: d.task.id,
                    roundNumber: d.round.roundNumber,
                    mode: d.round.mode,
                    pid: d.round.codexRun.pid,
                  };
                } catch (err) {
                  failure = dispatchFailure(err);
                }
              }

              const target = nextDispatched
                ? { missionId, ...nextDispatched }
                : res.autoDispatchedRound && { missionId, taskId, roundNumber: res.autoDispatchedRound.roundNumber };
              const execution = target && await waitForDispatch(engine, target, deadline);
              const dispatchError = failure?.dispatchError ?? ('dispatchError' in res ? res.dispatchError : undefined);
              const nextAction: NextAction = execution?.nextAction ??
                (target ? 'wait' : res.missionStatus === 'completed' && dispatchError === undefined ? 'done' : 'ask_user');
              let msg = `Review committed for ${taskId}: ${args.verdict} (outcome: ${res.outcome}, mission: ${res.missionStatus}).`;
              if (res.nextTask) msg += ` Next task: ${res.nextTask.id} ("${res.nextTask.title}").`;
              if (target) msg += `\n\n${executionText(target, execution)}`;
              if (dispatchError !== undefined) msg += `\n\nDispatch failed: ${dispatchError}. Do not resubmit the review.`;
              return {
                isError: false,
                ...textAndJson(msg, { ...res, ...failure, nextDispatched, execution, nextAction }),
              };
            }

            case 'cancel': {
              const res = engine.cancelCodex(
                String(args.missionId),
                String(args.taskId),
                typeof args.reason === 'string' ? args.reason : undefined,
              );
              return textAndJson(res.cancelled ? 'Cancelled active Codex process.' : 'No active Codex process to cancel.', res);
            }

            case 'brain_status': {
              const mission = engine.updateBrainStatus(
                String(args.missionId),
                args.phase as BrainPhase,
                String(args.message ?? ''),
              );
              return textAndJson(`Brain -> ${mission.brainState.phase}: ${mission.brainState.message}`, {
                missionId: mission.id,
                brainState: mission.brainState,
              });
            }

            case 'configure': {
              const results: Record<string, unknown> = {};
              if (args.profile && typeof args.profile === 'object') {
                const p = args.profile as Record<string, unknown>;
                const providerType = (p.providerType as CodexProviderType) || 'relay';
                const useOutputSchema =
                  typeof p.useOutputSchema === 'boolean' ? p.useOutputSchema : providerType !== 'relay';
                results.profiles = engine.saveProfile(
                  {
                    id: typeof p.id === 'string' ? p.id : undefined,
                    name: String(p.name ?? 'Custom Profile'),
                    providerName: typeof p.providerName === 'string' ? p.providerName : undefined,
                    providerType,
                    description: typeof p.description === 'string' ? p.description : undefined,
                    codexCliProfile: typeof p.codexCliProfile === 'string' ? p.codexCliProfile : undefined,
                    codexHome: typeof p.codexHome === 'string' ? p.codexHome : undefined,
                    model: typeof p.model === 'string' ? p.model : undefined,
                    baseUrl: typeof p.baseUrl === 'string' ? p.baseUrl : undefined,
                    apiKeyEnv: typeof p.apiKeyEnv === 'string' ? p.apiKeyEnv : undefined,
                    useOutputSchema,
                    reworkStrategy: (p.reworkStrategy as ReworkStrategy) || 'auto_resume',
                  },
                  Boolean(p.setAsDefault),
                );
              }
              if (typeof args.defaultProfileId === 'string' && args.defaultProfileId.trim()) {
                results.profiles = engine.setDefaultProfile(args.defaultProfileId.trim());
              }
              if (args.model !== undefined || args.reasoningEffort !== undefined) {
                results.modelConfig = engine.setModel({
                  missionId: typeof args.missionId === 'string' ? args.missionId : undefined,
                  profileId: typeof args.profileId === 'string' ? args.profileId : undefined,
                  model: typeof args.model === 'string' ? args.model : undefined,
                  reasoningEffort: typeof args.reasoningEffort === 'string' ? args.reasoningEffort : undefined,
                });
              }
              return textAndJson('Updated Agy-Codex-Studio configuration.', results);
            }

            default:
              return {
                isError: true,
                content: [{ type: 'text' as const, text: `Unknown studio_action action: ${action}` }],
              };
          }
        }

        case 'app_cancel_codex': {
          const res = engine.cancelCodex(
            String(args.missionId),
            String(args.taskId),
            typeof args.reason === 'string' ? args.reason : undefined,
          );
          return textAndJson(res.cancelled ? 'Cancelled active Codex process.' : 'No active Codex process to cancel.', res);
        }

        case 'app_get_snapshot': {
          const snapshot = engine.getDashboardSnapshot(
            typeof args.missionId === 'string' ? args.missionId : undefined,
          );
          return textAndJson('ok', snapshot);
        }

        case 'app_get_round_detail': {
          const detail = engine.getRoundDetail(
            String(args.missionId),
            String(args.taskId),
            Number(args.roundNumber),
            typeof args.eventOffset === 'number' ? args.eventOffset : 0,
            typeof args.maxDiffChars === 'number' ? args.maxDiffChars : 60000,
          );
          return textAndJson('ok', detail);
        }

        case 'app_human_action': {
          const res = await engine.handleHumanAction({
            missionId: String(args.missionId),
            taskId: String(args.taskId),
            action: args.action as 'extend_rounds' | 'force_approve' | 'add_note_rework' | 'retry_round',
            note: typeof args.note === 'string' ? args.note : undefined,
            extraRounds: typeof args.extraRounds === 'number' ? args.extraRounds : undefined,
            profileId: typeof args.profileId === 'string' ? args.profileId : undefined,
          });
          return textAndJson('ok', res);
        }

        case 'app_delete_mission': {
          let deletedIds: string[];
          if (args.pruneCompleted === true && args.missionId === undefined) {
            const workspacePath = args.workspacePath;
            if (workspacePath !== undefined && (typeof workspacePath !== 'string' || !workspacePath.trim())) {
              throw new Error('Expected a non-empty workspacePath.');
            }
            deletedIds = engine.pruneMissions({ deleteAllCompleted: true, workspacePath }).deletedIds;
          } else if (typeof args.missionId === 'string' && args.missionId.trim() && args.pruneCompleted === undefined) {
            engine.deleteMission(args.missionId);
            deletedIds = [args.missionId];
          } else {
            throw new Error('Specify either missionId or pruneCompleted: true.');
          }
          return textAndJson('ok', { deletedIds, snapshot: engine.getDashboardSnapshot() });
        }

        case 'app_open_workspace': {
          const mission = engine.store.getMission(String(args.missionId));
          if (!mission) {
            throw new Error(`Mission not found: ${String(args.missionId)}`);
          }
          if (args.relativePath !== undefined && typeof args.relativePath !== 'string') {
            throw new Error('Expected a relative workspace path.');
          }
          const rel = args.relativePath?.trim();
          const target = workspaceTarget(mission.workspacePath, rel);
          await openInFileManager(target, Boolean(rel));
          return textAndJson(`Opened in file manager: ${target}`, {
            ok: true,
            path: target,
          });
        }

        default:
          return {
            isError: true,
            content: [{ type: 'text' as const, text: `Unknown tool: ${name}` }],
          };
      }
    } catch (err) {
      let message = err instanceof Error ? err.message : String(err);
      if (err instanceof WorkspaceBusyError) {
        const { missionId, taskId, roundNumber, kind } = err.holder;
        message = `${err.code}: missionId=${missionId}, taskId=${taskId}, roundNumber=${roundNumber}, kind=${kind}. ${message}`;
      }
      return {
        isError: true,
        content: [{ type: 'text' as const, text: `Error in ${name}: ${message}` }],
      };
    }
  });

  return server;
}

async function main() {
  const { dataDir, uiHtmlPath } = parseCliArgs(process.argv.slice(2));
  const engine = new OrchestratorEngine(dataDir);
  const server = createMcpServer(engine, uiHtmlPath);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

// Run stdio server when executed directly
const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() ===
    path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')).toLowerCase();

if (isDirectRun || process.env.AGY_CODEX_FORCE_MAIN === '1') {
  main().catch((err) => {
    console.error('[agy-codex-orchestrator] fatal:', err);
    process.exit(1);
  });
}
