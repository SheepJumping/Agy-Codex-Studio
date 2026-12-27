import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { OrchestratorEngine } from './engine.js';
export { OrchestratorEngine } from './engine.js';
export { OrchestratorStore } from './store.js';
export { ProfileManager, BUILTIN_PROFILES } from './profiles.js';
export { parseCodexConfigToml, inspectCodexEnvironment, readCodexModelsCache } from './codex-discovery.js';
export { parseCodexJsonLine, parseRateLimitReset, resolveCodexBinary } from './codex-runner.js';
export { captureGitBaseline, collectGitEvidence, runVerificationCommand } from './git-evidence.js';
import type {
  BrainPhase,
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

export function createMcpServer(engine: OrchestratorEngine, uiHtmlPath: string): Server {
  const server = new Server(
    {
      name: 'agy-codex-orchestrator',
      version: '0.2.0',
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
          'Open or refresh the Agy-Codex-Studio live visual workbench in the side pane (and sidebar). Accepts empty arguments {} to show the latest mission.',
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
        name: 'create_mission',
        description:
          'Create a new Antigravity-Brain + Codex-Executor mission with an ordered sequential queue of subtasks, explicit acceptance criteria, and verification commands.',
        inputSchema: {
          type: 'object',
          required: ['title', 'goal', 'workspacePath', 'tasks'],
          properties: {
            title: { type: 'string', description: 'Short mission title.' },
            goal: { type: 'string', description: 'Detailed overall goal.' },
            workspacePath: { type: 'string', description: 'Absolute path to the target project workspace.' },
            maxRoundsPerTask: {
              type: 'number',
              description: 'Circuit breaker max rounds per subtask (default 3, max 10).',
            },
            sandboxMode: {
              type: 'string',
              enum: ['read-only', 'workspace-write', 'danger-full-access'],
              description: 'Codex CLI sandbox mode (default workspace-write).',
            },
            profileId: {
              type: 'string',
              description:
                'Codex connection profile ID (e.g. "relay-compat", "official", "default", or a custom saved profile). Defaults to active default profile.',
            },
            model: {
              type: 'string',
              description: 'Optional Codex model override (omit to follow local Codex / ChatGPT client default).',
            },
            reasoningEffort: {
              type: 'string',
              enum: ['minimal', 'low', 'medium', 'high', 'xhigh'],
              description: 'Optional Codex reasoning effort override (omit to follow local client default).',
            },
            verificationCommands: {
              type: 'array',
              items: { type: 'string' },
              description: 'Independent shell verification commands run after Codex completes (e.g. npm run typecheck, npm test).',
            },
            tasks: {
              type: 'array',
              minItems: 1,
              items: {
                type: 'object',
                required: ['title', 'description', 'acceptanceCriteria'],
                properties: {
                  title: { type: 'string' },
                  description: { type: 'string' },
                  acceptanceCriteria: {
                    type: 'array',
                    items: { type: 'string' },
                  },
                },
              },
            },
          },
        },
      },
      {
        name: 'update_brain_status',
        description:
          'Publish what Antigravity (Brain) is currently doing so the visual dashboard stays accurate in real time.',
        inputSchema: {
          type: 'object',
          required: ['missionId', 'phase', 'message'],
          properties: {
            missionId: { type: 'string' },
            phase: {
              type: 'string',
              enum: ['idle', 'planning', 'dispatching', 'monitoring', 'reviewing', 'waiting_user', 'done'],
            },
            message: { type: 'string', description: 'Concise description of current Brain activity.' },
          },
        },
      },
      {
        name: 'dispatch_codex',
        description:
          'Start Codex CLI asynchronously for a subtask (returns immediately once Codex launches; follow with wait_for_codex).',
        inputSchema: {
          type: 'object',
          required: ['missionId', 'taskId', 'instructions'],
          properties: {
            missionId: { type: 'string' },
            taskId: { type: 'string' },
            instructions: {
              type: 'string',
              description: 'Clear implementation or fix instructions for Codex.',
            },
            mode: {
              type: 'string',
              enum: ['auto', 'initial', 'resume', 'fresh_retry'],
              description: 'auto uses initial on Round 1 and resume (with relay auto-fallback) on subsequent rounds.',
            },
            profileId: {
              type: 'string',
              description: 'Optional Codex connection profile override for this dispatch (e.g. "relay-compat" or "official").',
            },
            model: { type: 'string' },
            reasoningEffort: {
              type: 'string',
              enum: ['minimal', 'low', 'medium', 'high', 'xhigh'],
            },
            sandboxMode: {
              type: 'string',
              enum: ['read-only', 'workspace-write', 'danger-full-access'],
            },
          },
        },
      },
      {
        name: 'wait_for_codex',
        description:
          'Wait for an active Codex round to finish (or return a progress update after timeoutSeconds). Automatically collects Git diff evidence on completion.',
        inputSchema: {
          type: 'object',
          required: ['missionId', 'taskId'],
          properties: {
            missionId: { type: 'string' },
            taskId: { type: 'string' },
            timeoutSeconds: {
              type: 'number',
              description: 'Seconds to wait before returning a progress snapshot (default 90).',
            },
          },
        },
      },
      {
        name: 'run_verification',
        description:
          'Run independent verification commands (tests, typecheck, build, lint) in the workspace and attach real exit codes & logs to the current round.',
        inputSchema: {
          type: 'object',
          required: ['missionId', 'taskId'],
          properties: {
            missionId: { type: 'string' },
            taskId: { type: 'string' },
            commands: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional override list of commands; defaults to mission verificationCommands.',
            },
          },
        },
      },
      {
        name: 'get_review_package',
        description:
          'Fetch complete independent review evidence for a subtask round: acceptance criteria, Codex structured report, real git diff, verification runs, and prior round issues.',
        inputSchema: {
          type: 'object',
          required: ['missionId', 'taskId'],
          properties: {
            missionId: { type: 'string' },
            taskId: { type: 'string' },
            roundNumber: { type: 'number' },
            includeDiff: { type: 'boolean', description: 'Include unified git diff (default true).' },
            maxDiffChars: { type: 'number', description: 'Max diff characters to return (default 28000).' },
          },
        },
      },
      {
        name: 'submit_review',
        description:
          'Submit Antigravity Brain structured review verdict. When verdict is changes_requested, automatically dispatches rework back to Codex via session resume unless maxRounds circuit breaker is reached.',
        inputSchema: {
          type: 'object',
          required: ['missionId', 'taskId', 'verdict', 'summary'],
          properties: {
            missionId: { type: 'string' },
            taskId: { type: 'string' },
            verdict: {
              type: 'string',
              enum: ['approved', 'changes_requested', 'escalate_to_human'],
            },
            summary: { type: 'string' },
            criteriaResults: {
              type: 'array',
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
            autoDispatchRework: {
              type: 'boolean',
              description: 'Auto-dispatch Codex rework on changes_requested (default true).',
            },
            reworkMode: {
              type: 'string',
              enum: ['resume', 'fresh_retry'],
            },
            humanNote: { type: 'string' },
          },
        },
      },
      {
        name: 'cancel_codex',
        description: 'Terminate an active Codex process cleanly.',
        inputSchema: {
          type: 'object',
          required: ['missionId', 'taskId'],
          properties: {
            missionId: { type: 'string' },
            taskId: { type: 'string' },
            reason: { type: 'string' },
          },
        },
      },
      {
        name: 'list_missions',
        description: 'List recent AGY × Codex missions and their statuses.',
        inputSchema: {
          type: 'object',
          properties: {
            workspacePath: { type: 'string' },
          },
        },
      },
      {
        name: 'list_codex_profiles',
        description:
          'List available Codex connection profiles (Relay / Official / Local Default and custom profiles) and which one is active by default.',
        inputSchema: {
          type: 'object',
          properties: {},
        },
      },
      {
        name: 'save_codex_profile',
        description:
          'Create or update a Codex connection profile (for Relay proxy or Official account with isolated CODEX_HOME / -p profile / schema & rework compatibility).',
        inputSchema: {
          type: 'object',
          required: ['name', 'providerType'],
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            providerName: { type: 'string', description: 'Human-readable service provider name (e.g. PackyCode, OpenAI Official).' },
            providerType: { type: 'string', enum: ['relay', 'official', 'inherit'] },
            description: { type: 'string' },
            codexCliProfile: { type: 'string', description: 'Optional Codex CLI `-p <profile>` name.' },
            codexHome: { type: 'string', description: 'Optional isolated CODEX_HOME directory path.' },
            model: { type: 'string' },
            reasoningEffort: {
              type: 'string',
              enum: ['minimal', 'low', 'medium', 'high', 'xhigh'],
            },
            baseUrl: { type: 'string', description: 'Optional OPENAI_BASE_URL override.' },
            apiKeyEnv: { type: 'string', description: 'Optional environment variable name containing the API key.' },
            useOutputSchema: { type: 'boolean', description: 'Pass --output-schema (default false for relay, true for official).' },
            reworkStrategy: { type: 'string', enum: ['auto_resume', 'always_fresh'] },
            setAsDefault: { type: 'boolean' },
          },
        },
      },
      {
        name: 'set_default_codex_profile',
        description: 'Set the default Codex connection profile (e.g. switch between relay-compat and official).',
        inputSchema: {
          type: 'object',
          required: ['profileId'],
          properties: {
            profileId: { type: 'string' },
          },
        },
      },
      {
        name: 'set_codex_model',
        description: 'Set or clear the Codex model for a mission, a profile, or the active default profile. Omit model or pass an empty string to follow the Codex default.',
        inputSchema: {
          type: 'object',
          properties: {
            missionId: { type: 'string' },
            profileId: { type: 'string' },
            model: { type: 'string', description: 'Codex model name, such as gpt-5.4. Empty or omitted clears the override.' },
            reasoningEffort: {
              type: 'string',
              description: 'Optional reasoning effort override (minimal, low, medium, high, xhigh). Empty string clears the override.',
            },
          },
        },
      },
      // --- App-only tools (hidden from model, callable only by the MCP App iframe) ---
      {
        name: 'app_get_snapshot',
        description: 'App-only polling endpoint returning mission list, profiles, active mission, and recent events.',
        inputSchema: {
          type: 'object',
          properties: {
            missionId: { type: 'string' },
          },
        },
        _meta: APP_ONLY_META,
      },
      {
        name: 'app_save_profile',
        description: 'App-only endpoint to create or update a Codex connection profile from the dashboard.',
        inputSchema: {
          type: 'object',
          required: ['name', 'providerType'],
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            providerName: { type: 'string', description: 'Human-readable service provider name (e.g. PackyCode, OpenAI Official).' },
            providerType: { type: 'string', enum: ['relay', 'official', 'inherit'] },
            description: { type: 'string' },
            codexCliProfile: { type: 'string' },
            codexHome: { type: 'string' },
            model: { type: 'string' },
            reasoningEffort: {
              type: 'string',
              enum: ['minimal', 'low', 'medium', 'high', 'xhigh'],
            },
            baseUrl: { type: 'string' },
            apiKeyEnv: { type: 'string' },
            useOutputSchema: { type: 'boolean' },
            reworkStrategy: { type: 'string', enum: ['auto_resume', 'always_fresh'] },
            setAsDefault: { type: 'boolean' },
          },
        },
        _meta: APP_ONLY_META,
      },
      {
        name: 'app_set_default_profile',
        description: 'App-only endpoint to set default Codex connection profile.',
        inputSchema: {
          type: 'object',
          required: ['profileId'],
          properties: {
            profileId: { type: 'string' },
          },
        },
        _meta: APP_ONLY_META,
      },
      {
        name: 'app_delete_profile',
        description: 'App-only endpoint to delete a custom Codex connection profile.',
        inputSchema: {
          type: 'object',
          required: ['profileId'],
          properties: {
            profileId: { type: 'string' },
          },
        },
        _meta: APP_ONLY_META,
      },
      {
        name: 'app_set_mission_profile',
        description: 'App-only endpoint to switch the Codex connection profile for an existing mission.',
        inputSchema: {
          type: 'object',
          required: ['missionId', 'profileId'],
          properties: {
            missionId: { type: 'string' },
            profileId: { type: 'string' },
          },
        },
        _meta: APP_ONLY_META,
      },
      {
        name: 'app_set_model',
        description: 'App-only endpoint to set or clear a mission or profile Codex model. Omit model or pass an empty string to follow the Codex default.',
        inputSchema: {
          type: 'object',
          properties: {
            missionId: { type: 'string' },
            profileId: { type: 'string' },
            model: { type: 'string' },
            reasoningEffort: {
              type: 'string',
              enum: ['minimal', 'low', 'medium', 'high', 'xhigh'],
            },
          },
        },
        _meta: APP_ONLY_META,
      },
      {
        name: 'app_fetch_models',
        description: 'App-only endpoint to test provider connectivity and fetch real available models from <baseUrl>/models or local Codex models cache.',
        inputSchema: {
          type: 'object',
          properties: {
            profileId: { type: 'string' },
            baseUrl: { type: 'string' },
            codexHome: { type: 'string' },
            apiKeyEnv: { type: 'string' },
            providerName: { type: 'string' },
            providerType: { type: 'string', enum: ['relay', 'official', 'inherit'] },
          },
        },
        _meta: APP_ONLY_META,
      },
      {
        name: 'app_inspect_codex_env',
        description: 'App-only endpoint to inspect non-secret local Codex config.toml provider info and cached models.',
        inputSchema: {
          type: 'object',
          properties: {
            codexHome: { type: 'string' },
          },
        },
        _meta: APP_ONLY_META,
      },
      {
        name: 'app_get_round_detail',
        description: 'App-only endpoint returning full events, diff patch, and verification results for a round.',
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
        description: 'App-only endpoint for human override controls (extend rounds, force approve, manual rework).',
        inputSchema: {
          type: 'object',
          required: ['missionId', 'taskId', 'action'],
          properties: {
            missionId: { type: 'string' },
            taskId: { type: 'string' },
            action: {
              type: 'string',
              enum: ['extend_rounds', 'force_approve', 'add_note_rework'],
            },
            note: { type: 'string' },
            extraRounds: { type: 'number' },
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
          const snapshot = engine.getDashboardSnapshot(
            typeof args.missionId === 'string' ? args.missionId : undefined,
          );
          const summary = snapshot.activeMission
            ? `Opened Agy-Codex-Studio for "${snapshot.activeMission.title}" (${snapshot.activeMission.status}, Brain: ${snapshot.activeMission.brainState.phase}).`
            : 'Opened Agy-Codex-Studio (no missions yet).';
          return textAndJson(summary, snapshot);
        }

        case 'create_mission': {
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
                  acceptanceCriteria: Array.isArray(t.acceptanceCriteria)
                    ? t.acceptanceCriteria.map(String)
                    : [],
                }))
              : [],
          });
          return textAndJson(
            `Created mission ${mission.id} ("${mission.title}") using profile "${mission.config.profileId}" with ${mission.tasks.length} subtask(s). First task: ${mission.tasks[0]?.id} ("${mission.tasks[0]?.title}").`,
            {
              missionId: mission.id,
              profileId: mission.config.profileId,
              activeTaskId: mission.activeTaskId,
              tasks: mission.tasks.map((t) => ({
                id: t.id,
                index: t.index,
                title: t.title,
                acceptanceCriteria: t.acceptanceCriteria,
              })),
            },
          );
        }

        case 'update_brain_status': {
          const mission = engine.updateBrainStatus(
            String(args.missionId),
            args.phase as BrainPhase,
            String(args.message ?? ''),
          );
          return textAndJson(`Updated Brain status -> ${mission.brainState.phase}: ${mission.brainState.message}`, {
            missionId: mission.id,
            brainState: mission.brainState,
          });
        }

        case 'dispatch_codex': {
          const res = await engine.dispatchCodex({
            missionId: String(args.missionId),
            taskId: String(args.taskId),
            instructions: String(args.instructions ?? ''),
            mode: (args.mode as 'auto' | 'initial' | 'resume' | 'fresh_retry' | undefined) ?? 'auto',
            profileId: typeof args.profileId === 'string' ? args.profileId : undefined,
            model: typeof args.model === 'string' ? args.model : undefined,
            reasoningEffort: typeof args.reasoningEffort === 'string' ? args.reasoningEffort : undefined,
            sandboxMode: args.sandboxMode as SandboxMode | undefined,
          });
          return textAndJson(
            `Dispatched Round ${res.round.roundNumber} (${res.round.mode}, profile: ${res.round.codexRun.profileName ?? 'default'}) to Codex for "${res.task.title}" (PID ${res.round.codexRun.pid ?? 'pending'}). Call wait_for_codex next.`,
            {
              missionId: res.mission.id,
              taskId: res.task.id,
              roundNumber: res.round.roundNumber,
              mode: res.round.mode,
              profileId: res.round.codexRun.profileId,
              providerType: res.round.codexRun.providerType,
              pid: res.round.codexRun.pid,
              status: res.round.codexRun.status,
            },
          );
        }

        case 'wait_for_codex': {
          const res = await engine.waitForCodex(
            String(args.missionId),
            String(args.taskId),
            typeof args.timeoutSeconds === 'number' ? args.timeoutSeconds : 90,
          );
          const msg = res.finished
            ? `Codex Round ${res.roundNumber} finished with status "${res.codexRun?.status}" (task: ${res.taskStatus}). Changed files: ${res.evidenceSummary?.filesChangedCount ?? 0}.`
            : `Codex Round ${res.roundNumber} is still running (${res.codexRun?.currentActivity ?? 'working'}). Call wait_for_codex again to continue waiting.`;
          return textAndJson(msg, res);
        }

        case 'run_verification': {
          const res = await engine.runVerification(
            String(args.missionId),
            String(args.taskId),
            Array.isArray(args.commands) ? args.commands.map(String) : undefined,
          );
          const msg = !res.ran
            ? res.message ?? 'No verification commands.'
            : `Ran ${res.results.length} verification command(s): ${res.allPassed ? 'ALL PASSED' : 'FAILURES DETECTED'}.`;
          return textAndJson(msg, res);
        }

        case 'get_review_package': {
          const pkg = engine.getReviewPackage({
            missionId: String(args.missionId),
            taskId: String(args.taskId),
            roundNumber: typeof args.roundNumber === 'number' ? args.roundNumber : undefined,
            includeDiff: typeof args.includeDiff === 'boolean' ? args.includeDiff : true,
            maxDiffChars: typeof args.maxDiffChars === 'number' ? args.maxDiffChars : 28000,
          });
          return textAndJson(
            `Review package for "${pkg.task.title}" Round ${pkg.round.roundNumber}: ${pkg.round.evidence.filesChanged.length} file(s) changed, ${pkg.round.evidence.verificationRuns.length} verification run(s).\n\n${JSON.stringify(pkg, null, 2)}`,
            pkg,
          );
        }

        case 'submit_review': {
          const res = await engine.submitReview({
            missionId: String(args.missionId),
            taskId: String(args.taskId),
            verdict: args.verdict as ReviewVerdict,
            summary: String(args.summary ?? ''),
            criteriaResults: Array.isArray(args.criteriaResults)
              ? (args.criteriaResults as Array<Record<string, unknown>>).map((c) => ({
                  id: String(c.id),
                  passed: Boolean(c.passed),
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
          });
          return textAndJson(`Review submitted -> ${res.outcome}. ${JSON.stringify(res)}`, res);
        }

        case 'cancel_codex':
        case 'app_cancel_codex': {
          const res = engine.cancelCodex(
            String(args.missionId),
            String(args.taskId),
            typeof args.reason === 'string' ? args.reason : undefined,
          );
          return textAndJson(res.cancelled ? 'Cancelled active Codex process.' : 'No active Codex process to cancel.', res);
        }

        case 'list_missions': {
          const missions = engine.store.listMissionSummaries(
            typeof args.workspacePath === 'string' ? args.workspacePath : undefined,
          );
          return textAndJson(`Found ${missions.length} mission(s).`, { missions });
        }

        case 'list_codex_profiles': {
          const list = engine.listProfiles();
          return textAndJson(
            `Default Codex profile: ${list.defaultProfileId}. Available: ${list.profiles.map((p) => `${p.id} (${p.providerType})`).join(', ')}.`,
            list,
          );
        }

        case 'save_codex_profile':
        case 'app_save_profile': {
          const providerType = (args.providerType as CodexProviderType) || 'relay';
          const useOutputSchema =
            typeof args.useOutputSchema === 'boolean'
              ? args.useOutputSchema
              : providerType !== 'relay';
          const list = engine.saveProfile(
            {
              id: typeof args.id === 'string' ? args.id : undefined,
              name: String(args.name ?? 'Custom Profile'),
              providerName: typeof args.providerName === 'string' ? args.providerName : undefined,
              providerType,
              description: typeof args.description === 'string' ? args.description : undefined,
              codexCliProfile: typeof args.codexCliProfile === 'string' ? args.codexCliProfile : undefined,
              codexHome: typeof args.codexHome === 'string' ? args.codexHome : undefined,
              model: typeof args.model === 'string' ? args.model : undefined,
              baseUrl: typeof args.baseUrl === 'string' ? args.baseUrl : undefined,
              apiKeyEnv: typeof args.apiKeyEnv === 'string' ? args.apiKeyEnv : undefined,
              useOutputSchema,
              reworkStrategy: (args.reworkStrategy as ReworkStrategy) || 'auto_resume',
            },
            Boolean(args.setAsDefault),
          );
          return textAndJson(`Saved Codex profile. Default is "${list.defaultProfileId}".`, list);
        }

        case 'set_default_codex_profile':
        case 'app_set_default_profile': {
          const list = engine.setDefaultProfile(String(args.profileId));
          return textAndJson(`Default Codex profile set to "${list.defaultProfileId}".`, list);
        }

        case 'set_codex_model':
        case 'app_set_model': {
          const result = engine.setModel({
            missionId: typeof args.missionId === 'string' ? args.missionId : undefined,
            profileId: typeof args.profileId === 'string' ? args.profileId : undefined,
            model: typeof args.model === 'string' ? args.model : undefined,
            reasoningEffort: typeof args.reasoningEffort === 'string' ? args.reasoningEffort : undefined,
          });
          return textAndJson(
            result.model ? `Codex model set to "${result.model}".` : 'Codex model override cleared.',
            result,
          );
        }

        case 'app_fetch_models': {
          const result = await engine.fetchModels({
            profileId: typeof args.profileId === 'string' ? args.profileId : undefined,
            baseUrl: typeof args.baseUrl === 'string' ? args.baseUrl : undefined,
            codexHome: typeof args.codexHome === 'string' ? args.codexHome : undefined,
            apiKeyEnv: typeof args.apiKeyEnv === 'string' ? args.apiKeyEnv : undefined,
            providerName: typeof args.providerName === 'string' ? args.providerName : undefined,
            providerType: args.providerType as CodexProviderType | undefined,
          });
          return textAndJson(result.message, result);
        }

        case 'app_inspect_codex_env': {
          const envInfo = engine.inspectCodexEnv(
            typeof args.codexHome === 'string' ? args.codexHome : undefined,
          );
          return textAndJson('ok', envInfo);
        }

        case 'app_delete_profile': {
          const list = engine.deleteProfile(String(args.profileId));
          return textAndJson(`Deleted Codex profile.`, list);
        }

        case 'app_set_mission_profile': {
          const mission = engine.setMissionProfile(String(args.missionId), String(args.profileId));
          return textAndJson(`Updated mission profile to "${mission.config.profileId}".`, {
            missionId: mission.id,
            profileId: mission.config.profileId,
          });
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
            action: args.action as 'extend_rounds' | 'force_approve' | 'add_note_rework',
            note: typeof args.note === 'string' ? args.note : undefined,
            extraRounds: typeof args.extraRounds === 'number' ? args.extraRounds : undefined,
          });
          return textAndJson('ok', res);
        }

        default:
          return {
            isError: true,
            content: [{ type: 'text' as const, text: `Unknown tool: ${name}` }],
          };
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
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
