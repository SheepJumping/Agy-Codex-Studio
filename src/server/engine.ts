import path from 'node:path';
import { inspectCodexEnvironment } from './codex-discovery.js';
import { CodexRunner } from './codex-runner.js';
import { runVerificationCommand } from './git-evidence.js';
import { acquireWorkspaceLock, WorkspaceBusyError } from './workspace-lock.js';
import { ProfileManager } from './profiles.js';
import { buildInitialTaskPrompt, buildReworkPrompt } from './prompts.js';
import { makeId, OrchestratorStore, type PruneMissionOptions } from './store.js';
import type {
  BrainPhase,
  CodexConnectionProfile,
  CriterionReviewResult,
  DashboardSnapshot,
  IssueSeverity,
  MissionRecord,
  ProfilesConfigFile,
  ReviewIssue,
  ReviewRecord,
  ReviewVerdict,
  RoundDetailPayload,
  RoundMode,
  RoundRecord,
  SandboxMode,
  TaskRecord,
} from './types.js';

function nowIso(): string {
  return new Date().toISOString();
}

export interface CreateMissionInput {
  title: string;
  goal: string;
  workspacePath: string;
  tasks: Array<{
    title: string;
    description: string;
    acceptanceCriteria: string[];
  }>;
  maxRoundsPerTask?: number;
  sandboxMode?: SandboxMode;
  profileId?: string;
  model?: string;
  reasoningEffort?: string;
  verificationCommands?: string[];
}

export interface SubmitReviewInput {
  missionId: string;
  taskId: string;
  expectedRoundNumber?: number;
  verdict: ReviewVerdict;
  summary: string;
  criteriaResults?: CriterionReviewResult[];
  issues?: Array<{
    id?: string;
    severity: IssueSeverity;
    file?: string;
    line?: number;
    title: string;
    description: string;
    requiredFix: string;
  }>;
  autoDispatchRework?: boolean;
  reworkMode?: 'resume' | 'fresh_retry';
  humanNote?: string;
}

export function dispatchFailure(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    dispatchError: err instanceof WorkspaceBusyError ? `${err.code}: ${message}` : message,
    dispatchErrorCode: err instanceof WorkspaceBusyError ? err.code : undefined,
    workspaceBusyHolder: err instanceof WorkspaceBusyError ? err.holder : undefined,
  };
}

export class OrchestratorEngine {
  readonly store: OrchestratorStore;
  readonly profiles: ProfileManager;
  readonly runner: CodexRunner;

  constructor(dataDir: string, codexBinOverride?: string) {
    this.store = new OrchestratorStore(dataDir, (missionId, taskId) => this.runner.isTaskActive(missionId, taskId));
    this.profiles = new ProfileManager(dataDir);
    this.runner = new CodexRunner(this.store, codexBinOverride);
  }

  listProfiles(): ProfilesConfigFile {
    return this.profiles.list();
  }

  saveProfile(
    input: Omit<CodexConnectionProfile, 'id'> & { id?: string },
    setAsDefault = false,
  ): ProfilesConfigFile {
    this.profiles.upsertProfile(input, setAsDefault);
    return this.profiles.list();
  }

  setDefaultProfile(profileId: string): ProfilesConfigFile {
    return this.profiles.setDefaultProfile(profileId);
  }

  setMissionModel(missionId: string, model?: string, reasoningEffort?: string): MissionRecord {
    const mission = this.store.getMission(missionId);
    if (!mission) throw new Error(`Mission not found: ${missionId}`);
    if (model !== undefined) {
      mission.config.model = model.trim() || undefined;
    }
    if (reasoningEffort !== undefined) {
      mission.config.reasoningEffort = reasoningEffort.trim() || undefined;
    }
    this.store.saveMission(mission);
    return mission;
  }

  setProfileModel(profileId: string, model?: string): ProfilesConfigFile {
    return this.profiles.setProfileModel(profileId, model);
  }

