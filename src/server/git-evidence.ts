import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { makeId } from './store.js';
import type { FileChangeStat, RoundEvidence, VerificationRunResult } from './types.js';

const execFileAsync = promisify(execFile);

export interface GitBaseline {
  isGitRepo: boolean;
  workspaceRoot?: string;
  baseHead?: string;
  gitStatusBefore: string[];
  untrackedSnapshot?: Record<string, { size: number; mtimeMs: number }>;
}

async function resolveGitWorktreeRoot(workspacePath: string): Promise<string | undefined> {
  const root = await runGit(workspacePath, ['rev-parse', '--show-toplevel']);
  return root.ok && root.stdout.trim() ? path.resolve(root.stdout.trim()) : undefined;
}

async function runGit(workspacePath: string, args: string[], timeoutMs = 15000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd: workspacePath,
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true,
    });
    return { ok: true, stdout: stdout ?? '', stderr: stderr ?? '' };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? e.message ?? '',
    };
  }
}

async function readGitStatus(root: string) {
  const status = await runGit(root, ['status', '--porcelain', '-z', '-uall']);
  if (!status.ok) return [];
  const records = status.stdout.split('\0');
  const entries = [];
  for (let i = 0; i < records.length; i++) {
    const line = records[i];
    if (line.length < 4) continue;
    const code = line.slice(0, 2);
    const relPath = line.slice(3);
    // With -z, renames and copies put the original path in the next record.
    const display = /[RC]/.test(code) ? `${code} ${records[++i]} -> ${relPath}` : line;
    entries.push({ code, relPath, display });
  }
  return entries;
}

function statusPreview(entries: { display: string }[]): string[] {
  const limit = 80;
  const lines = entries.slice(0, limit).map((entry) => entry.display);
  if (entries.length > limit) lines.push(`... (+${entries.length - limit} more entries)`);
  return lines;
}

function fingerprint(root: string, relPath: string) {
  try {
    const { size, mtimeMs } = fs.statSync(path.join(root, relPath));
    return { size, mtimeMs };
  } catch {
    // The file may have disappeared or become inaccessible since git status.
    return undefined;
  }
}

export async function captureGitBaseline(workspacePath: string): Promise<GitBaseline> {
  const workspaceRoot = await resolveGitWorktreeRoot(workspacePath);
  if (!workspaceRoot) {
    return { isGitRepo: false, gitStatusBefore: [] };
  }

  const head = await runGit(workspaceRoot, ['rev-parse', '--short', 'HEAD']);
  const entries = await readGitStatus(workspaceRoot);
  const baseline: GitBaseline = {
    isGitRepo: true,
    workspaceRoot,
    baseHead: head.ok ? head.stdout.trim() : undefined,
    gitStatusBefore: statusPreview(entries),
  };
  if (!baseline.baseHead) {
    const snapshot: NonNullable<GitBaseline['untrackedSnapshot']> = Object.create(null);
    for (const { code, relPath } of entries) {
      if (code !== '??') continue;
      const stat = fingerprint(workspaceRoot, relPath);
      if (stat) snapshot[relPath] = stat;
    }
    baseline.untrackedSnapshot = snapshot;
  }
  return baseline;
}

function mapPorcelainStatus(code: string): FileChangeStat['status'] {
  const c = code.trim();
  if (code === '??') return 'untracked';
  if (c.includes('A')) return 'added';
  if (c.includes('D')) return 'deleted';
  if (c.includes('R')) return 'renamed';
  if (c.includes('M')) return 'modified';
  return 'unknown';
}

function formatUntrackedFileDiff(workspacePath: string, relPath: string): { additions: number; patch: string } {
  const fullPath = path.join(workspacePath, relPath);
  try {
    const stat = fs.statSync(fullPath);
    if (!stat.isFile()) return { additions: 0, patch: '' };
    if (stat.size > 200 * 1024) {
      return {
        additions: 0,
        patch: `diff --git a/${relPath} b/${relPath}\nnew file\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1 @@\n+[File too large to inline: ${stat.size} bytes]\n`,
      };
    }
    const buf = fs.readFileSync(fullPath);
    // Simple binary check (null byte in first 4KB)
    const sample = buf.subarray(0, Math.min(buf.length, 4096));
    if (sample.includes(0)) {
      return {
        additions: 0,
        patch: `diff --git a/${relPath} b/${relPath}\nnew binary file (${stat.size} bytes)\n`,
      };
    }
    const text = buf.toString('utf8');
    const lines = text.split(/\r?\n/);
    const maxInlineLines = 400;
    const shown = lines.slice(0, maxInlineLines);
    const body = shown.map((line) => `+${line}`).join('\n');
    const truncatedNotice =
      lines.length > maxInlineLines
        ? `\n+... [${lines.length - maxInlineLines} more lines omitted]`
        : '';
    const patch = [
      `diff --git a/${relPath} b/${relPath}`,
      `new file`,
      `--- /dev/null`,
      `+++ b/${relPath}`,
      `@@ -0,0 +1,${lines.length} @@`,
      body + truncatedNotice,
      '',
    ].join('\n');
    return { additions: lines.length, patch };
  } catch {
    return { additions: 0, patch: '' };
  }
}

