import React, { useEffect, useState } from 'react';
import { Brain, Cpu, Sparkle, TerminalWindow } from '@phosphor-icons/react';
import { formatLimitResetTime } from '../plainText';
import type { BrainPhase, MissionRecord, TaskRecord } from '../types';

interface Props {
  mission: MissionRecord;
  activeTask?: TaskRecord;
  providerName: string;
  model: string;
  effort?: string;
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
  if (Number.isNaN(start) || Number.isNaN(end)) return '—';
  const sec = Math.max(0, Math.floor((end - start) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

export const DualAgentHeader: React.FC<Props> = ({
  mission,
  activeTask,
  providerName,
  model,
  effort,
  onStopCodex,
  stopping,
}) => {
  const [, setTick] = useState(0);
  const latestRound = activeTask?.rounds[activeTask.rounds.length - 1];
  const subagents = latestRound?.codexRun.subagents ?? [];
  const activeSubagentCount = subagents.filter((agent) => agent.status === 'running' || agent.status === 'spawning').length;
  const resetTime = formatLimitResetTime(latestRound?.codexRun.limitedUntil);
  const isCodexRunning =
    activeTask?.status === 'codex_running' ||
    latestRound?.codexRun.status === 'running' ||
    latestRound?.codexRun.status === 'starting' ||
    latestRound?.codexRun.status === 'collecting_evidence';

  useEffect(() => {
    if (!isCodexRunning) return;
    const id = setInterval(() => setTick((t) => t + 1), 1000);
    return () => clearInterval(id);
  }, [isCodexRunning]);

  const brainInfo = BRAIN_PHASE_LABELS[mission.brainState.phase];

  const codexTone = isCodexRunning
    ? 'success'
    : latestRound?.codexRun.status === 'failed' || latestRound?.codexRun.status === 'interrupted'
      ? 'danger'
      : latestRound?.codexRun.status === 'cancelled'
        ? 'warning'
        : latestRound?.codexRun.status === 'completed'
          ? 'info'
          : '';

  const codexStatusLabel = latestRound?.codexRun.status === 'collecting_evidence'
    ? `整理改动 R${latestRound.roundNumber}/${mission.config.maxRoundsPerTask}`
    : isCodexRunning
    ? `执行中 R${latestRound?.roundNumber ?? 1}/${mission.config.maxRoundsPerTask}`
    : latestRound
      ? `${latestRound.codexRun.status} (R${latestRound.roundNumber}/${mission.config.maxRoundsPerTask})`
      : '待命';

  return (
    <>
      <div className="dual-grid">
        <div className={`agent-card ${!isCodexRunning && mission.status !== 'completed' ? 'active-brain' : ''}`}>
          <div className="agent-card-top">
            <div className="agent-label">
              <span className="agent-icon brain" aria-hidden="true">
                <Sparkle size={14} weight="fill" />
              </span>
              <span className="agent-name">Antigravity</span>
              <span className="agent-role-tag brain">
                <Brain size={12} weight="duotone" aria-hidden="true" />
                <span>主脑 Brain</span>
              </span>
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
              <span className="agent-icon codex" aria-hidden="true">
                <TerminalWindow size={14} weight="fill" />
              </span>
              <span className="agent-name">Codex CLI</span>
              <span className="agent-role-tag codex">
                <Cpu size={12} weight="duotone" aria-hidden="true" />
                <span>执行人 Executor</span>
              </span>
            </div>
            <div className="agent-actions">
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
            <span>服务商: {providerName}</span>
            <span>模型: {model}</span>
            {effort && <span>强度: {effort}</span>}
            {subagents.length > 0 && <span className="subagent-header-count">子代理: {subagents.length} 个{activeSubagentCount > 0 && <strong>（{activeSubagentCount} 干活中）</strong>}</span>}
            <span>耗时: {formatElapsed(latestRound?.codexRun.startedAt, latestRound?.codexRun.finishedAt)}</span>
            <span>沙箱: {latestRound?.codexRun.sandboxMode ?? mission.config.sandboxMode}</span>
            {resetTime && <span style={{ color: 'var(--text-warning)' }}>额度预计 {resetTime} 恢复</span>}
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

    </>
  );
};