  setModel(params: { missionId?: string; profileId?: string; model?: string; reasoningEffort?: string }): {
    missionId?: string;
    profileId: string;
    model?: string;
    reasoningEffort?: string;
    profiles: ProfilesConfigFile;
  } {
    const hasModelArg = params.model !== undefined;
    const model = params.model?.trim() || undefined;
    const effort = params.reasoningEffort !== undefined ? params.reasoningEffort.trim() || undefined : undefined;
    const mission = params.missionId
      ? this.setMissionModel(
          params.missionId,
          hasModelArg ? params.model : undefined,
          params.reasoningEffort !== undefined ? params.reasoningEffort : undefined,
        )
      : undefined;
    const profileId = params.profileId ?? (!params.missionId ? this.profiles.getDefaultProfile().id : undefined);
    const profiles =
      profileId && hasModelArg
        ? this.setProfileModel(profileId, model)
        : this.profiles.list();
    const selectedProfileId = profileId ?? mission!.config.profileId;
    return {
      missionId: mission?.id,
      profileId: selectedProfileId,
      model: mission ? mission.config.model : profiles.profiles.find((profile) => profile.id === selectedProfileId)?.model,
      reasoningEffort: mission?.config.reasoningEffort ?? effort,
      profiles,
    };
  }

  createMission(input: CreateMissionInput): MissionRecord {
    const ts = nowIso();
    const missionId = makeId('msn');
    const resolvedProfile = this.profiles.resolveProfile(input.profileId);

    const tasks: TaskRecord[] = input.tasks.map((t, index) => ({
      id: makeId('tsk'),
      index,
      title: t.title,
      description: t.description,
      acceptanceCriteria: (t.acceptanceCriteria ?? []).map((text, ci) => ({
        id: `AC-${ci + 1}`,
        text,
        status: 'pending',
      })),
      status: 'queued',
      currentRound: 0,
      rounds: [],
      createdAt: ts,
      updatedAt: ts,
    }));

    const mission: MissionRecord = {
      id: missionId,
      title: input.title,
      goal: input.goal,
      workspacePath: path.resolve(input.workspacePath),
      status: 'planning',
      brainState: {
        phase: 'planning',
        message: `Planned ${tasks.length} sequential subtask(s) [${resolvedProfile.name}]. Ready to dispatch Task 1.`,
        updatedAt: ts,
      },
      config: {
        maxRoundsPerTask: Math.max(1, Math.min(10, input.maxRoundsPerTask ?? 3)),
        sandboxMode: input.sandboxMode ?? 'workspace-write',
        profileId: resolvedProfile.id,
        model: input.model?.trim() || undefined,
        reasoningEffort: input.reasoningEffort?.trim() || undefined,
        verificationCommands: input.verificationCommands ?? [],
      },
      activeTaskId: tasks[0]?.id,
      tasks,
      createdAt: ts,
      updatedAt: ts,
    };

    this.store.saveMission(mission);
    try {
      this.pruneMissions();
    } catch (err) {
      // A cleanup failure must not make the caller retry an already saved mission.
      console.warn('Mission retention cleanup failed:', err);
    }
    return mission;
  }

  deleteMission(missionId: string): boolean {
    if (!this.store.getMission(missionId)) throw new Error(`Mission not found: ${missionId}`);
    if (!this.store.deleteMission(missionId)) {
      throw new Error(`Cannot delete mission ${missionId}: a task is active or locked by a live process.`);
    }
    return true;
  }

  pruneMissions(options?: PruneMissionOptions) {
    const deletedIds = this.store.pruneCompletedMissions(options);
    return { deletedIds, remainingCount: this.store.missionCount };
  }

  updateBrainStatus(missionId: string, phase: BrainPhase, message: string): MissionRecord {
    return this.store.updateBrainState(missionId, phase, message, true);
  }