export async function collectGitEvidence(
  workspacePath: string,
  baseline: GitBaseline,
  diffPatchFile: string,
  writePatch: (file: string, content: string) => void,
): Promise<RoundEvidence> {
  const collectedAt = new Date().toISOString();
  if (!baseline.isGitRepo) {
    return {
      isGitRepo: false,
      gitStatusBefore: baseline.gitStatusBefore,
      gitStatusAfter: [],
      filesChanged: [],
      diffStat: 'Workspace is not a Git repository; git diff unavailable.',
      collectedAt,
      verificationRuns: [],
    };
  }

  const workspaceRoot = baseline.workspaceRoot ?? (await resolveGitWorktreeRoot(workspacePath)) ?? path.resolve(workspacePath);

  const gitStatusAfter = await readGitStatus(workspaceRoot);

  // Use git diff HEAD when HEAD exists, otherwise git diff
  const diffArgs = baseline.baseHead ? ['diff', 'HEAD'] : ['diff'];
  const numstatArgs = baseline.baseHead ? ['diff', '--numstat', 'HEAD'] : ['diff', '--numstat'];
  const statArgs = baseline.baseHead ? ['diff', '--stat', 'HEAD'] : ['diff', '--stat'];

  const [diffRes, numstatRes, statRes] = await Promise.all([
    runGit(workspaceRoot, diffArgs, 20000),
    runGit(workspaceRoot, numstatArgs, 15000),
    runGit(workspaceRoot, statArgs, 15000),
  ]);

  const numstatMap = new Map<string, { additions: number; deletions: number }>();
  if (numstatRes.ok) {
    for (const line of numstatRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      if (parts.length >= 3) {
        const additions = parts[0] === '-' ? 0 : Number.parseInt(parts[0], 10) || 0;
        const deletions = parts[1] === '-' ? 0 : Number.parseInt(parts[1], 10) || 0;
        const filePath = parts.slice(2).join('\t').trim();
        numstatMap.set(filePath, { additions, deletions });
      }
    }
  }

  const filesChanged: FileChangeStat[] = [];
  const untrackedPatches: string[] = [];

  for (const { code, relPath } of gitStatusAfter) {
    const status = mapPorcelainStatus(code);
    if (status === 'untracked') {
      const before = !baseline.baseHead && baseline.untrackedSnapshot?.[relPath];
      if (before) {
        const after = fingerprint(workspaceRoot, relPath);
        if (!after || (before.size === after.size && before.mtimeMs === after.mtimeMs)) continue;
      }
      const untracked = formatUntrackedFileDiff(workspaceRoot, relPath);
      filesChanged.push({
        path: relPath,
        status: 'untracked',
        additions: untracked.additions,
        deletions: 0,
      });
      if (untracked.patch) {
        untrackedPatches.push(untracked.patch);
      }
    } else {
      const counts = numstatMap.get(relPath) ?? { additions: 0, deletions: 0 };
      filesChanged.push({
        path: relPath,
        status,
        additions: counts.additions,
        deletions: counts.deletions,
      });
    }
  }

  const combinedPatch = [diffRes.stdout.trimEnd(), ...untrackedPatches]
    .filter((s) => s.length > 0)
    .join('\n\n');

  writePatch(diffPatchFile, combinedPatch);

  const untrackedSummary =
    untrackedPatches.length > 0
      ? `\nUntracked new files: ${untrackedPatches.length}`
      : '';
  const diffStat = ((statRes.stdout || '').trim() + untrackedSummary).trim() || 'No working tree changes detected.';

  return {
    isGitRepo: true,
    baseHead: baseline.baseHead,
    gitStatusBefore: baseline.gitStatusBefore,
    gitStatusAfter: statusPreview(gitStatusAfter),
    filesChanged,
    diffStat,
    diffPatchFile,
    collectedAt,
    verificationRuns: [],
  };
}

export function killProcessTree(pid: number): void {
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.unref();
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // ignore
      }
    }
  } else {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // ignore
      }
    }
  }
}

function tailString(text: string, maxChars = 8000): string {
  if (text.length <= maxChars) return text;
  return `... [truncated ${text.length - maxChars} chars] ...\n` + text.slice(-maxChars);
}

export async function runVerificationCommand(
  workspacePath: string,
  command: string,
  timeoutMs = 120_000,
): Promise<VerificationRunResult> {
  const started = Date.now();
  const id = makeId('chk');
  const ranAt = new Date().toISOString();

  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd: workspacePath,
      shell: true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) killProcessTree(child.pid);
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      if (stdout.length > 100_000) stdout = stdout.slice(-50_000);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 100_000) stderr = stderr.slice(-50_000);
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        id,
        command,
        exitCode: -1,
        passed: false,
        durationMs: Date.now() - started,
        stdoutTail: tailString(stdout),
        stderrTail: tailString(stderr + `\nProcess error: ${err.message}`),
        ranAt,
      });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      const effectiveCode = timedOut ? -1 : code;
      const timeoutNote = timedOut ? `\nCommand timed out after ${Math.round(timeoutMs / 1000)}s.` : '';
      resolve({
        id,
        command,
        exitCode: effectiveCode,
        passed: !timedOut && code === 0,
        durationMs: Date.now() - started,
        stdoutTail: tailString(stdout),
        stderrTail: tailString(stderr + timeoutNote),
        ranAt,
      });
    });
  });
}
