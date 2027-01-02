import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  BrainPhase,
  DashboardSnapshot,
  MissionRecord,
  MissionSummaryItem,
  RoundDetailPayload,
  RoundRecord,
  TaskRecord,
  TimelineEvent,
} from './types.js';
import { isMissionTaskLockedByLiveProcess } from './workspace-lock.js';

export interface PruneMissionOptions {
  keepCount?: number;
  workspacePath?: string;
  deleteAllCompleted?: boolean;
}

interface EventCacheEntry {
  size: number;
  mtimeMs: number;
  ino: number;
  // Preserve log offsets even when a line is malformed.
  events: (TimelineEvent | undefined)[];
  partial?: Buffer;
}

function nowIso(): string {
  return new Date().toISOString();
}

export function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(5).toString('hex')}`;
}

function writeFileAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch {
    // Fallback on Windows when transient file-lock prevents atomic rename
    fs.copyFileSync(tmpPath, filePath);
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
  }
}

export class OrchestratorStore extends EventEmitter {
  readonly dataDir: string;
  readonly missionsDir: string;
  private missions = new Map<string, MissionRecord>();
  private eventCache = new Map<string, EventCacheEntry>();

  constructor(dataDir: string, private readonly isTaskActive?: (missionId: string, taskId: string) => boolean) {
    super();
    this.setMaxListeners(100);
    this.dataDir = path.resolve(dataDir);
    this.missionsDir = path.join(this.dataDir, 'missions');
    fs.mkdirSync(this.missionsDir, { recursive: true });
    this.loadExistingMissions();
  }

  private missionDir(missionId: string): string {
    return path.join(this.missionsDir, missionId);
  }

  private missionFile(missionId: string): string {
    return path.join(this.missionDir(missionId), 'mission.json');
  }

  getCodexArtifactsDir(missionId: string): string {
    const dir = path.join(this.missionDir(missionId), 'codex');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  getRoundEventsPath(missionId: string, taskIndex: number, roundNumber: number): string {
    const dir = path.join(this.missionDir(missionId), 'events');
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, `t${taskIndex + 1}-r${roundNumber}.jsonl`);
  }

  getRoundDiffPath(missionId: string, taskIndex: number, roundNumber: number): string {
    const dir = path.join(this.missionDir(missionId), 'diffs');
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, `t${taskIndex + 1}-r${roundNumber}.patch`);
  }

  private loadExistingMissions(): void {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(this.missionsDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const file = path.join(this.missionsDir, entry.name, 'mission.json');
      if (!fs.existsSync(file)) continue;
      try {
        const raw = fs.readFileSync(file, 'utf8');
        const mission = JSON.parse(raw) as MissionRecord;
        if (mission.id !== entry.name) continue;
        let mutated = false;
        // Recover stale running states from previous server lifetime
        for (const task of mission.tasks) {
          const lastRound = task.rounds[task.rounds.length - 1];
          const hasActiveRound = lastRound &&
            (lastRound.codexRun.status === 'starting' ||
              lastRound.codexRun.status === 'running' ||
              lastRound.codexRun.status === 'collecting_evidence');
          if ((task.status === 'codex_running' || hasActiveRound) &&
              isMissionTaskLockedByLiveProcess(this.dataDir, mission.id, task.id)) {
            continue;
          }
          if (task.status === 'codex_running' || hasActiveRound) {
            task.status = 'failed';
            task.updatedAt = nowIso();
            if (lastRound && (lastRound.codexRun.status === 'running' || lastRound.codexRun.status === 'starting' || lastRound.codexRun.status === 'collecting_evidence')) {
              lastRound.codexRun.status = 'interrupted';
              lastRound.codexRun.finishedAt = nowIso();
              lastRound.codexRun.currentActivity = 'Interrupted by MCP server restart';
              lastRound.codexRun.error = 'Server restarted while Codex was running.';
            }
            mutated = true;
          }
        }
        if (mutated) {
          mission.status = 'needs_human';
          mission.brainState = {
            phase: 'waiting_user',
            message: 'MCP server restarted while a Codex run was in flight. Ready to retry or resume.',
            updatedAt: nowIso(),
          };
          mission.updatedAt = nowIso();
          writeFileAtomic(file, JSON.stringify(mission, null, 2));
        }
        this.missions.set(mission.id, mission);
      } catch {
        // Ignore corrupted mission file rather than crashing server startup
      }
    }
  }

  saveMission(mission: MissionRecord): void {
    mission.updatedAt = nowIso();
    this.missions.set(mission.id, mission);
    writeFileAtomic(this.missionFile(mission.id), JSON.stringify(mission, null, 2));
    this.emit('mission:updated', mission.id);
  }

  getMission(missionId: string): MissionRecord | undefined {
    return this.missions.get(missionId);
  }

  get missionCount(): number {
    return this.missions.size;
  }

  private hasActiveTask(mission: MissionRecord): boolean {
    return mission.tasks.some((task) =>
      this.isTaskActive?.(mission.id, task.id) ||
      task.status === 'codex_running' || task.status === 'verifying' ||
      isMissionTaskLockedByLiveProcess(this.dataDir, mission.id, task.id),
    );
  }

  deleteMission(missionId: string): boolean {
    const mission = this.missions.get(missionId);
    if (!mission || this.hasActiveTask(mission)) return false;
    const dir = this.missionDir(missionId);
    if (path.dirname(dir) !== this.missionsDir || path.basename(dir) !== missionId) {
      throw new Error(`Invalid mission directory: ${missionId}`);
    }
    fs.rmSync(dir, { recursive: true, force: true });
    for (const file of this.eventCache.keys()) {
      if (file.startsWith(dir + path.sep)) this.eventCache.delete(file);
    }
    return this.missions.delete(missionId);
  }

  pruneCompletedMissions(options: PruneMissionOptions = {}): string[] {
    const configured = process.env.AGY_CODEX_MAX_MISSIONS?.trim();
    const limit = options.keepCount ?? (configured ? Number(configured) : 60);
    const keep = options.deleteAllCompleted ? 0 : Number.isSafeInteger(limit) && limit >= 0 ? limit : 60;
    if (this.missions.size <= keep) return [];

    const candidates = Array.from(this.missions.values()).filter((mission) =>
      (mission.status === 'completed' || mission.status === 'cancelled') &&
      (options.workspacePath === undefined || path.relative(options.workspacePath, mission.workspacePath) === ''),
    );
    if (candidates.length <= keep) return [];
    // Prefer the most recently inserted mission when timestamps tie.
    candidates.reverse().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const deletedIds: string[] = [];
    let retained = 0;
    for (const mission of candidates) {
      if (retained < keep) {
        if (!this.hasActiveTask(mission)) retained++;
        continue;
      }
      // Another server can reopen a mission and release its lock before this sweep.
      const file = this.missionFile(mission.id);
      if (fs.existsSync(file)) {
        const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as MissionRecord;
        if (saved.status !== mission.status || saved.updatedAt !== mission.updatedAt) continue;
      }
      if (this.deleteMission(mission.id)) deletedIds.push(mission.id);
    }
    return deletedIds;
  }

  getLatestMission(workspacePath?: string): MissionRecord | undefined {
    const normalizedFilter = workspacePath ? path.resolve(workspacePath).toLowerCase() : undefined;
    const all = Array.from(this.missions.values()).filter((m) =>
      normalizedFilter ? path.resolve(m.workspacePath).toLowerCase() === normalizedFilter : true,
    );
    all.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return all[0];
  }

  listMissionSummaries(workspacePath?: string): MissionSummaryItem[] {
    const normalizedFilter = workspacePath ? path.resolve(workspacePath).toLowerCase() : undefined;
    return Array.from(this.missions.values())
      .filter((m) =>
        normalizedFilter ? path.resolve(m.workspacePath).toLowerCase() === normalizedFilter : true,
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((m) => ({
        id: m.id,
        title: m.title,
        workspacePath: m.workspacePath,
        status: m.status,
        brainPhase: m.brainState.phase,
        completedTasks: m.tasks.filter((t) => t.status === 'approved').length,
        totalTasks: m.tasks.length,
        updatedAt: m.updatedAt,
      }));
  }

  getTask(missionId: string, taskId: string): { mission: MissionRecord; task: TaskRecord } {
    const mission = this.getMission(missionId);
    if (!mission) {
      throw new Error(`Mission not found: ${missionId}`);
    }
    const task = mission.tasks.find((t) => t.id === taskId);
    if (!task) {
      throw new Error(`Task not found: ${taskId} in mission ${missionId}`);
    }
    return { mission, task };
  }

  updateBrainState(missionId: string, phase: BrainPhase, message: string, recordEvent = true): MissionRecord {
    const mission = this.getMission(missionId);
    if (!mission) {
      throw new Error(`Mission not found: ${missionId}`);
    }
    mission.brainState = {
      phase,
      message,
      updatedAt: nowIso(),
    };
    this.saveMission(mission);

    if (recordEvent) {
      const activeTask =
        mission.tasks.find((t) => t.id === mission.activeTaskId) ??
        mission.tasks[0];
      const activeRound = activeTask?.rounds[activeTask.rounds.length - 1];
      if (activeTask && activeRound) {
        this.appendEvent(activeRound.eventsFile, {
          id: makeId('evt'),
          ts: nowIso(),
          actor: 'brain',
          kind: 'status',
          title: `Brain → ${phase}`,
          detail: message,
          status: phase === 'done' ? 'ok' : phase === 'waiting_user' ? 'warn' : 'running',
        });
      }
    }
    return mission;
  }

  appendEvent(eventsFile: string, event: TimelineEvent): void {
    fs.mkdirSync(path.dirname(eventsFile), { recursive: true });
    const cached = this.eventCache.has(eventsFile) ? this.cachedEvents(eventsFile) : undefined;
    const line = (cached?.partial ? '\n' : '') + JSON.stringify(event) + '\n';
    fs.appendFileSync(eventsFile, line, 'utf8');
    if (cached) {
      const { size, mtimeMs, ino } = fs.statSync(eventsFile);
      // An intervening external append must be consumed on the next read too.
      if (ino === cached.ino && size === cached.size + Buffer.byteLength(line)) {
        cached.events.push(event);
        cached.partial = undefined;
        cached.size = size;
        cached.mtimeMs = mtimeMs;
      }
    }
    this.emit('event:appended', { eventsFile, event });
  }

  private cachedEvents(file: string): EventCacheEntry | undefined {
    const stat = file && fs.statSync(file, { throwIfNoEntry: false });
    const cached = this.eventCache.get(file);
    this.eventCache.delete(file);
    if (!stat) return undefined;
    const { size, mtimeMs, ino } = stat;
    const sameFile = cached && cached.ino === ino;
    const growing = sameFile && size > cached.size;
    const unchanged = sameFile && size === cached.size && mtimeMs === cached.mtimeMs;
    const entry: EventCacheEntry = growing || unchanged ? cached : { size: 0, mtimeMs, ino, events: [] };
    if (size > entry.size) {
      const bytes = Buffer.allocUnsafe(size - entry.size);
      const fd = fs.openSync(file, 'r');
      try {
        let offset = 0;
        while (offset < bytes.length) {
          const n = fs.readSync(fd, bytes, offset, bytes.length - offset, entry.size + offset);
          if (!n) throw new Error('Event log truncated during read.');
          offset += n;
        }
      } finally {
        fs.closeSync(fd);
      }

      // Reparse an unterminated last line, including a possible split UTF-8 character.
      const data = entry.partial ? Buffer.concat([entry.partial, bytes]) : bytes;
      if (entry.partial?.toString().trim()) entry.events.pop();
      const start = data.lastIndexOf(10) + 1;
      entry.partial = start < data.length ? Buffer.from(data.subarray(start)) : undefined;
      for (const line of data.toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          entry.events.push(JSON.parse(line) as TimelineEvent);
        } catch {
          entry.events.push(undefined);
        }
      }
      entry.size = size;
      entry.mtimeMs = mtimeMs;
    }
    this.eventCache.set(file, entry);
    if (this.eventCache.size > 20) this.eventCache.delete(this.eventCache.keys().next().value!);
    return entry;
  }

  readEvents(eventsFile: string, offset = 0, limit = 500): { events: TimelineEvent[]; total: number } {
    const lines = this.cachedEvents(eventsFile)?.events ?? [];
    const start = Math.max(0, offset);
    const events = lines.slice(start, start + limit).filter((event) => event !== undefined);
    return { events, total: lines.length };
  }

  readTailEvents(eventsFile: string, tailCount = 120): { events: TimelineEvent[]; total: number } {
    const lines = this.cachedEvents(eventsFile)?.events ?? [];
    const events = lines.slice(Math.max(0, lines.length - tailCount)).filter((event) => event !== undefined);
    return { events, total: lines.length };
  }

  countEvents(eventsFile: string): number {
    return this.cachedEvents(eventsFile)?.events.length ?? 0;
  }

  writeDiffPatch(diffFile: string, patchText: string): void {
    writeFileAtomic(diffFile, patchText);
  }

  readDiffPatch(diffFile?: string, maxChars = 60000): { patch: string; truncated: boolean } {
    if (!diffFile || !fs.existsSync(diffFile)) {
      return { patch: '', truncated: false };
    }
    const raw = fs.readFileSync(diffFile, 'utf8');
    if (raw.length <= maxChars) {
      return { patch: raw, truncated: false };
    }
    return {
      patch: raw.slice(0, maxChars) + `\n\n... [Diff truncated at ${maxChars} chars; total ${raw.length} chars] ...`,
      truncated: true,
    };
  }

  buildDashboardSnapshot(
    missionId?: string,
    profilesInfo?: {
      defaultProfileId: string;
      profiles: import('./types.js').CodexConnectionProfile[];
      codexEnv?: import('./types.js').CodexDiscoveredEnvironment;
    },
  ): DashboardSnapshot {
    const missions = this.listMissionSummaries();
    const activeMission =
      (missionId ? this.getMission(missionId) : undefined) ??
      this.getLatestMission() ??
      null;

    let activeRoundEventCount = 0;

    if (activeMission) {
      const activeTask =
        activeMission.tasks.find((t) => t.id === activeMission.activeTaskId) ??
        activeMission.tasks[activeMission.tasks.length - 1];
      const latestRound = activeTask?.rounds[activeTask.rounds.length - 1];
      if (latestRound) {
        activeRoundEventCount = this.countEvents(latestRound.eventsFile);
      }
    }

    return {
      serverTime: nowIso(),
      defaultProfileId: profilesInfo?.defaultProfileId ?? 'relay-compat',
      profiles: profilesInfo?.profiles ?? [],
      codexEnv: profilesInfo?.codexEnv ?? {
        hasConfig: false,
        hasAuthFile: false,
        activeProviderName: '本机 Codex',
        inferredProviderType: 'relay',
        providers: [],
        cliProfiles: [],
        cachedModels: [],
      },
      missions,
      activeMission,
      activeRoundEventCount,
    };
  }

  getRoundDetail(
    missionId: string,
    taskId: string,
    roundNumber: number,
    eventOffset = 0,
    maxDiffChars = 60000,
  ): RoundDetailPayload {
    const { task } = this.getTask(missionId, taskId);
    const round: RoundRecord | undefined = task.rounds.find((r) => r.roundNumber === roundNumber);
    if (!round) {
      throw new Error(`Round ${roundNumber} not found for task ${taskId}`);
    }
    const { events, total } = this.readEvents(round.eventsFile, eventOffset, 400);
    const { patch, truncated } = this.readDiffPatch(round.evidence.diffPatchFile, maxDiffChars);
    return {
      missionId,
      taskId,
      roundNumber,
      round,
      events,
      totalEvents: total,
      diffPatch: patch,
      diffTruncated: truncated,
    };
  }
}
