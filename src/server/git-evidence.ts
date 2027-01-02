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
  fileFingerprints?: Record<string, { size: number; mtimeMs: number; status: string }>;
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
  if (!status.ok) throw new Error(`git status failed: ${status.stderr}`);
  const records = status.stdout.split('\0');
  const entries = new Map<string, { code: string; relPath: string; original?: string; display: string }>();
  for (let i = 0; i < records.length; i++) {
    const line = records[i];
    if (line.length < 4) continue;
    const code = line.slice(0, 2);
    const relPath = line.slice(3);
    // With -z, renames and copies put the original path in the next record.
    const original = /[RC]/.test(code) ? records[++i] : undefined;
    const display = original ? `${code} ${original} -> ${relPath}` : line;
    // A staged deletion can also be untracked at the same path.
    const previous = entries.get(relPath);
    if (previous) {
      previous.code += code;
      previous.display += `\n${display}`;
    } else {
      entries.set(relPath, { code, relPath, original, display });
    }
  }
  return [...entries.values()];
}

function statusPreview(entries: { display: string }[]): string[] {
  const limit = 80;
  const lines = entries.slice(0, limit).map((entry) => entry.display);
  if (entries.length > limit) lines.push(`... (+${entries.length - limit} more entries)`);
  return lines;
}

function fingerprint(root: string, relPath: string, status: string) {
  const stat = fs.lstatSync(path.join(root, relPath), { throwIfNoEntry: false });
  return stat ? { size: stat.size, mtimeMs: stat.mtimeMs, status } : { size: -1, mtimeMs: -1, status };
}

export async function captureGitBaseline(workspacePath: string): Promise<GitBaseline> {
  const workspaceRoot = await resolveGitWorktreeRoot(workspacePath);
  if (!workspaceRoot) {
    return { isGitRepo: false, gitStatusBefore: [] };
  }

  const head = await runGit(workspaceRoot, ['rev-parse', '--short', 'HEAD']);
  const entries = await readGitStatus(workspaceRoot);
  const fileFingerprints = Object.fromEntries(entries.map(({ code, relPath }) =>
    [relPath, fingerprint(workspaceRoot, relPath, code)]));
  const baseline: GitBaseline = {
    isGitRepo: true,
    workspaceRoot,
    baseHead: head.ok ? head.stdout.trim() : undefined,
    gitStatusBefore: statusPreview(entries),
    fileFingerprints,
  };
  if (!baseline.baseHead) {
    const snapshot: NonNullable<GitBaseline['untrackedSnapshot']> = Object.create(null);
    for (const { code, relPath } of entries) {
      if (code !== '??') continue;
      const { size, mtimeMs } = fileFingerprints[relPath];
      snapshot[relPath] = { size, mtimeMs };
    }
    baseline.untrackedSnapshot = snapshot;
  }
  return baseline;
}

