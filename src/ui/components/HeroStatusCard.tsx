import { useEffect, useState } from 'react';
import {
  ArrowClockwise,
  Check,
  CheckCircle,
  ClockCountdown,
  Cpu,
  HandPalm,
  PaperPlaneTilt,
  PlugsConnected,
  Sparkle,
  Stop,
  WarningOctagon,
} from '@phosphor-icons/react';
import { formatLimitResetTime, formatReasoningEffort, humanizeActivity } from '../plainText';
import type { MissionRecord, TaskRecord } from '../types';

interface Props {
  mission: MissionRecord;
  task?: TaskRecord;
  providerName: string;
  modelDisplay: string;
  effortDisplay?: string;
  canMessageBrain: boolean;
  busy: boolean;
  onStop: () => void;
  onDecision: (action: 'extend_rounds' | 'force_approve' | 'message') => void;
}

function LiveElapsed({ startedAt }: { startedAt: string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const sec = Math.max(0, Math.floor((now - Date.parse(startedAt)) / 1000));
  const mm = String(Math.floor(sec / 60)).padStart(2, '0');
  const ss = String(sec % 60).padStart(2, '0');
  return <time className="hero-timer">{mm}:{ss}</time>;
}

interface HeroCopy {
  tone: 'info' | 'success' | 'warning' | 'danger';
  badge: string;
  headline: string;
  subline: string;
  live: boolean;
  rateLimited?: boolean;
  needsDecision?: boolean;
}

function buildHeroCopy(mission: MissionRecord, task?: TaskRecord): HeroCopy {
  const stepLabel = task ? `第 ${task.index + 1} 步「${task.title}」` : '';
  const latestRound = task?.rounds.at(-1);

  if (mission.status === 'completed') {
    return {
      tone: 'success',
      badge: '全部验收通过',
      headline: `全部 ${mission.tasks.length} 个步骤已完成并验收通过`,
      subline: '任务已干净收尾。点击下方任意步骤可随时回看文件改动与验收记录。',
      live: false,
    };
  }

  switch (task?.status) {
    case 'codex_running':
      return {
        tone: 'success',
        badge: `Codex 正在执行 · 第 ${task.currentRound}/${mission.config.maxRoundsPerTask} 轮`,
        headline: `Codex 正在处理${stepLabel}`,
        subline: latestRound
          ? humanizeActivity(latestRound.codexRun.currentActivity)
          : '正在启动执行环境…',
        live: true,
      };
    case 'verifying':
      return {
        tone: 'warning',
        badge: '正在采集改动',
        headline: `Codex 已完成编码，正在整理${stepLabel}的改动`,
        subline: '即将交由反重力主脑核对真实代码差异与测试结果。',
        live: true,
      };
    case 'in_review':
      return {
        tone: 'warning',
        badge: '反重力正在验收',
        headline: `反重力正在严格审查${stepLabel}`,
        subline: '正在逐条检查验收标准、真实代码改动和独立测试结果…',
        live: true,
      };
    case 'changes_requested':
      return {
        tone: 'warning',
        badge: '打回返工中',
        headline: `${stepLabel}未通过验收，准备派回 Codex 修改`,
        subline: latestRound?.review?.summary || '反重力已列出需要修正的具体问题。',
        live: true,
      };
    case 'blocked_max_rounds': {
      const issueCount = latestRound?.review?.issues.length ?? 0;
      return {
        tone: 'danger',
        badge: '等待你拍板',
        headline:
          latestRound?.review?.verdict === 'escalate_to_human'
            ? `反重力暂停了${stepLabel}，请你确认下一步`
            : `${stepLabel}已连续修改 ${task.currentRound} 轮仍未通过`,
        subline:
          latestRound?.review?.summary ||
          (issueCount > 0
            ? `当前还有 ${issueCount} 处问题待解决，已触发熔断保护，请选择下一步处置。`
            : '已触发熔断保护，避免继续消耗额度，请直接选择下方操作。'),
        live: false,
        needsDecision: true,
      };
    }
    case 'failed': {
      const resetTime = formatLimitResetTime(latestRound?.codexRun.limitedUntil);
      if (resetTime) {
        return {
          tone: 'warning',
          badge: '额度暂时受限',
          headline: `Codex 额度已达上限，预计 ${resetTime} 恢复`,
          subline: `在${stepLabel}暂停等待恢复；恢复后可直接继续，或在对话中说明更换其他模型。`,
          live: false,
          rateLimited: true,
          needsDecision: true,
        };
      }
      return {
        tone: 'danger',
        badge: '执行遇到异常',
        headline: `${stepLabel}执行中断`,
        subline: '点开下方步骤可查看具体原因，或直接选择继续重试 / 交给反重力处理。',
        live: false,
        needsDecision: true,
      };
    }
    case 'cancelled':
      return {
        tone: 'danger',
        badge: '已手动中止',
        headline: `${stepLabel}已中止执行`,
        subline: '可在底部输入补充要求后重新派给 Codex，或点击下方交给反重力继续。',
        live: false,
        needsDecision: true,
      };
    default:
      return {
        tone: 'info',
        badge: '反重力规划中',
        headline: stepLabel ? `反重力正在准备派发${stepLabel}` : '反重力正在拆解任务并制定验收标准',
        subline: mission.title,
        live: mission.brainState.phase !== 'idle',
      };
  }
}

export function HeroStatusCard({
  mission,
  task,
  providerName,
  modelDisplay,
  effortDisplay,
  canMessageBrain,
  busy,
  onStop,
  onDecision,
}: Props) {
  const copy = buildHeroCopy(mission, task);
  const completedCount = mission.tasks.filter((t) => t.status === 'approved').length;
  const totalCount = mission.tasks.length;
  const progressRatio = totalCount > 0 ? completedCount / totalCount : 0;
  const activeRun = task?.status === 'codex_running' ? task.rounds.at(-1)?.codexRun : undefined;
  const shownEffort = formatReasoningEffort(activeRun?.reasoningEffort) || effortDisplay;

  const StatusGlyph = copy.rateLimited
    ? ClockCountdown
    : copy.tone === 'success' && !copy.live
      ? CheckCircle
      : copy.tone === 'danger'
        ? copy.badge === '等待你拍板'
          ? HandPalm
          : WarningOctagon
        : Sparkle;

  return (
    <section className={`hero-card tone-${copy.tone}`} aria-live="polite">
      <div className="hero-accent-line" />

      <div className="hero-top">
        <span className={`status-pill tone-${copy.tone}`} role="status">
          {copy.live ? <span className="pulse-dot" /> : <StatusGlyph size={13} weight="fill" />}
          <span>{copy.badge}</span>
        </span>

        {activeRun && (
          <div className="hero-live-actions">
            <LiveElapsed startedAt={activeRun.startedAt} />
            <button type="button" className="stop-pill-btn" disabled={busy} onClick={onStop}>
              <Stop size={12} weight="fill" />
              <span>中止</span>
            </button>
          </div>
        )}
      </div>

      <h1 className="hero-headline">{copy.headline}</h1>
      <p className="hero-subline">{copy.subline}</p>

      {copy.needsDecision && task && (
        <div className="decision-bar" role="group" aria-label="快捷决策操作">
          <button
            type="button"
            className="btn-solid sm"
            disabled={busy}
            onClick={() => onDecision('extend_rounds')}
          >
            <ArrowClockwise size={13} weight="bold" />
            <span>{task.status === 'blocked_max_rounds' ? '再给 2 轮继续修' : '重新派给 Codex'}</span>
          </button>
          <button
            type="button"
            className="btn-ghost sm"
            disabled={busy}
            onClick={() => onDecision('force_approve')}
          >
            <Check size={13} weight="bold" />
            <span>直接验收通过</span>
          </button>
          {canMessageBrain && (
            <button
              type="button"
              className="btn-ghost sm"
              disabled={busy}
              onClick={() => onDecision('message')}
            >
              <PaperPlaneTilt size={13} />
              <span>交给反重力处理</span>
            </button>
          )}
        </div>
      )}

      <div className="hero-progress-wrap">
        <div className="hero-progress-track" aria-hidden="true">
          <div
            className="hero-progress-fill"
            style={{ width: `${Math.round(progressRatio * 100)}%` }}
          />
        </div>
        <div className="hero-footer">
          <span className="hero-count">
            进度 <strong>{completedCount}</strong> / {totalCount} 步
          </span>
          <span className="hero-env-meta">
            <span className="hero-meta-chip">
              <PlugsConnected size={12} />
              {activeRun?.providerName || providerName}
            </span>
            <span className="hero-meta-sep">·</span>
            <span className="hero-meta-chip">
              <Cpu size={12} />
              {activeRun?.model || modelDisplay}
              {shownEffort ? ` · ${shownEffort}` : ''}
            </span>
          </span>
        </div>
      </div>
    </section>
  );
}