  async dispatchCodex(params: {
    missionId: string;
    taskId: string;
    mode?: 'auto' | RoundMode;
    profileId?: string;
    model?: string;
    reasoningEffort?: string;
    sandboxMode?: SandboxMode;
    humanNote?: string;
  } & ({ instructions: string } | { rework: ReviewRecord })): Promise<{ mission: MissionRecord; task: TaskRecord; round: RoundRecord }> {
    const { mission, task } = this.store.getTask(params.missionId, params.taskId);

    if (task.rounds.length >= mission.config.maxRoundsPerTask && task.status !== 'approved') {
      throw new Error(
        `Circuit breaker: Task "${task.title}" already reached maxRoundsPerTask (${mission.config.maxRoundsPerTask}). Ask the user before extending max rounds.`,
      );
    }

    const profile = this.profiles.resolveProfile(params.profileId ?? mission.config.profileId);

    let mode: RoundMode;
    if (!params.mode || params.mode === 'auto') {
      if (profile.reworkStrategy === 'always_fresh' && task.rounds.length > 0) {
        mode = 'fresh_retry';
      } else {
        mode = task.codexSessionId && task.rounds.length > 0 ? 'resume' : 'initial';
      }
    } else {
      mode = params.mode;
    }

    const buildPrompt = (fresh: boolean) => {
      if ('rework' in params) {
        const priorFiles = task.rounds[task.rounds.length - 1].evidence.filesChanged.map((f) => f.path);
        return buildReworkPrompt(
          mission, task, params.rework, task.rounds.length + 1, params.humanNote, profile.useOutputSchema, fresh, priorFiles,
        );
      }
      return fresh
        ? buildInitialTaskPrompt(mission, task, params.instructions, profile.useOutputSchema)
        : params.instructions;
    };

    const round = await this.runner.dispatch({
      missionId: mission.id,
      taskId: task.id,
      prompt: buildPrompt(mode !== 'resume'),
      fallbackFreshPrompt: mode === 'resume' ? buildPrompt(true) : undefined,
      mode,
      profile,
      sandboxMode: params.sandboxMode ?? mission.config.sandboxMode,
      model: params.model,
      reasoningEffort: params.reasoningEffort,
      humanNote: params.humanNote,
    });

    const updated = this.store.getTask(mission.id, task.id);
    return { mission: updated.mission, task: updated.task, round };
  }

  async waitForCodex(missionId: string, taskId: string, timeoutSeconds = 90, roundNumber?: number) {
    const result = await this.runner.waitForCompletion(missionId, taskId, timeoutSeconds, roundNumber);
    const { mission, task } = this.store.getTask(missionId, taskId);
    const round = result.round;
    const recentEvents = round
      ? this.store.readTailEvents(round.eventsFile, 25).events
      : [];

    return {
      missionId,
      taskId,
      finished: result.finished,
      timedOut: result.timedOut,
      notDispatched: result.notDispatched,
      remainingRounds: Math.max(0, mission.config.maxRoundsPerTask - task.rounds.length),
      evidenceReady: Boolean(round && result.finished && round.codexRun.status === 'completed'),
      missionStatus: mission.status,
      taskStatus: task.status,
      codexSessionId: task.codexSessionId,
      roundNumber: round?.roundNumber ?? 0,
      codexRun: round?.codexRun,
      evidenceSummary: round
        ? {
            filesChangedCount: round.evidence.filesChanged.length,
            filesChanged: round.evidence.filesChanged,
            diffStat: round.evidence.diffStat,
          }
        : undefined,
      recentEvents: recentEvents.map((e) => ({
        ts: e.ts,
        actor: e.actor,
        kind: e.kind,
        title: e.title,
        status: e.status,
      })),
    };
  }

