import React, { useEffect, useState } from 'react';
import { Brain, Cpu, Sparkle, TerminalWindow } from '@phosphor-icons/react';
import { classifyRunError, formatCurrentActivity, formatLimitResetTime, roundTokenTotal } from '../plainText';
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

function formatElapsed(sec: number): string {
  if (!Number.isFinite(sec)) return '—';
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

  const run = latestRound?.codexRun;
  const now = Date.now();
  const end = run?.finishedAt ? Date.parse(run.finishedAt) : isCodexRunning ? now : NaN;
  const elapsedSec = run ? Math.max(0, Math.floor((end - Date.parse(run.startedAt)) / 1000)) : NaN;
  const idleSec = isCodexRunning && run ? Math.floor((now - Date.parse(run.lastActivityAt ?? run.startedAt)) / 1000) : 0;
  const highUsage = elapsedSec >= 15 * 60 || (latestRound && roundTokenTotal(latestRound) >= 10_000_000);
  const runError = !isCodexRunning && (run?.status === 'failed' || run?.status === 'interrupted')
    ? classifyRunError(run.error)
    : undefined;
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
            {run ? formatCurrentActivity(run.currentActivity) : '等待主脑派发任务…'}
          </div>
          {runError && (
            <details className="run-error-box">
              <summary>
                <strong>{runError.title}</strong>
                <span>{runError.hint}</span>
              </summary>
              <pre className="code-pre">{runError.raw}</pre>
            </details>
          )}
          {idleSec >= 180 && <span className="pill warning agent-notice">已静默 {formatElapsed(idleSec)}，可查看日志或中止</span>}
          {highUsage && <span className="pill warning agent-notice">本轮耗时/消耗较高，注意是否陷入反复试错</span>}
          <div className="agent-submeta">
            <span>服务商: {providerName}</span>
            <span>模型: {model}</span>
            {effort && <span>强度: {effort}</span>}
            {subagents.length > 0 && <span className="subagent-header-count">子代理: {subagents.length} 个{activeSubagentCount > 0 && <strong>（{activeSubagentCount} 干活中）</strong>}</span>}
            <span>耗时: {formatElapsed(elapsedSec)}</span>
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
