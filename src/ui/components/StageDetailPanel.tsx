import { useState } from 'react';
import { Image } from '@phosphor-icons/react';
import { classifyRunError, extractVisualArtifacts } from '../plainText';
import { ActivityStream } from './ActivityStream';
import { FilesDiffPanel } from './FilesDiffPanel';
import { ReviewScorecard } from './ReviewScorecard';
import { SubagentPanel } from './SubagentPanel';
import type { RoundDetailPayload, TaskRecord } from '../types';

interface Props {
  task: TaskRecord;
  round?: RoundDetailPayload['round'];
  detail?: RoundDetailPayload;
  step: number;
  liveStep: number;
  onFollow: () => void;
  onSelectRound: (roundNumber: number) => void;
  onOpenFile: (path: string) => void;
}

const STAGES = ['规划拆解', '派单交接', 'Codex 制作', '独立采证', '主脑审查', '验收交付'];

function EventList({ events }: Pick<RoundDetailPayload, 'events'>) {
  return <ActivityStream events={events} />;
}

function ReportText({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const preview = text.slice(0, 480).split('\n', 10).join('\n');
  const long = preview.length < text.length;
  return <>
    <p className="report-text">{long && !expanded ? `${preview.trimEnd()}…` : text}</p>
    {long && <button type="button" className="subtle-btn" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? '收起正文' : '展开全文'}
    </button>}
  </>;
}