  async runVerification(missionId: string, taskId: string, commands?: string[]) {
    const { mission, task } = this.store.getTask(missionId, taskId);
    if (this.runner.isTaskActive(missionId, taskId)) {
      throw new Error(`Codex is still running for task ${taskId}. Wait for completion before verification.`);
    }
    const round = task.rounds[task.rounds.length - 1];
    if (!round) {
      throw new Error(`No Codex round exists yet for task ${taskId}.`);
    }

    const cmds = commands && commands.length > 0 ? commands : mission.config.verificationCommands;
    if (cmds.length === 0) {
      return {
        ran: false,
        message: 'No verification commands configured or provided.',
        results: [],
      };
    }

    const workspaceLock = acquireWorkspaceLock({
      dataDir: this.store.dataDir,
      workspacePath: mission.workspacePath,
      kind: 'verify',
      missionId: mission.id,
      taskId: task.id,
      roundNumber: round.roundNumber,
    });

    try {
      this.store.updateBrainState(
        mission.id,
        'reviewing',
        `Running ${cmds.length} independent verification command(s) for "${task.title}" (Round ${round.roundNumber})`,
        true,
      );

      const results = [];
      for (const cmd of cmds) {
        this.store.appendEvent(round.eventsFile, {
          id: makeId('evt'),
          ts: nowIso(),
          actor: 'verifier',
          kind: 'verification',
          title: `Verify: ${cmd}`,
          status: 'running',
        });

        const res = await runVerificationCommand(mission.workspacePath, cmd);
        round.evidence.verificationRuns.push(res);
        results.push(res);

        this.store.appendEvent(round.eventsFile, {
          id: makeId('evt'),
          ts: nowIso(),
          actor: 'verifier',
          kind: 'verification',
          title: `${res.passed ? 'PASS' : 'FAIL'} (exit ${res.exitCode ?? '?'}, ${(res.durationMs / 1000).toFixed(1)}s): ${cmd}`,
          detail: [res.stdoutTail, res.stderrTail].filter(Boolean).join('\n--- stderr ---\n').slice(0, 2000),
          status: res.passed ? 'ok' : 'error',
        });
        this.store.saveMission(mission);
      }

      return {
        ran: true,
        allPassed: results.every((r) => r.passed),
        results,
      };
    } finally {
      workspaceLock.release();
    }
  }

  getReviewPackage(params: {
    missionId: string;
    taskId: string;
    roundNumber?: number;
    includeDiff?: boolean;
    maxDiffChars?: number;
  }) {
    const { mission, task } = this.store.getTask(params.missionId, params.taskId);
    const targetRound = params.roundNumber
      ? task.rounds.find((r) => r.roundNumber === params.roundNumber)
      : task.rounds[task.rounds.length - 1];

    if (!targetRound) {
      throw new Error(`No round found for task ${task.id}`);
    }

    const previousRound =
      targetRound.roundNumber > 1
        ? task.rounds.find((r) => r.roundNumber === targetRound.roundNumber - 1)
        : undefined;

    const includeDiff = params.includeDiff ?? true;
    const diffData = includeDiff
      ? this.store.readDiffPatch(targetRound.evidence.diffPatchFile, params.maxDiffChars ?? 28000)
      : { patch: '', truncated: false };

    return {
      mission: {
        id: mission.id,
        title: mission.title,
        goal: mission.goal,
        workspacePath: mission.workspacePath,
        maxRoundsPerTask: mission.config.maxRoundsPerTask,
        profileId: mission.config.profileId,
      },
      task: {
        id: task.id,
        index: task.index,
        title: task.title,
        description: task.description,
        status: task.status,
        codexSessionId: task.codexSessionId,
        currentRound: task.currentRound,
        remainingRounds: Math.max(0, mission.config.maxRoundsPerTask - task.currentRound),
        acceptanceCriteria: task.acceptanceCriteria,
      },
      round: {
        roundNumber: targetRound.roundNumber,
        mode: targetRound.mode,
        codexRun: targetRound.codexRun,
        evidence: {
          isGitRepo: targetRound.evidence.isGitRepo,
          filesChanged: targetRound.evidence.filesChanged,
          diffStat: targetRound.evidence.diffStat,
          verificationRuns: targetRound.evidence.verificationRuns,
        },
        diffPatch: diffData.patch,
        diffTruncated: diffData.truncated,
      },
      previousReviewIssues: previousRound?.review?.issues ?? [],
    };
  }