function mapPorcelainStatus(code: string): FileChangeStat['status'] {
  const c = code.trim();
  if (code.endsWith('??')) return 'untracked';
  if (c.includes('D')) return 'deleted';
  if (c.includes('A')) return 'added';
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
  options?: { readOnly?: boolean; targetFiles?: string[] },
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
  const before = baseline.fileFingerprints ?? baseline.untrackedSnapshot;
  const disappeared = new Set(Object.keys(before ?? {}));
  const changed = new Set<string>();
  for (const { code, relPath } of gitStatusAfter) {
    disappeared.delete(relPath);
    const prior = before?.[relPath];
    const after = fingerprint(workspaceRoot, relPath, code);
    if (!prior || (baseline.fileFingerprints?.[relPath]?.status ?? '??') !== code ||
        prior.size !== after.size || prior.mtimeMs !== after.mtimeMs) {
      changed.add(relPath);
    }
  }
  for (const file of disappeared) changed.add(file);
  const evidence: RoundEvidence = {
    isGitRepo: true,
    baseHead: baseline.baseHead,
    gitStatusBefore: baseline.gitStatusBefore,
    gitStatusAfter: statusPreview(gitStatusAfter),
    filesChanged: [],
    thisRoundFiles: [...changed],
    diffStat: 'No working tree changes detected (read-only).',
    collectedAt,
    verificationRuns: [],
  };
  if (options?.readOnly && !changed.size) return evidence;

  const tracked = baseline.baseHead ? gitStatusAfter.filter(({ code }) => code !== '??') : [];
  const touched = tracked.filter(({ relPath }) => changed.has(relPath));
  const touchedPaths = touched.flatMap(({ relPath, original }) =>
    original ? [original, relPath] : [relPath]);
  const paths = touched.length === tracked.length ? [] : touchedPaths;
  const [diffRes, numstatRes, statRes, checkRes] = await Promise.all([
    touched.length ? runGit(workspaceRoot, ['--literal-pathspecs', 'diff', 'HEAD', '--', ...paths], 20000) : undefined,
    tracked.length ? runGit(workspaceRoot, ['diff', '--numstat', 'HEAD']) : undefined,
    touched.length ? runGit(workspaceRoot, ['--literal-pathspecs', 'diff', '--stat', 'HEAD', '--', ...paths]) : undefined,
    !options?.readOnly && touchedPaths.length
      ? runGit(workspaceRoot, ['--literal-pathspecs', 'diff', '--check', 'HEAD', '--', ...touchedPaths])
      : undefined,
  ]);
  if (diffRes && !diffRes.ok) throw new Error(`git diff failed: ${diffRes.stderr}`);

  const numstatMap = new Map<string, { additions: number; deletions: number }>();
  if (numstatRes?.ok) {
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

  const { filesChanged } = evidence;
  const newFilePatches: string[] = [];

  for (const { code, relPath } of gitStatusAfter) {
    const status = mapPorcelainStatus(code);
    if (!baseline.baseHead && status === 'untracked' && !changed.has(relPath)) continue;
    let counts = numstatMap.get(relPath) ?? { additions: 0, deletions: 0 };
    // Before the first commit even staged additions have no HEAD to diff against.
    if (changed.has(relPath) && (status === 'untracked' || (!baseline.baseHead && status === 'added'))) {
      const added = formatUntrackedFileDiff(workspaceRoot, relPath);
      counts = { additions: added.additions, deletions: counts.deletions };
      if (added.patch) newFilePatches.push(added.patch);
    }
    filesChanged.push({ path: relPath, status, ...counts });
  }

  for (const file of disappeared) {
    const status = fs.existsSync(path.join(workspaceRoot, file)) ? 'restored' : 'deleted';
    filesChanged.push({ path: file, status, additions: 0, deletions: 0 });
  }
  const combinedPatch = [diffRes?.stdout.trimEnd() ?? '', ...newFilePatches]
    .filter((s) => s.length > 0)
    .join('\n\n');

  writePatch(diffPatchFile, combinedPatch);

  if (!options?.readOnly && changed.size) {
    const warnings: string[] = [];
    const normalize = (file: string) => path.resolve(workspaceRoot, file.replace(/\\/g, '/')).replace(/\\/g, '/').toLowerCase();
    const targets = options?.targetFiles?.filter((file) => file.trim()).map(normalize);
    if (targets?.length) {
      const outside = [...changed].filter((file) => {
        const name = normalize(file);
        return !targets.some((target) => name === target || name.startsWith(`${target}/`));
      });
      if (outside.length) warnings.push(`Out-of-scope edits (advisory): ${outside.join(', ')}`);
    }
    if (/^\+[ \t]*(?:<<<<<<<|=======|>>>>>>>)(?:\s|$)/m.test(combinedPatch)) {
      warnings.push('New Git conflict markers detected in added lines.');
    }
    if (checkRes && !checkRes.ok) {
      const summary = (checkRes.stdout.trim() || checkRes.stderr.trim()).split(/\r?\n/).slice(0, 6).join(' ').slice(0, 500);
      warnings.push(`git diff --check (whitespace or conflict markers): ${summary}`);
    }
    const temporary = filesChanged.filter(({ path: file, status }) =>
      changed.has(file) && status !== 'deleted' && /(?:^|[\\/])(?:\.tmp[\\/]|debug-[^\\/]*\.mjs$)|\.(?:tmp|bak|orig)$/i.test(file));
    if (temporary.length) warnings.push(`Temporary files left behind: ${temporary.map((f) => f.path).join(', ')}`);
    if (warnings.length) evidence.hygieneWarnings = warnings;
  }

  const newFileSummary = newFilePatches.length ? `${baseline.baseHead ? 'Untracked new' : 'New'} files: ${newFilePatches.length}` : '';
  const removedSummary = disappeared.size ? `Restored or removed paths: ${disappeared.size}` : '';
  const diffStat = [statRes?.stdout.trim(), newFileSummary, removedSummary].filter(Boolean).join('\n') || 'No working tree changes detected.';

  return {
    ...evidence,
    priorUnchangedCount: filesChanged.length - changed.size,
    diffStat,
    diffPatchFile,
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

function verificationOutput(text: string, maxChars = 8000): string {
  if (text.length <= maxChars) return text;
  const half = Math.floor(maxChars / 2);
  return `${text.slice(0, half)}\n... [truncated] ...\n${text.slice(-half)}`;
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
      if (stdout.length > 100_000) stdout = verificationOutput(stdout, 50_000);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 100_000) stderr = verificationOutput(stderr, 50_000);
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        id,
        command,
        exitCode: -1,
        passed: false,
        durationMs: Date.now() - started,
        stdoutTail: verificationOutput(stdout),
        stderrTail: verificationOutput(stderr + `\nProcess error: ${err.message}`),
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
        stdoutTail: verificationOutput(stdout),
        stderrTail: verificationOutput(stderr + timeoutNote),
        ranAt,
      });
    });
  });
}