export function StageDetailPanel({ task, round, detail, step, liveStep, onFollow, onSelectRound, onOpenFile }: Props) {
  const [raw, setRaw] = useState(false);
  const [showPrompt, setShowPrompt] = useState(false);
  const [makingView, setMakingView] = useState<'activity' | 'diff' | 'subagents'>('activity');
  const [expandedSubagentId, setExpandedSubagentId] = useState<string>();
  const events = detail?.events ?? [];
  const stageName = step === 6 && round?.review?.verdict === 'changes_requested'
    ? '打回返工'
    : step === 6 && round?.review?.verdict === 'escalate_to_human'
      ? '熔断转人工'
      : step === 6 && task.status === 'cancelled'
        ? '执行中断'
        : step === 6 && round?.review?.verdict === 'approved'
          ? '验收交付'
          : STAGES[step - 1];
  const pastStage = step > liveStep;
  const brainEvents = events.filter((event) => event.actor === 'brain');
  const dispatchEvents = events.filter((event) => /dispatch|派发|交接|session started/i.test(`${event.title} ${event.detail ?? ''}`));
  const codexEvents = events.filter((event) => event.actor === 'codex' || event.kind === 'error');
  const verifications = round?.evidence.verificationRuns ?? [];
  const files = round?.evidence.filesChanged ?? [];
  const thisRoundFiles = round?.evidence.thisRoundFiles;
  const priorUnchangedCount = round?.evidence.priorUnchangedCount;
  const hasPriorSplit = Boolean(thisRoundFiles && priorUnchangedCount && priorUnchangedCount > 0);
  const thisRoundSet = hasPriorSplit ? new Set(thisRoundFiles) : undefined;
  const roundFiles = thisRoundSet ? files.filter((file) => thisRoundSet.has(file.path)) : files;
  const runError = classifyRunError(round?.codexRun.error);
  const takenOver = Boolean(round?.review?.verdict === 'approved' && round.review.takenOverByBrain);
  const subagents = round?.codexRun.subagents ?? [];
  const effectiveMakingView = makingView === 'subagents' && subagents.length === 0 ? 'activity' : makingView;
  const outputStage = step === 4 || step === 6;
  const report = round?.codexRun.structuredReport;
  const summary = typeof report?.summary === 'string' ? report.summary.trim() : undefined;
  const message = round?.codexRun.lastMessage?.trim();
  const readOnly = round?.codexRun.sandboxMode === 'read-only' || (files.length === 0 && !!message);
  const reviewText = readOnly ? message || summary : undefined;
  const separateSummary = summary && summary !== reviewText;
  const deliveryText = reviewText || (!summary && message);
  const images = outputStage ? extractVisualArtifacts(round) : [];
  const hasOutput = outputStage && (summary || message || images.length);
  const showEmpty = (step > 1 && !round) || (pastStage && !hasOutput);
  const artifacts = images.length > 0 && <>
    <h3>视觉成果图</h3>
    <div className="visual-artifacts">
      {images.map((path) => <button key={path} type="button" className="subtle-btn" title={path}
        aria-label={`打开 ${path}`} onClick={() => onOpenFile(path)}>
        <Image size={15} aria-hidden="true" /><span>{path.split('/').at(-1)}</span>
      </button>)}
    </div>
  </>;

  return (
    <section className="stage-detail panel" aria-live="polite">
      <header className="stage-detail-header">
        <div className="stage-detail-heading">
          <span className="stage-detail-badge">第 {step} 站 · {stageName}</span>
          <strong title={task.title}>#{task.index + 1} {task.title}</strong>
          {step !== liveStep && <button type="button" className="subtle-btn follow-btn" onClick={onFollow}>跟随当前进度</button>}
        </div>
        <div className="stage-detail-controls">
          {task.rounds.map((item) => (
            <button key={item.roundNumber} type="button" className={`round-btn ${round?.roundNumber === item.roundNumber ? 'active' : ''}`}
              aria-pressed={round?.roundNumber === item.roundNumber} onClick={() => onSelectRound(item.roundNumber)}>
              R{item.roundNumber} {item.mode === 'initial' ? '首轮' : item.mode === 'resume' ? '返工' : '重试'}
            </button>
          ))}
          <button type="button" className={`subtle-btn ${raw ? 'active' : ''}`} aria-pressed={raw} onClick={() => setRaw((value) => !value)}>
            {raw ? '返回阶段详情' : '全部原始流'}
          </button>
        </div>
      </header>
      <div className="stage-detail-body" key={`${task.id}-${round?.roundNumber ?? 0}-${step}-${raw}`}>
        {raw ? (
          <div className="stage-raw-grid">
            <section><h3>完整活动流</h3><EventList events={events} /></section>
            <section><h3>本轮改动</h3><FilesDiffPanel filesChanged={files} thisRoundFiles={thisRoundFiles} priorUnchangedCount={priorUnchangedCount} diffStat={round?.evidence.diffStat} diffPatch={detail?.diffPatch} diffTruncated={detail?.diffTruncated} onOpenFile={onOpenFile} /></section>
            <section><h3>完整审查</h3><ReviewScorecard criteria={task.acceptanceCriteria} round={round} /></section>
            {subagents.length > 0 && <section className="stage-raw-subagents"><h3>子代理 · {subagents.length}</h3><SubagentPanel subagents={subagents} /></section>}
          </div>
        ) : showEmpty ? (
          <div className="stage-empty"><strong>{!round ? '本任务还没有执行轮次' : '此阶段尚未开始'}</strong><span>{!round ? '派发任务后，阶段证据会显示在这里。' : '工作流到达这一站后，相关记录和结果会自动显示。'}</span></div>
        ) : step === 1 ? (
          <div className="stage-content-grid">
            <section className="stage-evidence-block"><h3>任务描述</h3><p>{task.description || '暂无任务描述。'}</p><h3>验收标准</h3>
              {task.acceptanceCriteria.length ? <div className="criteria-list">{task.acceptanceCriteria.map((criterion) => <div className="criterion-row" key={criterion.id}><span className={`pill ${criterion.status === 'passed' ? 'success' : criterion.status === 'failed' ? 'danger' : ''}`}>{criterion.status === 'passed' ? 'PASS' : criterion.status === 'failed' ? 'FAIL' : '待验收'}</span><div><strong>{criterion.id}</strong> {criterion.text}{criterion.note && <div className="muted">{criterion.note}</div>}</div></div>)}</div> : <p className="muted">未配置显式验收条目。</p>}
            </section><section className="stage-evidence-block"><h3>主脑规划记录</h3><ActivityStream events={brainEvents} /></section>
          </div>
        ) : step === 2 ? (
          <div className="stage-content-grid">
            <section className="stage-evidence-block"><h3>派单信息</h3><div className="stage-summary-row"><span>派发模式</span><strong>{round?.mode === 'initial' ? '首轮' : round?.mode === 'resume' ? '延续会话返工' : '新会话重试'}</strong></div>{round?.humanNote && <p>人工补充：{round.humanNote}</p>}<button type="button" className="subtle-btn" aria-expanded={showPrompt} onClick={() => setShowPrompt((value) => !value)}>{showPrompt ? '收起派单指令' : '查看发送给 Codex 的指令'}</button>{showPrompt && <pre className="code-pre">{round?.promptSent}</pre>}</section>
            <section className="stage-evidence-block"><h3>交接记录</h3><ActivityStream events={dispatchEvents} /></section>
          </div>
        ) : step === 3 ? (
          <section className="stage-evidence-block">
            <div className="stage-body-toolbar">
              <h3>制作过程</h3>
              <span className="muted">
                本轮改动 {roundFiles.length} 个文件{hasPriorSplit ? `（另有 ${priorUnchangedCount} 个前置未改）` : ''}
              </span>
              <div>
                <button type="button" className={`chip-btn ${effectiveMakingView === 'activity' ? 'active' : ''}`} onClick={() => setMakingView('activity')}>制作日志</button>
                {subagents.length > 0 && <button type="button" className={`chip-btn ${effectiveMakingView === 'subagents' ? 'active' : ''}`} onClick={() => setMakingView('subagents')}>子代理 ({subagents.length})</button>}
                <button type="button" className={`chip-btn ${effectiveMakingView === 'diff' ? 'active' : ''}`} onClick={() => setMakingView('diff')}>本轮改动</button>
              </div>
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
            {effectiveMakingView === 'activity' && subagents.length > 0 && <div className="subagent-live-strip"><span>共 {subagents.length} 个子代理 · 点击切换到「子代理」视图查看每个子代理内部实时操作</span><SubagentPanel subagents={subagents} compact onSelectAgent={(id) => { setExpandedSubagentId(id); setMakingView('subagents'); }} /></div>}
            {effectiveMakingView === 'activity'
              ? <ActivityStream events={codexEvents} />
              : effectiveMakingView === 'subagents'
                ? <SubagentPanel subagents={subagents} expandAgentId={expandedSubagentId} />
                : <FilesDiffPanel filesChanged={files} thisRoundFiles={thisRoundFiles} priorUnchangedCount={priorUnchangedCount} diffStat={round?.evidence.diffStat} diffPatch={detail?.diffPatch} diffTruncated={detail?.diffTruncated} onOpenFile={onOpenFile} />}
          </section>
        ) : step === 4 ? (
          <div className="stage-content-grid">
            <section className="stage-evidence-block"><h3>独立校验命令 · {verifications.filter((item) => item.passed).length}/{verifications.length} 项通过</h3>{verifications.length ? <div className="issue-list">{verifications.map((item) => <details className="event-card verification-item" key={item.id}><summary><code>$ {item.command}</code><span className={`pill ${item.passed ? 'success' : 'danger'}`}>{item.passed ? 'PASS' : `FAIL · ${item.exitCode ?? '?'}`} · {(item.durationMs / 1000).toFixed(1)}s</span></summary>{(item.stdoutTail || item.stderrTail) && <pre className="code-pre">{[item.stdoutTail, item.stderrTail].filter(Boolean).join('\n--- stderr ---\n')}</pre>}</details>)}</div> : <p className="muted">本轮尚未执行独立校验命令。</p>}</section>
            <section className="stage-evidence-block">
              {reviewText && <>
                <h3>评审报告正文</h3>
                <ReportText text={reviewText} />
              </>}
              {artifacts}
              {(!readOnly || files.length > 0 || detail?.diffPatch) && <>
                <h3>变更文件与 Unified Diff</h3>
                <FilesDiffPanel filesChanged={files} thisRoundFiles={thisRoundFiles} priorUnchangedCount={priorUnchangedCount} diffStat={round?.evidence.diffStat} diffPatch={detail?.diffPatch} diffTruncated={detail?.diffTruncated} onOpenFile={onOpenFile} />
              </>}
              {readOnly && !reviewText && <p className="muted">等待 Codex 提交评审报告。</p>}
            </section>
          </div>
        ) : step === 5 ? (
          <section className="stage-evidence-block"><ReviewScorecard criteria={task.acceptanceCriteria} round={round} /></section>
        ) : (
          <div className="stage-content-grid">
            <section className="stage-evidence-block">
              <h3>阶段结果</h3>
              <div className={`stage-verdict ${round?.review?.verdict ?? task.status}`}>
                {takenOver ? '主脑接管通过' : round?.review?.verdict === 'approved' ? '验收通过' : round?.review?.verdict === 'changes_requested' ? '打回返工' : round?.review?.verdict === 'escalate_to_human' || task.status === 'blocked_max_rounds' ? '熔断转人工' : task.status === 'failed' || task.status === 'cancelled' ? '执行中断' : '阶段结果待定'}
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
              {round?.review?.summary && <p>{round.review.summary}</p>}
              {round?.review?.issues.length ? <ReviewScorecard criteria={task.acceptanceCriteria} round={round} /> : null}
            </section>
            <section className="stage-evidence-block">
              <h3>Codex 交付自述{reviewText && !separateSummary && ' · 评审报告正文'}</h3>
              {separateSummary && <p>{summary}</p>}
              {separateSummary && reviewText && <h3>评审报告正文</h3>}
              {deliveryText && <ReportText text={deliveryText} />}
              {!summary && !message && <p className="muted">本轮未返回交付说明。</p>}
              {report?.risks_or_blockers?.map((risk) => <p className="muted" key={risk}>{risk}</p>)}
              {artifacts}
              {(!readOnly || roundFiles.length > 0) && <>
                <h3>交付文件 · {roundFiles.length}{hasPriorSplit ? `（另有 ${priorUnchangedCount} 个前置未改）` : ''}</h3>
                {roundFiles.length ? <div className="delivery-files">{roundFiles.map((file) => <button key={file.path} type="button" className="file-row" onClick={() => onOpenFile(file.path)}>{file.path}<span className="muted">+{file.additions} −{file.deletions}</span></button>)}</div> : <p className="muted">暂无已采集文件。</p>}
              </>}
              <p className="muted">校验通过 {verifications.filter((item) => item.passed).length}/{verifications.length} 项</p>
            </section>
          </div>
        )}
      </div>
    </section>
  );
}