  async submitReview(input: SubmitReviewInput) {
    const { mission, task } = this.store.getTask(input.missionId, input.taskId);
    const round = task.rounds[task.rounds.length - 1];
    if (input.expectedRoundNumber !== undefined && input.expectedRoundNumber !== round?.roundNumber) {
      throw new Error(`Stale review: expected round ${input.expectedRoundNumber}, latest is ${round?.roundNumber ?? 'none'}`);
    }
    if (!round) {
      throw new Error(`Cannot review task ${task.id}: no Codex round exists.`);
    }
    if (this.runner.isRunning(mission.id, task.id)) {
      throw new Error(`Codex is still running for task ${task.id}. Wait for completion before reviewing.`);
    }

    const normalizedIssues: ReviewIssue[] = (input.issues ?? []).map((iss, idx) => ({
      id: iss.id || `ISS-${round.roundNumber}-${idx + 1}`,
      severity: iss.severity,
      file: iss.file,
      line: iss.line,
      title: iss.title,
      description: iss.description,
      requiredFix: iss.requiredFix,
    }));

    const criteriaResults: CriterionReviewResult[] =
      input.criteriaResults && input.criteriaResults.length > 0
        ? input.criteriaResults
        : task.acceptanceCriteria.map((c) => ({
            id: c.id,
            passed: input.verdict === 'approved',
          }));

    const review: ReviewRecord = {
      verdict: input.verdict,
      summary: input.summary,
      criteriaResults,
      issues: normalizedIssues,
      reviewedAt: nowIso(),
    };

    round.review = review;

    for (const cr of criteriaResults) {
      const target = task.acceptanceCriteria.find((c) => c.id === cr.id);
      if (target) {
        target.status = cr.passed ? 'passed' : 'failed';
        target.note = cr.note;
      }
    }

    this.store.appendEvent(round.eventsFile, {
      id: makeId('evt'),
      ts: nowIso(),
      actor: 'brain',
      kind: 'review',
      title: `Brain Review: ${input.verdict.toUpperCase()} (${normalizedIssues.length} issue(s))`,
      detail: input.summary,
      status: input.verdict === 'approved' ? 'ok' : input.verdict === 'escalate_to_human' ? 'error' : 'warn',
      meta: { verdict: input.verdict, issueCount: normalizedIssues.length },
    });

    if (input.verdict === 'approved') {
      task.status = 'approved';
      task.updatedAt = nowIso();

      const nextTask = mission.tasks.find((t) => t.status === 'queued');
      if (nextTask) {
        mission.activeTaskId = nextTask.id;
        mission.status = 'planning';
        mission.brainState = {
          phase: 'dispatching',
          message: `Approved "${task.title}". Ready to dispatch next subtask: "${nextTask.title}".`,
          updatedAt: nowIso(),
        };
      } else {
        mission.status = 'completed';
        mission.brainState = {
          phase: 'done',
          message: `All ${mission.tasks.length} subtask(s) approved. Mission completed!`,
          updatedAt: nowIso(),
        };
      }
      this.store.saveMission(mission);

      return {
        outcome: 'approved',
        reviewCommitted: true,
        missionStatus: mission.status,
        nextTask: nextTask ? { id: nextTask.id, index: nextTask.index, title: nextTask.title } : null,
        circuitBreakerTriggered: false,
        autoDispatchedRound: null,
      };
    }

    if (input.verdict === 'escalate_to_human') {
      task.status = 'blocked_max_rounds';
      task.updatedAt = nowIso();
      mission.status = 'needs_human';
      mission.brainState = {
        phase: 'waiting_user',
        message: `Escalated "${task.title}" to user: ${input.summary}`,
        updatedAt: nowIso(),
      };
      this.store.saveMission(mission);

      return {
        outcome: 'escalated_to_human',
        reviewCommitted: true,
        missionStatus: mission.status,
        circuitBreakerTriggered: true,
        autoDispatchedRound: null,
      };
    }

    const reachedLimit = task.rounds.length >= mission.config.maxRoundsPerTask;
    if (reachedLimit) {
      task.status = 'blocked_max_rounds';
      task.updatedAt = nowIso();
      mission.status = 'needs_human';
      mission.brainState = {
        phase: 'waiting_user',
        message: `Circuit breaker triggered for "${task.title}" after ${task.rounds.length}/${mission.config.maxRoundsPerTask} rounds. Awaiting user decision.`,
        updatedAt: nowIso(),
      };
      this.store.saveMission(mission);

      this.store.appendEvent(round.eventsFile, {
        id: makeId('evt'),
        ts: nowIso(),
        actor: 'system',
        kind: 'error',
        title: `Circuit breaker: max rounds (${mission.config.maxRoundsPerTask}) reached`,
        detail: 'Auto-rework paused. User can extend rounds, provide manual guidance, or force approve.',
        status: 'error',
      });

      return {
        outcome: 'circuit_breaker_triggered',
        reviewCommitted: true,
        missionStatus: mission.status,
        circuitBreakerTriggered: true,
        roundsUsed: task.rounds.length,
        maxRoundsPerTask: mission.config.maxRoundsPerTask,
        autoDispatchedRound: null,
      };
    }

    task.status = 'changes_requested';
    task.updatedAt = nowIso();
    this.store.saveMission(mission);

    const shouldAutoDispatch = input.autoDispatchRework ?? true;
    if (!shouldAutoDispatch) {
      mission.brainState = {
        phase: 'dispatching',
        message: `Changes requested on "${task.title}". Awaiting explicit dispatch for Round ${task.rounds.length + 1}.`,
        updatedAt: nowIso(),
      };
      this.store.saveMission(mission);
      return {
        outcome: 'changes_requested_pending_dispatch',
        reviewCommitted: true,
        missionStatus: mission.status,
        circuitBreakerTriggered: false,
        autoDispatchedRound: null,
      };
    }

    try {
      const { round: newRound } = await this.dispatchCodex({
        missionId: mission.id,
        taskId: task.id,
        rework: review,
        mode: input.reworkMode === 'fresh_retry' ? 'fresh_retry' : 'auto',
        humanNote: input.humanNote,
      });
      return {
        outcome: 'rework_dispatched',
        reviewCommitted: true,
        missionStatus: 'running',
        circuitBreakerTriggered: false,
        autoDispatchedRound: {
          roundNumber: newRound.roundNumber,
          mode: newRound.mode,
          profileId: newRound.codexRun.profileId,
          codexSessionId: task.codexSessionId,
        },
      };
    } catch (err) {
      return {
        outcome: 'changes_requested',
        reviewCommitted: true,
        missionStatus: mission.status,
        circuitBreakerTriggered: false,
        autoDispatchedRound: null,
        ...dispatchFailure(err),
      };
    }
  }

