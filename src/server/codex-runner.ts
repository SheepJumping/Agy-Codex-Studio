import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captureGitBaseline, collectGitEvidence, killProcessTree, type GitBaseline } from './git-evidence.js';
import { CODEX_REPORT_SCHEMA } from './prompts.js';
import { extractSubagentCollabUpdate, SubagentRolloutTracker, type SubagentCollabUpdate } from './subagent-tracker.js';
import { inspectCodexEnvironment, resolveCodexHomeDir } from './codex-discovery.js';
import { makeId, type OrchestratorStore } from './store.js';
import { acquireWorkspaceLock, type WorkspaceLockHandle } from './workspace-lock.js';
import type {
  CodexConnectionProfile,
  CodexStructuredReport,
  MissionRecord,
  RoundMode,
  RoundRecord,
  SandboxMode,
  TaskRecord,
  TimelineEvent,
  TokenUsage,
  CodexSubagentState,
} from './types.js';

export interface ParsedCodexEvent {
  sessionId?: string;
  currentActivity?: string;
  lastMessage?: string;
  tokenUsage?: TokenUsage;
  turnCompleted?: boolean;
  errorMessage?: string;
  timelineEvent?: TimelineEvent;
  subagentUpdate?: SubagentCollabUpdate;
}

/**
 * Parse Codex CLI rate-limit reset time from error strings such as:
 * "You've hit your usage limit... try again at Dec 10th, 2026 1:26 AM" or "try again at 1:26 AM".
 */
export function parseRateLimitReset(errorText?: string): string | undefined {
  if (!errorText || !/hit your usage limit|usage limit reached|rate limit/i.test(errorText)) {
    return undefined;
  }
  if (!/hit your usage limit/i.test(errorText)) return undefined;
  const match =
    /\btry again at ([a-z]+ \d{1,2}(?:st|nd|rd|th)?, \d{4} \d{1,2}:\d{2} [ap]m|\d{1,2}:\d{2} [ap]m)\b/i.exec(
      errorText,
    )?.[1] ??
    /\btry again at ([^\r\n]+?)\.?[ \t\r]*$/im.exec(errorText)?.[1] ??
    '';

  const clock = /^(\d{1,2}):(\d{2}) ([AP]M)$/i.exec(match.trim());
  if (clock) {
    const d = new Date();
    const hour12 = Number(clock[1]) % 12;
    const isPm = clock[3].toUpperCase() === 'PM';
    d.setHours(hour12 + (isPm ? 12 : 0), Number(clock[2]), 0, 0);
    return d.toISOString();
  }
  const parsed = Date.parse(match.replace(/(\d)(st|nd|rd|th),/i, '$1,'));
  if (!Number.isNaN(parsed)) {
    return new Date(parsed).toISOString();
  }
  return new Date(Date.now() + 60 * 60_000).toISOString();
}

function nowIso(): string {
  return new Date().toISOString();
}

function truncateText(text: string, maxLen = 1500): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen) + `\n... [truncated ${text.length - maxLen} chars]`;
}

function shortOneLine(text: string, maxLen = 90): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= maxLen ? clean : clean.slice(0, maxLen - 1) + '…';
}

