import React, { useEffect, useState } from 'react';
import type { BrainPhase, MissionRecord, TaskRecord } from '../types';

interface Props {
  mission: MissionRecord;
  activeTask?: TaskRecord;
  activeProfileName?: string;
  activeProviderType?: string;
  onStopCodex: () => void;
  stopping: boolean;
}

const BRAIN_PHASE_LABELS: Record<BrainPhase, { label: string; tone: string }> = {
  idle: { label: '空闲', tone: '' },
  planning: { label: '规划拆解中', tone: 'info' },
  dispatching: { label: '派单准备中', tone: 'info' },
  monitoring: { label: '监控 Codex 执行', tone: 'info' },
  reviewing: { label: '独立审查中', tone: 'warning' },
  waiting_user: { label: '等待人工决策', tone: 'danger' },
  done: { label: '全部验收通过', tone: 'success' },
};

function formatElapsed(startedAt?: string, finishedAt?: string): string {
  if (!startedAt) return '—';
  const start = Date.parse(startedAt);
  const end = finishedAt ? Date.parse(finishedAt) : Date.now();
  if (Number.isNaN(start)) return '—';
  const sec = Math.max(0, Math.floor((end - start) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

export const DualAgentHeader: React.FC<Props> = ({
  mission,
  activeTask,
  activeProfileName,
  activeProviderType,
  onStopCodex,
  stopping,
}) => {
  const [, setTick] = useState(0);
  const latestRound = activeTask?.rounds[activeTask.rounds.length - 1];
  const isCodexRunning =
    activeTask?.status === 'codex_running' ||
    latestRound?.codexRun.status === 'running' ||
    latestRound?.codexRun.status === 'starting';

  useEffect(() => {
    if (!isCodexRunning) return;
    const id = setInterval(() => setTick((t) => t + 1), 1000);
    return () => clearInterval(id);
  }, [isCodexRunning]);

  const brainInfo = BRAIN_PHASE_LABELS[mission.brainState.phase] ?? {
    label: mission.brainState.phase,
    tone: '',
  };

  const codexTone = isCodexRunning
    ? 'success'
    : latestRound?.codexRun.status === 'failed' || latestRound?.codexRun.status === 'interrupted'
      ? 'danger'
      : latestRound?.codexRun.status === 'cancelled'
        ? 'warning'
        : latestRound?.codexRun.status === 'completed'
          ? 'info'
          : '';

  const codexStatusLabel = isCodexRunning
    ? `执行中 R${latestRound?.roundNumber ?? 1}/${mission.config.maxRoundsPerTask}`
    : latestRound
      ? `${latestRound.codexRun.status} (R${latestRound.roundNumber}/${mission.config.maxRoundsPerTask})`
      : '待命';

  // Compute pipeline stepper state
  const stepStatus = (step: 'plan' | 'dispatch' | 'codex' | 'verify' | 'review' | 'result') => {
    const taskStatus = activeTask?.status;
    if (mission.status === 'completed') return 'done';
    switch (step) {
      case 'plan':
        return mission.tasks.length > 0 ? 'done' : 'active';
      case 'dispatch':
        if (!activeTask || activeTask.rounds.length === 0) {
          return mission.brainState.phase === 'dispatching' ? 'active' : '';
        }
        return 'done';
      case 'codex':
        if (taskStatus === 'codex_running') return 'active';
        if (taskStatus === 'failed' || taskStatus === 'cancelled') return 'error';
        if (activeTask && activeTask.rounds.length > 0) return 'done';
        return '';
      case 'verify':
        if (taskStatus === 'verifying') return 'active';
        if (
          taskStatus === 'in_review' ||
          taskStatus === 'changes_requested' ||
          taskStatus === 'approved' ||
          taskStatus === 'blocked_max_rounds'
        ) {
          return 'done';
        }
        return '';
      case 'review':
        if (taskStatus === 'in_review' || mission.brainState.phase === 'reviewing') return 'active';
        if (taskStatus === 'approved') return 'done';
        if (taskStatus === 'changes_requested') return 'warn';
        if (taskStatus === 'blocked_max_rounds') return 'error';
        return '';
      case 'result':
        if (taskStatus === 'approved') return 'done';
        if (taskStatus === 'changes_requested') return 'warn';
        if (taskStatus === 'blocked_max_rounds') return 'error';
        return '';
    }
  };

  return (
    <>
      <div className="dual-grid">
        <div className={`agent-card ${!isCodexRunning && mission.status !== 'completed' ? 'active-brain' : ''}`}>
          <div className="agent-card-top">
            <div className="agent-label">
              <span>Antigravity</span>
              <span className="agent-role-tag">主脑 Brain</span>
            </div>
            <span className={`pill ${brainInfo.tone}`}>
              <span className={`dot ${mission.brainState.phase === 'reviewing' || mission.brainState.phase === 'planning' ? 'pulse' : ''}`} />
              {brainInfo.label}
            </span>
          </div>
          <div className="agent-message">{mission.brainState.message}</div>
          <div className="agent-submeta">
            <span>进度: {mission.tasks.filter((t) => t.status === 'approved').length}/{mission.tasks.length} 子任务</span>
            <span>上限: {mission.config.maxRoundsPerTask} 轮/任务</span>
          </div>
        </div>

        <div className={`agent-card ${isCodexRunning ? 'active-codex' : ''}`}>
          <div className="agent-card-top">
            <div className="agent-label">
              <span>Codex CLI</span>
              <span className="agent-role-tag">执行人 Executor</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span className={`pill ${codexTone}`}>
                <span className={`dot ${isCodexRunning ? 'pulse' : ''}`} />
                {codexStatusLabel}
              </span>
              {isCodexRunning && (
                <button
                  type="button"
                  className="btn danger"
                  style={{ padding: '2px 7px', fontSize: 11 }}
                  onClick={onStopCodex}
                  disabled={stopping}
                >
                  {stopping ? '中止中…' : '中止'}
                </button>
              )}
            </div>
          </div>
          <div className="agent-message">
            {latestRound?.codexRun.currentActivity ?? '等待主脑派发任务…'}
          </div>
          <div className="agent-submeta">
            <span>
              通道:{' '}
              {latestRound?.codexRun.profileName ??
                activeProfileName ??
                (activeProviderType === 'official' ? 'Official' : 'Relay')}
            </span>
            {latestRound?.codexRun.model && <span>模型: {latestRound.codexRun.model}</span>}
            <span>耗时: {formatElapsed(latestRound?.codexRun.startedAt, latestRound?.codexRun.finishedAt)}</span>
            <span>沙箱: {latestRound?.codexRun.sandboxMode ?? mission.config.sandboxMode}</span>
            {latestRound?.codexRun.fallbackTriggered && (
              <span style={{ color: 'var(--text-warning)' }}>
                已降级: {latestRound.codexRun.fallbackTriggered}
              </span>
            )}
            {activeTask?.codexSessionId && (
              <span>会话: {activeTask.codexSessionId.slice(0, 8)}</span>
            )}
          </div>
        </div>
      </div>

      <div className="stepper" aria-label="Workflow state machine">
        <span className={`step-node ${stepStatus('plan')}`}>1. 规划 Plan</span>
        <span className="step-arrow">→</span>
        <span className={`step-node ${stepStatus('dispatch')}`}>2. 派单 Dispatch</span>
        <span className="step-arrow">→</span>
        <span className={`step-node ${stepStatus('codex')}`}>3. Codex 执行</span>
        <span className="step-arrow">→</span>
        <span className={`step-node ${stepStatus('verify')}`}>4. 证据采集</span>
        <span className="step-arrow">→</span>
        <span className={`step-node ${stepStatus('review')}`}>5. 主脑审查</span>
        <span className="step-arrow">→</span>
        <span className={`step-node ${stepStatus('result')}`}>
          {activeTask?.status === 'blocked_max_rounds'
            ? '6. 熔断转人工'
            : activeTask?.status === 'changes_requested'
              ? '6. 打回返工 ↺'
              : '6. 验收通过'}
        </span>
      </div>
    </>
  );
};