  cancelCodex(missionId: string, taskId: string, reason?: string): { cancelled: boolean } {
    const cancelled = this.runner.cancel(missionId, taskId, reason);
    return { cancelled };
  }

  async handleHumanAction(params: {
    missionId: string;
    taskId: string;
    action: 'extend_rounds' | 'force_approve' | 'add_note_rework';
    note?: string;
    extraRounds?: number;
  }) {
    const { mission, task } = this.store.getTask(params.missionId, params.taskId);
    const latestRound = task.rounds[task.rounds.length - 1];

    const taskIsActive = this.runner.isTaskActive(mission.id, task.id);
    if (taskIsActive && (params.action === 'add_note_rework' || params.action === 'force_approve')) {
      throw new Error('Codex is still running or collecting evidence. Wait for completion before this manual action.');
    }

    if (params.action === 'extend_rounds') {
      const add = Math.max(1, Math.min(5, params.extraRounds ?? 2));
      mission.config.maxRoundsPerTask += add;
      if (task.status === 'blocked_max_rounds') {
        task.status = 'changes_requested';
      }
      mission.status = 'planning';
      mission.brainState = {
        phase: 'dispatching',
        message: `User extended max rounds to ${mission.config.maxRoundsPerTask}.${params.note ? ` Note: ${params.note}` : ''}`,
        updatedAt: nowIso(),
      };
      this.store.saveMission(mission);
      if (latestRound) {
        this.store.appendEvent(latestRound.eventsFile, {
          id: makeId('evt'),
          ts: nowIso(),
          actor: 'human',
          kind: 'status',
          title: `User extended max rounds (+${add} → ${mission.config.maxRoundsPerTask})`,
          detail: params.note,
          status: 'ok',
        });
      }
      return { ok: true, maxRoundsPerTask: mission.config.maxRoundsPerTask };
    }

    if (params.action === 'force_approve') {
      task.status = 'approved';
      for (const c of task.acceptanceCriteria) {
        if (c.status === 'pending' || c.status === 'failed') {
          c.status = 'passed';
          c.note = params.note ? `Force approved by user: ${params.note}` : 'Force approved by user';
        }
      }
      const nextTask = mission.tasks.find((t) => t.status === 'queued');
      if (nextTask) {
        mission.activeTaskId = nextTask.id;
        mission.status = 'planning';
        mission.brainState = {
          phase: 'dispatching',
          message: `User force-approved "${task.title}". Next: "${nextTask.title}".`,
          updatedAt: nowIso(),
        };
      } else {
        mission.status = 'completed';
        mission.brainState = {
          phase: 'done',
          message: `User force-approved final task "${task.title}". Mission completed.`,
          updatedAt: nowIso(),
        };
      }
      this.store.saveMission(mission);
      if (latestRound) {
        this.store.appendEvent(latestRound.eventsFile, {
          id: makeId('evt'),
          ts: nowIso(),
          actor: 'human',
          kind: 'review',
          title: 'User force-approved task',
          detail: params.note,
          status: 'ok',
        });
      }
      return { ok: true, missionStatus: mission.status };
    }

    if (this.runner.isTaskActive(mission.id, task.id)) {
      throw new Error('Codex is currently running. Stop it first before requesting manual rework.');
    }
    if (task.rounds.length >= mission.config.maxRoundsPerTask) {
      mission.config.maxRoundsPerTask = task.rounds.length + 1;
    }
    const baseReview: ReviewRecord = latestRound?.review ?? {
      verdict: 'changes_requested',
      summary: params.note || 'User requested rework.',
      criteriaResults: [],
      issues: [],
      reviewedAt: nowIso(),
    };
    const profile = this.profiles.resolveProfile(mission.config.profileId);
    const nextRoundNum = task.rounds.length + 1;
    const priorFiles = latestRound?.evidence.filesChanged.map((f) => f.path) ?? [];
    const mode: RoundMode =
      profile.reworkStrategy === 'always_fresh'
        ? 'fresh_retry'
        : task.codexSessionId
          ? 'resume'
          : 'initial';
    const prompt = buildReworkPrompt(
      mission,
      task,
      baseReview,
      nextRoundNum,
      params.note,
      profile.useOutputSchema,
      mode !== 'resume',
      priorFiles,
    );
    const fallbackFreshPrompt = buildReworkPrompt(
      mission,
      task,
      baseReview,
      nextRoundNum,
      params.note,
      profile.useOutputSchema,
      true,
      priorFiles,
    );
    const newRound = await this.runner.dispatch({
      missionId: mission.id,
      taskId: task.id,
      prompt,
      fallbackFreshPrompt,
      mode,
      profile,
      sandboxMode: mission.config.sandboxMode,
      model: mission.config.model,
      humanNote: params.note,
    });
    return { ok: true, roundNumber: newRound.roundNumber };
  }

