import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export type WorkspaceLockKind = 'codex' | 'verify';

export interface WorkspaceLockHolder {
  ownerId: string;
  kind: WorkspaceLockKind;
  workspaceRoot: string;
  serverPid: number;
  codexPid?: number;
  missionId: string;
  taskId: string;
  roundNumber: number;
  createdAt: string;
  updatedAt: string;
}

export class WorkspaceBusyError extends Error {
  readonly code = 'workspace_busy';
  readonly holder: WorkspaceLockHolder;

  constructor(holder: WorkspaceLockHolder) {
    super(`Workspace is busy: ${holder.workspaceRoot} (mission ${holder.missionId}, task ${holder.taskId}, round ${holder.roundNumber})`);
    this.name = 'WorkspaceBusyError';
    this.holder = holder;
  }
}

export interface AcquireWorkspaceLockOptions {
  dataDir: string;
  workspacePath: string;
  kind: WorkspaceLockKind;
  missionId: string;
  taskId: string;
  roundNumber: number;
  ownerId?: string;
  codexPid?: number;
}

export interface WorkspaceLockHandle {
  ownerId: string;
  workspaceRoot: string;
  updateCodexPid(pid: number): void;
  release(): void;
}

const memoryLocks = new Map<string, WorkspaceLockHolder>();

function nowIso(): string {
  return new Date().toISOString();
}

function makeOwnerId(): string {
  return `lock_${crypto.randomBytes(8).toString('hex')}`;
}