export function cleanCommandDisplay(raw: string): string {
  let command = raw.trim().replace(/\s+/g, ' ');
  while (command) {
    // Keep independently quoted executables and arguments intact.
    if (/^(["']).*\1$/.test(command) && !/^(?:"[^"]+"|'[^']+') /.test(command)) {
      command = command.slice(1, -1).trim();
      continue;
    }
    const shell = /^(?:& )?["']?(?:(?:[a-z]:[\\/][^"']*?|[^\s"']*)[\\/])?(powershell|pwsh|cmd|bash|sh)(?:\.exe)?["']? (.+)$/i.exec(command);
    if (!shell) break;
    const [, name, args] = shell;
    const prefix = /^p/i.test(name)
      ? /^(?:-(?:NoProfile|NoLogo|NonInteractive|ExecutionPolicy ["']?[\w-]+["']?) )*-(?:Command|c) /i
      : /^cmd$/i.test(name) ? /^(?:\/[ds] )*\/c /i : /^-l?c /;
    if (!prefix.test(args)) break;
    command = args.replace(prefix, '');
  }
  return command;
}

function displayEditPath(file: string, workspacePath?: string): string {
  if (!workspacePath) return file;
  const paths = /^[a-z]:[\\/]|^\\\\/i.test(workspacePath) ? path.win32 : path.posix;
  if (!paths.isAbsolute(file)) return file.replaceAll('\\', '/');
  const relative = paths.relative(workspacePath, file);
  if (paths.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${paths.sep}`)) return file;
  return relative.replaceAll('\\', '/');
}

export function parseCodexJsonLine(rawLine: string, workspacePath?: string): ParsedCodexEvent | null {
  const trimmed = rawLine.trim();
  if (!trimmed) return null;

  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    if (trimmed.includes('arg0') && trimmed.includes('WARNING:')) {
      return null;
    }
    return {
      timelineEvent: {
        id: makeId('evt'),
        ts: nowIso(),
        actor: 'codex',
        kind: 'status',
        title: 'Codex stdout',
        detail: truncateText(trimmed, 800),
        status: 'running',
      },
    };
  }

  const type = typeof obj.type === 'string' ? obj.type : '';

  const collabItem = (obj.item && typeof obj.item === 'object' ? obj.item : obj) as Record<string, unknown>;
  const subagentUpdate = extractSubagentCollabUpdate(type, collabItem);
  if (subagentUpdate) return { subagentUpdate, timelineEvent: subagentUpdate.timelineEvent };

  if (type === 'thread.started' || type === 'session.started') {
    const sid =
      (typeof obj.thread_id === 'string' && obj.thread_id) ||
      (typeof obj.session_id === 'string' && obj.session_id) ||
      undefined;
    return {
      sessionId: sid,
      currentActivity: 'Session initialized',
      timelineEvent: {
        id: makeId('evt'),
        ts: nowIso(),
        actor: 'codex',
        kind: 'status',
        title: 'Codex session started',
        detail: sid ? `Session ID: ${sid}` : undefined,
        status: 'ok',
        meta: sid ? { sessionId: sid } : undefined,
      },
    };
  }

  if (type === 'turn.started') {
    return {
      currentActivity: 'Codex analyzing task…',
      timelineEvent: {
        id: makeId('evt'),
        ts: nowIso(),
        actor: 'codex',
        kind: 'status',
        title: 'Turn started',
        status: 'running',
      },
    };
  }

  if (type === 'turn.completed') {
    const usageObj = obj.usage as Record<string, unknown> | undefined;
    const tokenUsage: TokenUsage | undefined = usageObj
      ? {
          inputTokens: typeof usageObj.input_tokens === 'number' ? usageObj.input_tokens : undefined,
          cachedInputTokens:
            typeof usageObj.cached_input_tokens === 'number' ? usageObj.cached_input_tokens : undefined,
          outputTokens: typeof usageObj.output_tokens === 'number' ? usageObj.output_tokens : undefined,
          reasoningOutputTokens:
            typeof usageObj.reasoning_output_tokens === 'number'
              ? usageObj.reasoning_output_tokens
              : undefined,
          totalTokens:
            typeof usageObj.total_tokens === 'number'
              ? usageObj.total_tokens
              : (typeof usageObj.input_tokens === 'number' ? usageObj.input_tokens : 0) +
                (typeof usageObj.output_tokens === 'number' ? usageObj.output_tokens : 0),
        }
      : undefined;

    const detail = tokenUsage
      ? `Tokens — in: ${tokenUsage.inputTokens ?? 0}, out: ${tokenUsage.outputTokens ?? 0}`
      : undefined;

    return {
      currentActivity: 'Turn completed',
      tokenUsage,
      turnCompleted: true,
      timelineEvent: {
        id: makeId('evt'),
        ts: nowIso(),
        actor: 'codex',
        kind: 'status',
        title: 'Codex turn completed',
        detail,
        status: 'ok',
        meta: tokenUsage ? { tokenUsage } : undefined,
      },
    };
  }

  if (type === 'turn.failed' || type === 'error') {
    const errObj = obj.error as Record<string, unknown> | string | undefined;
    const errorCode = (typeof errObj === 'object' && errObj !== null ? errObj.code : undefined) ?? obj.code;
    const errorText =
      (typeof obj.message === 'string' && obj.message) ||
      (typeof errObj === 'string' ? errObj : undefined) ||
      (typeof errObj === 'object' && errObj !== null && typeof errObj.message === 'string'
        ? errObj.message
        : undefined) ||
      JSON.stringify(obj);
    const message = errorCode === 'model_not_found' && !errorText.includes(errorCode)
      ? `${errorCode}: ${errorText}`
      : errorText;
    return {
      currentActivity: `Error: ${shortOneLine(message, 60)}`,
      errorMessage: message,
      timelineEvent: {
        id: makeId('evt'),
        ts: nowIso(),
        actor: 'codex',
        kind: 'error',
        title: 'Codex reported an error',
        detail: truncateText(message, 1500),
        status: 'error',
      },
    };
  }

  if (type === 'item.started' || type === 'item.updated' || type === 'item.completed') {
    const item = (obj.item as Record<string, unknown>) ?? obj;
    const itemType = typeof item.type === 'string' ? item.type : 'unknown';

    if (itemType === 'command_execution' || itemType === 'local_shell_call') {
      const rawCommand =
        (typeof item.command === 'string' && item.command) ||
        (Array.isArray(item.command) ? item.command.join(' ') : '(shell command)');
      const cmd = cleanCommandDisplay(rawCommand);
      const exitCode = typeof item.exit_code === 'number' ? item.exit_code : undefined;
      const output =
        (typeof item.aggregated_output === 'string' && item.aggregated_output) ||
        (typeof item.output === 'string' && item.output) ||
        '';

      if (type === 'item.started') {
        return {
          currentActivity: `Running: ${shortOneLine(cmd, 65)}`,
          timelineEvent: {
            id: makeId('evt'),
            ts: nowIso(),
            actor: 'codex',
            kind: 'command',
            title: `Run: ${shortOneLine(cmd, 110)}`,
            detail: rawCommand,
            status: 'running',
            meta: { command: rawCommand, phase: 'started' },
          },
        };
      }
      if (type === 'item.completed') {
        const ok = exitCode === undefined || exitCode === 0;
        return {
          currentActivity: ok
            ? `Command ok: ${shortOneLine(cmd, 60)}`
            : `Command failed (${exitCode}): ${shortOneLine(cmd, 50)}`,
          timelineEvent: {
            id: makeId('evt'),
            ts: nowIso(),
            actor: 'codex',
            kind: 'command',
            title: `${ok ? 'Ran' : 'Failed'} (exit ${exitCode ?? '?'}): ${shortOneLine(cmd, 95)}`,
            detail: output ? truncateText(output, 2000) : rawCommand,
            status: ok ? 'ok' : 'error',
            meta: { command: rawCommand, exitCode, phase: 'completed' },
          },
        };
      }
      return { currentActivity: `Running: ${shortOneLine(cmd, 65)}` };
    }

    if (itemType === 'file_change' || itemType === 'apply_patch') {
      const changes = Array.isArray(item.changes)
        ? (item.changes as Array<Record<string, unknown>>).map((change) =>
            typeof change.path === 'string' ? { ...change, path: displayEditPath(change.path, workspacePath) } : change)
        : [];
      const paths = changes
        .map((c) => `${typeof c.kind === 'string' ? c.kind : 'edit'} ${typeof c.path === 'string' ? c.path : ''}`.trim())
        .filter(Boolean);
      const summary = paths.length > 0 ? paths.join(', ') : 'workspace files';
      if (type === 'item.completed' || type === 'item.started') {
        return {
          currentActivity: `Editing: ${paths.length === 1 ? summary : shortOneLine(summary, 65)}`,
          timelineEvent: {
            id: makeId('evt'),
            ts: nowIso(),
            actor: 'codex',
            kind: 'file_edit',
            title: `${type === 'item.started' ? 'Editing' : 'Updated'} ${paths.length || 1} file(s)`,
            detail: truncateText(paths.join('\n') || JSON.stringify(item), 1200),
            status: type === 'item.completed' ? 'ok' : 'running',
            meta: { changes },
          },
        };
      }
      return null;
    }

    if (itemType === 'reasoning') {
      const text = typeof item.text === 'string' ? item.text : '';
      if (!text || type === 'item.updated') return null;
      return {
        currentActivity: `Thinking: ${shortOneLine(text, 65)}`,
        timelineEvent: {
          id: makeId('evt'),
          ts: nowIso(),
          actor: 'codex',
          kind: 'reasoning',
          title: shortOneLine(text, 100),
          detail: truncateText(text, 1500),
          status: 'ok',
        },
      };
    }

    if (itemType === 'agent_message' || itemType === 'assistant_message' || itemType === 'message') {
      const text = typeof item.text === 'string' ? item.text : '';
      if (!text || type === 'item.updated') return null;
      return {
        currentActivity: 'Codex wrote summary',
        lastMessage: text,
        timelineEvent: {
          id: makeId('evt'),
          ts: nowIso(),
          actor: 'codex',
          kind: 'message',
          title: 'Codex message',
          detail: truncateText(text, 2500),
          status: 'ok',
        },
      };
    }

    if (type === 'item.completed') {
      return {
        currentActivity: `Completed ${itemType}`,
        timelineEvent: {
          id: makeId('evt'),
          ts: nowIso(),
          actor: 'codex',
          kind: 'status',
          title: `Codex item: ${itemType}`,
          detail: truncateText(JSON.stringify(item), 800),
          status: 'ok',
        },
      };
    }
  }

  return null;
}

export interface ResolvedCodexCommand {
  command: string;
  baseArgs: string[];
  display: string;
}

function findDesktopAppCodexBinary(): string | undefined {
  if (process.platform === 'darwin') {
    const macCandidates = [
      '/Applications/Codex.app/Contents/Resources/codex',
      '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
    ];
    for (const candidate of macCandidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return undefined;
  }

  if (process.platform !== 'win32') return undefined;
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return undefined;

  const candidates: Array<{ file: string; mtimeMs: number }> = [];

  // 1) OpenAI Codex Desktop installer copies: %LOCALAPPDATA%\OpenAI\Codex\bin\<id>\codex.exe
  const binRoot = path.join(localAppData, 'OpenAI', 'Codex', 'bin');
  try {
    if (fs.existsSync(binRoot)) {
      for (const entry of fs.readdirSync(binRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const exe = path.join(binRoot, entry.name, 'codex.exe');
        try {
          candidates.push({ file: exe, mtimeMs: fs.statSync(exe).mtimeMs });
        } catch {
          // Folder may be mid-update or hold another helper
        }
      }
    }
  } catch {
    // ignore
  }

  // 2) Microsoft Store package aliases: %LOCALAPPDATA%\Microsoft\WindowsApps\OpenAI.Codex_*\
  const windowsApps = path.join(localAppData, 'Microsoft', 'WindowsApps');
  try {
    if (fs.existsSync(windowsApps)) {
      for (const entry of fs.readdirSync(windowsApps, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith('OpenAI.Codex_')) continue;
        const familyDir = path.join(windowsApps, entry.name);
        let links: string[] = [];
        try {
          links = fs.readdirSync(familyDir);
        } catch {
          continue;
        }
        for (const link of links) {
          try {
            let folder = fs.readlinkSync(path.join(familyDir, link));
            while (
              !path.basename(folder).startsWith('OpenAI.Codex_') &&
              path.dirname(folder) !== folder
            ) {
              folder = path.dirname(folder);
            }
            if (path.basename(folder).startsWith('OpenAI.Codex_')) {
              const exe = path.join(folder, 'app', 'resources', 'codex.exe');
              candidates.push({ file: exe, mtimeMs: fs.statSync(exe).mtimeMs });
            }
          } catch {
            // ignore non-links
          }
        }
      }
    }
  } catch {
    // ignore
  }

  if (candidates.length === 0) return undefined;
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0].file;
}

export function resolveCodexBinary(overrideBin?: string): ResolvedCodexCommand {
  const envBin = overrideBin || process.env.CODEX_BIN;
  if (envBin) {
    if (envBin.endsWith('.js') || envBin.endsWith('.mjs') || envBin.endsWith('.cjs')) {
      return {
        command: process.execPath,
        baseArgs: [envBin],
        display: `node ${envBin}`,
      };
    }
    return { command: envBin, baseArgs: [], display: envBin };
  }

  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const globalCodexJs = path.join(appData, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (fs.existsSync(globalCodexJs)) {
      return {
        command: process.execPath,
        baseArgs: [globalCodexJs],
        display: `node ${globalCodexJs}`,
      };
    }
    const desktopExe = findDesktopAppCodexBinary();
    if (desktopExe) {
      return { command: desktopExe, baseArgs: [], display: desktopExe };
    }
    return { command: 'codex.cmd', baseArgs: [], display: 'codex.cmd' };
  }

  const desktopBin = findDesktopAppCodexBinary();
  if (desktopBin && !process.env.PATH?.split(':').some((dir) => fs.existsSync(path.join(dir, 'codex')))) {
    return { command: desktopBin, baseArgs: [], display: desktopBin };
  }

  return { command: 'codex', baseArgs: [], display: 'codex' };
}

function tryParseStructuredReport(raw?: string): CodexStructuredReport | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as CodexStructuredReport;
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    const match = trimmed.match(/```json\s*([\s\S]*?)```/i);
    if (match?.[1]) {
      try {
        return JSON.parse(match[1]) as CodexStructuredReport;
      } catch {
        // ignore
      }
    }
  }
  return undefined;
}

function looksLikeSchemaError(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes('output_schema') ||
    lower.includes('output-schema') ||
    lower.includes('json_schema') ||
    lower.includes('response_format') ||
    lower.includes('text.format') ||
    lower.includes('structured output')
  );
}

function isModelUnavailableError(text: string): boolean {
  return (
    (/\b404\b/.test(text) && /not found/i.test(text)) ||
    /model_not_found|unsupported model/i.test(text) ||
    // Keep session and output-schema incompatibilities eligible for their own fallback.
    /\b(?:model|gpt-[\w.-]+|codex-[\w.-]+)\b[^\r\n]*?\b(?:not found|is not supported|does not exist)\b/i.test(text) ||
    /^(?:is not supported|does not exist)\b/im.test(text.trim())
  );
}

export function isNonRetryableResumeError(text: string): boolean {
  if (!text) return false;
  if (isModelUnavailableError(text) || parseRateLimitReset(text)) return true;
  const lower = text.toLowerCase();
  return (
    /\b(401|403|429|502|503|504)\b/.test(lower) ||
    lower.includes('rate limit') ||
    lower.includes('rate_limit') ||
    lower.includes('too many requests') ||
    lower.includes('usage limit') ||
    lower.includes('insufficient_quota') ||
    lower.includes('insufficient quota') ||
    lower.includes('insufficient balance') ||
    lower.includes('billing') ||
    lower.includes('invalid_api_key') ||
    lower.includes('invalid api key') ||
    lower.includes('unauthorized') ||
    lower.includes('authentication failed') ||
    lower.includes('account_deactivated') ||
    lower.includes('token expired') ||
    lower.includes('bad gateway') ||
    lower.includes('service unavailable') ||
    lower.includes('gateway timeout') ||
    lower.includes('econnrefused') ||
    lower.includes('econnreset') ||
    lower.includes('etimedout') ||
    lower.includes('enotfound') ||
    lower.includes('socket hang up') ||
    lower.includes('network error')
  );
}

export interface DispatchOptions {
  missionId: string;
  taskId: string;
  prompt: string;
  fallbackFreshPrompt?: string;
  extendRoundLimit?: boolean;
  targetFiles?: string[];
  mode: RoundMode;
  sandboxMode: SandboxMode;
  profile: CodexConnectionProfile;
  model?: string;
  reasoningEffort?: string;
  humanNote?: string;
}

interface ActiveRunState {
  key: string;
  missionId: string;
  taskId: string;
  roundNumber: number;
  ownerId: string;
  workspaceLock: WorkspaceLockHandle;
  settled: boolean;
  completionPromise: Promise<RoundRecord>;
  resolveCompletion: (round: RoundRecord) => void;
  cancelRequested: boolean;
}

export class CodexRunner {
  private readonly store: OrchestratorStore;
  private readonly activeProcesses = new Map<string, ChildProcess>();
  private readonly activeRuns = new Map<string, ActiveRunState>();
  private readonly subagentTrackers = new Map<string, SubagentRolloutTracker>();
  private readonly overrideBin?: string;

  constructor(store: OrchestratorStore, overrideBin?: string) {
    this.store = store;
    this.overrideBin = overrideBin;
  }

  private runKey(missionId: string, taskId: string): string {
    return `${missionId}::${taskId}`;
  }

  private roundKey(missionId: string, taskId: string, roundNumber: number): string {
    return `${missionId}::${taskId}::${roundNumber}`;
  }

  private activeRunForTask(missionId: string, taskId: string): ActiveRunState | undefined {
    return Array.from(this.activeRuns.values()).find(
      (run) => run.missionId === missionId && run.taskId === taskId && !run.settled,
    );
  }

  isRunning(missionId: string, taskId: string): boolean {
    return this.isTaskActive(missionId, taskId);
  }

  isTaskActive(missionId: string, taskId: string): boolean {
    return Boolean(this.activeRunForTask(missionId, taskId));
  }

  private buildChildEnv(profile: CodexConnectionProfile): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (profile.codexHome) {
      const expandedHome = profile.codexHome.startsWith('~/') || profile.codexHome.startsWith('~\\')
        ? path.join(os.homedir(), profile.codexHome.slice(2))
        : profile.codexHome === '~'
          ? os.homedir()
          : profile.codexHome;
      env.CODEX_HOME = expandedHome;
    }
    if (profile.baseUrl) {
      env.OPENAI_BASE_URL = profile.baseUrl;
    } else if (profile.providerType === 'official') {
      delete env.OPENAI_BASE_URL;
    }
    if (profile.apiKeyEnv) {
      const resolvedKey = process.env[profile.apiKeyEnv];
      if (resolvedKey) {
        env.OPENAI_API_KEY = resolvedKey;
      }
    }
    return env;
  }

  private buildCliArgs(params: {
    baseArgs: string[];
    mode: RoundMode;
    workspacePath: string;
    sandboxMode: SandboxMode;
    profile: CodexConnectionProfile;
    model?: string;
    reasoningEffort?: string;
    sessionId?: string;
    lastMessagePath: string;
    schemaPath: string;
    useOutputSchema: boolean;
  }): string[] {
    const args: string[] = [...params.baseArgs];

    if (params.mode === 'resume' && params.sessionId) {
      // Place parent `exec` options (--cd, --sandbox, -p) BEFORE the `resume` subcommand
      // so resumed sessions keep workspace-write permissions instead of reverting to read-only.
      args.push(
        'exec',
        '--cd',
        params.workspacePath,
        '--sandbox',
        params.sandboxMode,
      );
      if (params.profile.codexCliProfile) {
        args.push('-p', params.profile.codexCliProfile);
      }
      args.push(
        'resume',
        params.sessionId,
        '--json',
        '--skip-git-repo-check',
        '-c',
        `sandbox_mode="${params.sandboxMode}"`,
        '-c',
        'approval_policy="never"',
        '--output-last-message',
        params.lastMessagePath,
      );
      if (params.useOutputSchema) {
        args.push('--output-schema', params.schemaPath);
      }
      if (params.model) {
        args.push('-m', params.model);
      }
      if (params.reasoningEffort) {
        args.push('-c', `model_reasoning_effort="${params.reasoningEffort}"`);
      }
      args.push('-');
    } else {
      args.push(
        'exec',
        '--json',
        '--cd',
        params.workspacePath,
        '--sandbox',
        params.sandboxMode,
        '-c',
        'approval_policy="never"',
        '--skip-git-repo-check',
        '--output-last-message',
        params.lastMessagePath,
      );
      if (params.profile.codexCliProfile) {
        args.push('-p', params.profile.codexCliProfile);
      }
      if (params.useOutputSchema) {
        args.push('--output-schema', params.schemaPath);
      }
      if (params.model) {
        args.push('-m', params.model);
      }
      if (params.reasoningEffort) {
        args.push('-c', `model_reasoning_effort="${params.reasoningEffort}"`);
      }
      args.push('-');
    }

    return args;
  }

  async dispatch(opts: DispatchOptions): Promise<RoundRecord> {
    const { mission, task } = this.store.getTask(opts.missionId, opts.taskId);
    const key = this.runKey(mission.id, task.id);
    if (this.activeRunForTask(mission.id, task.id)) {
      throw new Error(`Codex is already running for task ${task.id}. Wait or cancel it first.`);
    }

    const roundNumber = task.rounds.length + 1;
    const effectiveMode: RoundMode =
      opts.mode === 'resume' && !task.codexSessionId ? 'initial' : opts.mode;

    const effectiveModel = opts.model ?? mission.config.model ?? opts.profile.model;
    const effectiveEffort = opts.reasoningEffort ?? mission.config.reasoningEffort;
    const workspaceLock = acquireWorkspaceLock({
      dataDir: this.store.dataDir,
      workspacePath: mission.workspacePath,
      kind: 'codex',
      missionId: mission.id,
      taskId: task.id,
      roundNumber,
    });
    let resolveCompletion!: (round: RoundRecord) => void;
    const completionPromise = new Promise<RoundRecord>((resolve) => {
      resolveCompletion = resolve;
    });
    const activeRun: ActiveRunState = {
      key: this.roundKey(mission.id, task.id, roundNumber),
      missionId: mission.id,
      taskId: task.id,
      roundNumber,
      ownerId: workspaceLock.ownerId,
      workspaceLock,
      settled: false,
      completionPromise,
      resolveCompletion,
      cancelRequested: false,
    };
    this.activeRuns.set(activeRun.key, activeRun);
    const releaseReservation = () => {
      if (activeRun.settled) return;
      activeRun.settled = true;
      this.activeRuns.delete(activeRun.key);
      activeRun.workspaceLock.release();
    };

    let baseline: GitBaseline;
    try {
      baseline = await captureGitBaseline(mission.workspacePath);
    } catch (err) {
      releaseReservation();
      throw err;
    }
    const eventsFile = this.store.getRoundEventsPath(mission.id, task.index, roundNumber);
    const diffPatchFile = this.store.getRoundDiffPath(mission.id, task.index, roundNumber);
    const artifactsDir = this.store.getCodexArtifactsDir(mission.id);
    const schemaPath = path.join(artifactsDir, 'codex-report.schema.json');
    const lastMessagePath = path.join(artifactsDir, `t${task.index + 1}-r${roundNumber}-last-message.txt`);

    try {
      fs.writeFileSync(schemaPath, JSON.stringify(CODEX_REPORT_SCHEMA, null, 2), 'utf8');
    } catch (err) {
      releaseReservation();
      throw err;
    }

    const startedAt = nowIso();
    const round: RoundRecord = {
      roundNumber,
      mode: effectiveMode,
      promptSent: opts.prompt,
      targetFiles: opts.targetFiles ?? task.targetFiles,
      humanNote: opts.humanNote,
      eventsFile,
      codexRun: {
        status: 'starting',
        profileId: opts.profile.id,
        profileName: opts.profile.name,
        providerName: opts.profile.providerName,
        providerType: opts.profile.providerType,
        model: effectiveModel,
        reasoningEffort: effectiveEffort,
        sandboxMode: opts.sandboxMode,
        useOutputSchema: opts.profile.useOutputSchema,
        startedAt,
        lastActivityAt: startedAt,
        currentActivity: 'Launching Codex CLI…',
      },
      evidence: {
        isGitRepo: baseline.isGitRepo,
        baseHead: baseline.baseHead,
        gitStatusBefore: baseline.gitStatusBefore,
        gitStatusAfter: [],
        filesChanged: [],
        diffStat: '',
        diffPatchFile,
        verificationRuns: [],
      },
    };

    // Only consume a retry extension once the workspace is reserved and the round is ready.
    if (opts.extendRoundLimit && roundNumber > mission.config.maxRoundsPerTask) {
      mission.config.maxRoundsPerTask = roundNumber;
    }
    task.rounds.push(round);
    task.currentRound = roundNumber;
    task.status = 'codex_running';
    task.updatedAt = nowIso();
    mission.activeTaskId = task.id;
    mission.status = 'running';
    mission.brainState = {
      phase: 'monitoring',
      message: `Dispatched Round ${roundNumber}/${mission.config.maxRoundsPerTask} (${effectiveMode}, ${opts.profile.name}) to Codex for "${task.title}"`,
      updatedAt: nowIso(),
    };
    try {
      this.store.saveMission(mission);
    } catch (err) {
      releaseReservation();
      throw err;
    }

    try {
      this.store.appendEvent(eventsFile, {
      id: makeId('evt'),
      ts: nowIso(),
      actor: 'brain',
      kind: 'status',
      title: `Dispatched Round ${roundNumber} (${effectiveMode}) via ${opts.profile.name}`,
      detail: opts.prompt.slice(0, 1200),
      status: 'running',
      meta: {
        mode: effectiveMode,
        providerType: opts.profile.providerType,
        profileId: opts.profile.id,
        useOutputSchema: opts.profile.useOutputSchema,
        sandboxMode: opts.sandboxMode,
        model: effectiveModel,
      },
      });
    } catch (err) {
      releaseReservation();
      throw err;
    }

    try {
      this.spawnAttempt({
      key,
      mission,
      task,
      round,
      baseline,
      diffPatchFile,
      eventsFile,
      lastMessagePath,
      schemaPath,
      profile: opts.profile,
      sandboxMode: opts.sandboxMode,
      model: effectiveModel,
      reasoningEffort: effectiveEffort,
      mode: effectiveMode,
      prompt: opts.prompt,
      fallbackFreshPrompt: opts.fallbackFreshPrompt,
      useOutputSchema: opts.profile.useOutputSchema,
      attemptedResumeFallback: false,
      attemptedSchemaFallback: false,
      activeRun,
      });
    } catch (err) {
      releaseReservation();
      throw err;
    }

    return round;
  }

  private spawnAttempt(ctx: {
    key: string;
    mission: MissionRecord;
    task: TaskRecord;
    round: RoundRecord;
    baseline: GitBaseline;
    diffPatchFile: string;
    eventsFile: string;
    lastMessagePath: string;
    schemaPath: string;
    profile: CodexConnectionProfile;
    sandboxMode: SandboxMode;
    model?: string;
    reasoningEffort?: string;
    mode: RoundMode;
    prompt: string;
    fallbackFreshPrompt?: string;
    useOutputSchema: boolean;
    attemptedResumeFallback: boolean;
    attemptedSchemaFallback: boolean;
    activeRun: ActiveRunState;
  }): void {
    const {
      key,
      mission,
      task,
      round,
      baseline,
      diffPatchFile,
      eventsFile,
      lastMessagePath,
      schemaPath,
      profile,
      sandboxMode,
      model,
      reasoningEffort,
      mode,
      prompt,
      useOutputSchema,
      activeRun,
    } = ctx;

    const bin = resolveCodexBinary(this.overrideBin);
    const codexArgs = this.buildCliArgs({
      baseArgs: bin.baseArgs,
      mode,
      workspacePath: mission.workspacePath,
      sandboxMode,
      profile,
      model,
      reasoningEffort,
      sessionId: task.codexSessionId,
      lastMessagePath,
      schemaPath,
      useOutputSchema,
    });

    const child = spawn(bin.command, codexArgs, {
      cwd: mission.workspacePath,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: this.buildChildEnv(profile),
    });

    this.activeProcesses.set(key, child);
    if (child.pid) activeRun.workspaceLock.updateCodexPid(child.pid);
    round.mode = mode;
    round.codexRun.pid = child.pid;
    round.codexRun.status = 'running';
    round.codexRun.useOutputSchema = useOutputSchema;
    round.codexRun.error = undefined;
    round.codexRun.currentActivity = `Codex running (${profile.providerType === 'relay' ? 'Relay' : profile.providerType === 'official' ? 'Official' : 'Local'})…`;
    this.store.saveMission(mission);

    if (child.stdin) {
      child.stdin.write(prompt, 'utf8');
      child.stdin.end();
    }

    let stdoutBuffer = '';
    let stderrAccum = '';
    let saveThrottleTimer: NodeJS.Timeout | null = null;
    const recordActivity = () => {
      round.codexRun.lastActivityAt = nowIso();
      if (saveThrottleTimer) return;
      saveThrottleTimer = setTimeout(() => {
        saveThrottleTimer = null;
        this.store.saveMission(mission);
      }, 300);
    };
    const tracker = new SubagentRolloutTracker({
      codexHome: resolveCodexHomeDir(profile.codexHome),
      onUpdate: (subagents: CodexSubagentState[]) => {
        round.codexRun.subagents = subagents;
        recordActivity();
      },
    });
    this.subagentTrackers.set(key, tracker);

    const handleParsedLine = (line: string) => {
      const parsed = parseCodexJsonLine(line, mission.workspacePath);
      if (!parsed) return;
      if (parsed.sessionId) {
        task.codexSessionId = parsed.sessionId;
      }
      if (parsed.currentActivity) {
        round.codexRun.currentActivity = parsed.currentActivity;
      }
      if (parsed.lastMessage) {
        round.codexRun.lastMessage = parsed.lastMessage;
      }
      if (parsed.tokenUsage) {
        round.codexRun.tokenUsage = parsed.tokenUsage;
        // Compute incremental tokens for resumed sessions when Codex reports cumulative thread usage
        const priorRound = task.rounds
          .slice(0, -1)
          .reverse()
          .find((r) => r.codexRun.tokenUsage);
        const prev = mode === 'resume' ? priorRound?.codexRun.tokenUsage : undefined;
        const currIn = parsed.tokenUsage.inputTokens ?? 0;
        const prevIn = prev?.inputTokens ?? 0;
        if (prev && currIn >= prevIn) {
          const deltaIn = Math.max(0, currIn - prevIn);
          const deltaCached = Math.max(
            0,
            (parsed.tokenUsage.cachedInputTokens ?? 0) - (prev.cachedInputTokens ?? 0),
          );
          const deltaOut = Math.max(
            0,
            (parsed.tokenUsage.outputTokens ?? 0) - (prev.outputTokens ?? 0),
          );
          round.codexRun.incrementalTokenUsage = {
            inputTokens: deltaIn,
            cachedInputTokens: deltaCached,
            outputTokens: deltaOut,
            totalTokens: deltaIn + deltaOut,
          };
        } else {
          round.codexRun.incrementalTokenUsage = { ...parsed.tokenUsage };
        }
      }
      if (parsed.turnCompleted) {
        // Clear transient reconnect errors once the turn actually completes cleanly
        round.codexRun.error = undefined;
        round.codexRun.limitedUntil = undefined;
      } else if (parsed.errorMessage) {
        round.codexRun.error = parsed.errorMessage;
        const resetAt = parseRateLimitReset(parsed.errorMessage);
        if (resetAt) round.codexRun.limitedUntil = resetAt;
      }
      if (parsed.timelineEvent) {
        this.store.appendEvent(eventsFile, parsed.timelineEvent);
      }
      if (parsed.subagentUpdate) {
        tracker.applyCollabUpdate(parsed.subagentUpdate);
        round.codexRun.subagents = tracker.getSnapshot();
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      recordActivity();
      stdoutBuffer += chunk.toString('utf8');
      let nl = stdoutBuffer.indexOf('\n');
      while (nl >= 0) {
        const line = stdoutBuffer.slice(0, nl);
        stdoutBuffer = stdoutBuffer.slice(nl + 1);
        handleParsedLine(line);
        nl = stdoutBuffer.indexOf('\n');
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      stderrAccum += text;
      if (stderrAccum.length > 20_000) stderrAccum = stderrAccum.slice(-10_000);

      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (trimmed.includes('arg0') && trimmed.includes('WARNING:')) continue;
        this.store.appendEvent(eventsFile, {
          id: makeId('evt'),
          ts: nowIso(),
          actor: 'codex',
          kind: trimmed.toLowerCase().includes('error') ? 'error' : 'status',
          title: 'Codex stderr',
          detail: truncateText(trimmed, 800),
          status: trimmed.toLowerCase().includes('error') ? 'error' : 'warn',
        });
      }
    });

    let attemptSettled = false;
    const finalizeAttempt = async (exitCode: number | null, spawnErr?: Error) => {
      if (attemptSettled) return;
      attemptSettled = true;

      if (stdoutBuffer.trim()) {
        handleParsedLine(stdoutBuffer);
        stdoutBuffer = '';
      }
      tracker.stop();
      this.subagentTrackers.delete(key);
      if (saveThrottleTimer) {
        clearTimeout(saveThrottleTimer);
        saveThrottleTimer = null;
      }

      this.activeProcesses.delete(key);

      const wasCancelled = activeRun.cancelRequested || round.codexRun.status === 'cancelled';
      const failed = Boolean(spawnErr || exitCode === null || exitCode !== 0);
      const combinedError = [spawnErr?.message, round.codexRun.error, stderrAccum].filter(Boolean).join('\n');

      // Automatic Relay Compatibility Fallback #1: `--output-schema` rejected by provider
      if (
        !wasCancelled && failed && useOutputSchema && !ctx.attemptedSchemaFallback &&
        looksLikeSchemaError(combinedError) && !isModelUnavailableError(combinedError)
      ) {
        round.codexRun.fallbackTriggered = 'disabled_output_schema';
        this.store.appendEvent(eventsFile, {
          id: makeId('evt'),
          ts: nowIso(),
          actor: 'system',
          kind: 'status',
          title: 'Auto-fallback: Provider rejected --output-schema; retrying without schema',
          detail: truncateText(combinedError, 600),
          status: 'warn',
        });
        this.spawnAttempt({ ...ctx, useOutputSchema: false, attemptedSchemaFallback: true });
        return;
      }

      // Automatic Relay Compatibility Fallback #2: `codex exec resume` failed -> fresh retry
      // ONLY for session/resume incompatibilities; skip on model, rate-limit, auth, quota, or network failures
      // so we never double-burn full-context tokens or wipe a resumable session.
      if (
        !wasCancelled &&
        failed &&
        mode === 'resume' &&
        profile.reworkStrategy === 'auto_resume' &&
        !ctx.attemptedResumeFallback &&
        ctx.fallbackFreshPrompt
      ) {
        if (isNonRetryableResumeError(combinedError)) {
          this.store.appendEvent(eventsFile, {
            id: makeId('evt'),
            ts: nowIso(),
            actor: 'system',
            kind: 'status',
            title: 'Skipped fresh_retry fallback: non-retryable error (session preserved)',
            detail: truncateText(combinedError, 600),
            status: 'warn',
          });
        } else {
          round.codexRun.fallbackTriggered = 'resume_to_fresh_retry';
          round.promptSent = ctx.fallbackFreshPrompt;
          task.codexSessionId = undefined;
          this.store.appendEvent(eventsFile, {
            id: makeId('evt'),
            ts: nowIso(),
            actor: 'system',
            kind: 'status',
            title: `Auto-fallback: codex exec resume failed (exit ${exitCode ?? 'err'}) -> retrying as fresh session with full review context`,
            detail: truncateText(combinedError, 600),
            status: 'warn',
          });
          this.spawnAttempt({
            ...ctx,
            mode: 'fresh_retry',
            prompt: ctx.fallbackFreshPrompt,
            attemptedResumeFallback: true,
          });
          return;
        }
      }

      if (fs.existsSync(lastMessagePath)) {
        try {
          const msg = fs.readFileSync(lastMessagePath, 'utf8').trim();
          if (msg) round.codexRun.lastMessage = msg;
        } catch {
          // ignore
        }
      }
      round.codexRun.structuredReport = tryParseStructuredReport(round.codexRun.lastMessage);
      round.codexRun.exitCode = exitCode;
      round.codexRun.status = 'collecting_evidence';
      round.codexRun.currentActivity = 'Collecting Git evidence';
      task.status = 'verifying';
      this.store.saveMission(mission);

      let evidenceError: Error | undefined;
      try {
        const evidence = await collectGitEvidence(
          mission.workspacePath,
          baseline,
          diffPatchFile,
          (file, content) => this.store.writeDiffPatch(file, content),
          { readOnly: round.codexRun.sandboxMode === 'read-only', targetFiles: round.targetFiles },
        );
        round.evidence = evidence;
        this.store.appendEvent(eventsFile, {
          id: makeId('evt'),
          ts: nowIso(),
          actor: 'verifier',
          kind: 'verification',
          title: `Collected Git evidence: ${evidence.filesChanged.length} file(s) changed`,
          detail: evidence.diffStat,
          status: 'ok',
        });
      } catch (err) {
        evidenceError = err instanceof Error ? err : new Error(String(err));
      }

      const finalFailed = failed || Boolean(evidenceError);
      round.codexRun.finishedAt = nowIso();
      if (wasCancelled) {
        round.codexRun.status = 'cancelled';
        round.codexRun.currentActivity = 'Cancelled';
        task.status = 'cancelled';
        mission.status = 'cancelled';
        mission.brainState = {
          phase: 'waiting_user',
          message: `Codex Round ${round.roundNumber} was cancelled.`,
          updatedAt: nowIso(),
        };
      } else if (finalFailed) {
        round.codexRun.status = 'failed';
        round.codexRun.error =
          evidenceError?.message ||
          spawnErr?.message ||
          round.codexRun.error ||
          stderrAccum.trim().slice(-1000) ||
          (exitCode === null ? 'Codex exited without an exit code.' : `Codex exited with code ${exitCode}`);
        if (isModelUnavailableError(round.codexRun.error)) {
          const models = inspectCodexEnvironment(profile.codexHome).cachedModels.slice(0, 6);
          if (models.length) {
            round.codexRun.error += `\nHint: available cached models: ${models.map((m) => m.id).join(', ')}`;
          }
        }
        const resetAt = parseRateLimitReset(round.codexRun.error);
        if (resetAt) {
          round.codexRun.limitedUntil = resetAt;
          round.codexRun.currentActivity = 'Usage limit reached';
        } else {
          round.codexRun.currentActivity = `Failed (exit ${exitCode ?? 'err'})`;
        }
        task.status = 'failed';
        mission.brainState = {
          phase: 'reviewing',
          message: resetAt
            ? `Codex hit usage limit (resets around ${new Date(resetAt).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })}).`
            : `Codex Round ${round.roundNumber} exited with error (${exitCode ?? 'spawn error'}). Brain inspecting.`,
          updatedAt: nowIso(),
        };
      } else {
        round.codexRun.error = undefined;
        round.codexRun.limitedUntil = undefined;
        round.codexRun.status = 'completed';
        const filesChanged = round.evidence.filesChanged.length;
        round.codexRun.currentActivity = `Completed (${filesChanged} file(s) changed)`;
        task.status = 'in_review';
        mission.status = 'reviewing';
        mission.brainState = {
          phase: 'reviewing',
          message: `Codex finished Round ${round.roundNumber} (${filesChanged} files changed). Ready for Antigravity review.`,
          updatedAt: nowIso(),
        };
      }

      task.updatedAt = nowIso();
      try {
        this.store.saveMission(mission);
      } finally {
        activeRun.settled = true;
        this.activeRuns.delete(activeRun.key);
        activeRun.workspaceLock.release();
        activeRun.resolveCompletion(round);
        this.store.emit('codex:finished', { missionId: mission.id, taskId: task.id, roundNumber: round.roundNumber });
      }
    };

    child.on('error', (err) => {
      void finalizeAttempt(-1, err);
    });

    child.on('close', (code) => {
      void finalizeAttempt(code);
    });
  }

  cancel(missionId: string, taskId: string, reason = 'Cancelled by request'): boolean {
    const key = this.runKey(missionId, taskId);
    const child = this.activeProcesses.get(key);
    const activeRun = this.activeRunForTask(missionId, taskId);
    const { mission, task } = this.store.getTask(missionId, taskId);
    const latestRound = task.rounds[task.rounds.length - 1];

    if (!child && !activeRun) {
      return false;
    }

    if (activeRun) activeRun.cancelRequested = true;

    this.subagentTrackers.get(key)?.stop();

    if (latestRound) {
      latestRound.codexRun.status = 'cancelled';
      latestRound.codexRun.error = reason;
      latestRound.codexRun.currentActivity = `Cancelling: ${reason}`;
      this.store.appendEvent(latestRound.eventsFile, {
        id: makeId('evt'),
        ts: nowIso(),
        actor: 'human',
        kind: 'status',
        title: 'Codex run cancelled',
        detail: reason,
        status: 'warn',
      });
    }
    this.store.saveMission(mission);

    if (!child) return true;
    if (child.pid) {
      killProcessTree(child.pid);
    } else {
      child.kill();
    }
    return true;
  }

  async waitForCompletion(
    missionId: string,
    taskId: string,
    timeoutSeconds = 120,
    roundNumber?: number,
  ): Promise<{ finished: boolean; timedOut: boolean; notDispatched?: boolean; round: RoundRecord | undefined }> {
    const { task } = this.store.getTask(missionId, taskId);
    const targetRound = roundNumber === undefined
      ? task.rounds[task.rounds.length - 1]
      : task.rounds.find((round) => round.roundNumber === roundNumber);
    if (!targetRound) {
      return { finished: false, timedOut: false, notDispatched: true, round: undefined };
    }

    const activeRun = this.activeRuns.get(this.roundKey(missionId, taskId, targetRound.roundNumber));
    if (!activeRun) {
      return { finished: true, timedOut: false, round: targetRound };
    }

    if (timeoutSeconds <= 0) {
      return { finished: false, timedOut: false, round: targetRound };
    }

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        cleanup();
        const latestTask = this.store.getTask(missionId, taskId).task;
        resolve({
          finished: false,
          timedOut: true,
          round: latestTask.rounds.find((round) => round.roundNumber === targetRound.roundNumber),
        });
      }, Math.min(150, Math.max(1, timeoutSeconds)) * 1000);

      const cleanup = () => {
        clearTimeout(timer);
      };

      void activeRun.completionPromise.then((round) => {
        cleanup();
        resolve({ finished: true, timedOut: false, round });
      });
    });
  }
}