  getMissionActiveRun(missionId: string) {
    const mission = this.store.getMission(missionId);
    if (!mission) return undefined;
    for (const task of mission.tasks) {
      const round = task.rounds.at(-1);
      const active = this.runner.isTaskActive(missionId, task.id);
      if (round) {
        const { status, finishedAt } = round.codexRun;
        if (status === 'starting' || status === 'running' || status === 'collecting_evidence' || (active && !finishedAt)) {
          return { missionId, taskId: task.id, roundNumber: round.roundNumber, status };
        }
      }
      // The runner reserves the task before collecting the Git baseline and creating the round.
      if (active) {
        return { missionId, taskId: task.id, roundNumber: task.rounds.length + 1, status: 'starting' };
      }
    }
    return undefined;
  }

  getDashboardSnapshot(missionId?: string, strictMissionLookup = false): DashboardSnapshot {
    const requested = missionId ? this.store.getMission(missionId) : undefined;
    if (missionId && strictMissionLookup && !requested) {
      throw new Error(`Mission not found: ${missionId}`);
    }
    const profilesConfig = this.profiles.list();
    const activeMission = requested ?? this.store.getLatestMission();
    const activeProfile = this.profiles.resolveProfile(activeMission?.config.profileId);
    const codexEnv = inspectCodexEnvironment(activeProfile.codexHome);
    return this.store.buildDashboardSnapshot(missionId, {
      ...profilesConfig,
      codexEnv,
    });
  }

  getRoundDetail(
    missionId: string,
    taskId: string,
    roundNumber: number,
    eventOffset = 0,
    maxDiffChars = 60000,
  ): RoundDetailPayload {
    return this.store.getRoundDetail(missionId, taskId, roundNumber, eventOffset, maxDiffChars);
  }
}