function normalizePath(input: string): string {
  const resolved = path.resolve(input);
  let real = resolved;
  try {
    real = fs.realpathSync.native(resolved);
  } catch {
    // A workspace may be created after the server starts.
  }
  const normalized = path.normalize(real).replace(/[\\/]+/g, path.sep).replace(/[\\/]$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function resolveWorkspaceRoot(workspacePath: string): { root: string; isGitRepo: boolean } {
  const resolved = normalizePath(workspacePath);
  try {
    const output = execFileSync('git', ['-C', resolved, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
    if (output) return { root: normalizePath(output), isGitRepo: true };
  } catch {
    // Non-Git workspace.
  }
  return { root: resolved, isGitRepo: false };
}

function isSameOrNested(parent: string, child: string): boolean {
  if (parent === child) return true;
  const relative = path.relative(parent, child);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function lockFilePath(dataDir: string, workspaceRoot: string): string {
  const digest = crypto.createHash('sha256').update(workspaceRoot).digest('hex');
  return path.join(path.resolve(dataDir), 'locks', `${digest}.lock.json`);
}

function isPidAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

function holderIsLive(holder: Partial<WorkspaceLockHolder>): holder is WorkspaceLockHolder {
  if (!holder || typeof holder !== 'object') return false;
  const serverAlive = isPidAlive(holder.serverPid);
  return holder.codexPid === undefined ? serverAlive : serverAlive || isPidAlive(holder.codexPid);
}

function readLock(file: string): WorkspaceLockHolder | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<WorkspaceLockHolder>;
    if (
      typeof parsed.ownerId !== 'string' ||
      (parsed.kind !== 'codex' && parsed.kind !== 'verify') ||
      typeof parsed.workspaceRoot !== 'string' ||
      typeof parsed.serverPid !== 'number' ||
      (parsed.codexPid !== undefined && typeof parsed.codexPid !== 'number') ||
      typeof parsed.missionId !== 'string' ||
      typeof parsed.taskId !== 'string' ||
      typeof parsed.roundNumber !== 'number' ||
      typeof parsed.createdAt !== 'string' ||
      typeof parsed.updatedAt !== 'string'
    ) {
      return undefined;
    }
    return parsed as WorkspaceLockHolder;
  } catch {
    return undefined;
  }
}

function removeStaleLock(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') throw err;
  }
}

function listLockFiles(dataDir: string): string[] {
  const dir = path.join(path.resolve(dataDir), 'locks');
  try {
    return fs.readdirSync(dir).filter((entry) => entry.endsWith('.lock.json')).map((entry) => path.join(dir, entry));
  } catch {
    return [];
  }
}

function findConflictingHolder(dataDir: string, workspaceRoot: string): WorkspaceLockHolder | undefined {
  for (const [file, holder] of memoryLocks) {
    if (!holderIsLive(holder)) {
      memoryLocks.delete(file);
      continue;
    }
    if (isSameOrNested(holder.workspaceRoot, workspaceRoot) || isSameOrNested(workspaceRoot, holder.workspaceRoot)) {
      return holder;
    }
  }

  for (const file of listLockFiles(dataDir)) {
    const holder = readLock(file);
    if (!holder) {
      removeStaleLock(file);
      continue;
    }
    if (!holderIsLive(holder)) {
      removeStaleLock(file);
      continue;
    }
    if (isSameOrNested(holder.workspaceRoot, workspaceRoot) || isSameOrNested(workspaceRoot, holder.workspaceRoot)) {
      return holder;
    }
  }
  return undefined;
}

function writeLock(file: string, holder: WorkspaceLockHolder): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'wx');
  try {
    fs.writeFileSync(fd, JSON.stringify(holder), 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function updateLockFile(file: string, ownerId: string, update: (holder: WorkspaceLockHolder) => void): void {
  const current = readLock(file);
  if (!current || current.ownerId !== ownerId) return;
  update(current);
  current.updatedAt = nowIso();
  const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(current), 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    try {
      fs.writeFileSync(file, JSON.stringify(current), 'utf8');
    } catch {
      // Ignore a best-effort cleanup failure.
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Ignore a best-effort cleanup failure.
    }
  }
}

function normalizeAcquireOptions(
  dataDirOrOptions: string | AcquireWorkspaceLockOptions,
  workspacePath?: string,
  metadata?: Omit<AcquireWorkspaceLockOptions, 'dataDir' | 'workspacePath'>,
): AcquireWorkspaceLockOptions {
  if (typeof dataDirOrOptions !== 'string') return dataDirOrOptions;
  if (!workspacePath || !metadata) throw new Error('workspacePath and lock metadata are required');
  return { dataDir: dataDirOrOptions, workspacePath, ...metadata };
}

export function acquireWorkspaceLock(
  options: AcquireWorkspaceLockOptions,
): WorkspaceLockHandle;
export function acquireWorkspaceLock(
  dataDir: string,
  workspacePath: string,
  metadata: Omit<AcquireWorkspaceLockOptions, 'dataDir' | 'workspacePath'>,
): WorkspaceLockHandle;
export function acquireWorkspaceLock(
  dataDirOrOptions: string | AcquireWorkspaceLockOptions,
  workspacePath?: string,
  metadata?: Omit<AcquireWorkspaceLockOptions, 'dataDir' | 'workspacePath'>,
): WorkspaceLockHandle {
  const options = normalizeAcquireOptions(dataDirOrOptions, workspacePath, metadata);
  const resolved = resolveWorkspaceRoot(options.workspacePath);
  const file = lockFilePath(options.dataDir, resolved.root);
  const existing = findConflictingHolder(options.dataDir, resolved.root);
  if (existing) throw new WorkspaceBusyError(existing);

  const ownerId = options.ownerId ?? makeOwnerId();
  const createdAt = nowIso();
  const holder: WorkspaceLockHolder = {
    ownerId,
    kind: options.kind,
    workspaceRoot: resolved.root,
    serverPid: process.pid,
    codexPid: options.codexPid,
    missionId: options.missionId,
    taskId: options.taskId,
    roundNumber: options.roundNumber,
    createdAt,
    updatedAt: createdAt,
  };

  try {
    writeLock(file, holder);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    const current = readLock(file);
    if (!current || !holderIsLive(current)) {
      removeStaleLock(file);
      writeLock(file, holder);
    } else {
      throw new WorkspaceBusyError(current);
    }
  }

  memoryLocks.set(file, holder);
  let released = false;
  return {
    ownerId,
    workspaceRoot: resolved.root,
    updateCodexPid(pid: number) {
      if (released) return;
      updateLockFile(file, ownerId, (current) => {
        current.codexPid = pid;
        memoryLocks.set(file, current);
      });
      const current = memoryLocks.get(file);
      if (current?.ownerId === ownerId) current.codexPid = pid;
    },
    release() {
      if (released) return;
      released = true;
      const current = readLock(file);
      if (current?.ownerId === ownerId) {
        try {
          fs.unlinkSync(file);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
      } else if (!current) {
        removeStaleLock(file);
      }
      const memory = memoryLocks.get(file);
      if (memory?.ownerId === ownerId) memoryLocks.delete(file);
    },
  };
}

export function isMissionTaskLockedByLiveProcess(dataDir: string, missionId: string, taskId: string): boolean {
  for (const file of listLockFiles(dataDir)) {
    const holder = readLock(file);
    if (!holder) {
      removeStaleLock(file);
      continue;
    }
    if (!holderIsLive(holder)) {
      removeStaleLock(file);
      memoryLocks.delete(file);
      continue;
    }
    if (holder.missionId === missionId && holder.taskId === taskId) return true;
  }
  return false;
}

export function resolveWorkspaceLockRoot(workspacePath: string): string {
  return resolveWorkspaceRoot(workspacePath).root;
}
