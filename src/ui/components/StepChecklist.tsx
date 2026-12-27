import { useEffect, useState } from 'react';
import {
  ArrowUpRight,
  CaretRight,
  CheckCircle,
  CheckSquare,
  Circle,
  CircleNotch,
  Code,
  FileCode,
  TerminalWindow,
  WarningCircle,
} from '@phosphor-icons/react';
import {
  buildRoundMilestones,
  fileStatusLabels,
  formatRoundMetrics,
  humanizeEvent,
  humanizeStepSummary,
  roundStatusLabel,
} from '../plainText';
import type {
  MissionRecord,
  RoundDetailPayload,
  RoundRecord,
  TaskRecord,
  TaskStatus,
} from '../types';

interface Props {
  mission: MissionRecord;
  eventCount: number;
  loadRound: (taskId: string, roundNumber: number, offset: number) => Promise<RoundDetailPayload>;
  onOpenFile: (path: string) => void;
}

function StepStatusBadge({ status }: { status: TaskStatus }) {
  switch (status) {
    case 'approved':
      return (
        <span className="step-icon-box tone-success">
          <CheckCircle size={16} weight="fill" />
        </span>
      );
    case 'codex_running':
      return (
        <span className="step-icon-box tone-info">
          <CircleNotch size={16} weight="bold" className="spin" />
        </span>
      );
    case 'verifying':
    case 'in_review':
    case 'changes_requested':
      return (
        <span className="step-icon-box tone-warning">
          <CircleNotch size={16} weight="bold" className="spin-slow" />
        </span>
      );
    case 'blocked_max_rounds':
    case 'failed':
    case 'cancelled':
      return (
        <span className="step-icon-box tone-danger">
          <WarningCircle size={16} weight="fill" />
        </span>
      );
    default:
      return (
        <span className="step-icon-box tone-muted">
          <Circle size={15} />
        </span>
      );
  }
}

function DiffCodeView({ patch }: { patch: string }) {
  if (!patch.trim()) {
    return <div className="drawer-empty">本轮未采集到文本代码差异。</div>;
  }

  return (
    <pre className="diff-block">
      <code>
        {patch.split('\n').map((line, idx) => {
          const kind =
            line.startsWith('+++') ||
            line.startsWith('---') ||
            line.startsWith('@@') ||
            line.startsWith('diff --git')
              ? 'diff-hunk'
              : line.startsWith('+')
                ? 'diff-add'
                : line.startsWith('-')
                  ? 'diff-del'
                  : 'diff-ctx';
          return (
            <span key={idx} className={kind}>
              {line || ' '}
              {'\n'}
            </span>
          );
        })}
      </code>
    </pre>
  );
}

function RejectionCallout({ round }: { round: RoundRecord }) {
  const { review, codexRun } = round;
  const rejected = Boolean(review && review.verdict !== 'approved');
  const failed = Boolean(codexRun.error || codexRun.status === 'failed' || codexRun.status === 'interrupted');
  const [openIssues, setOpenIssues] = useState<Record<string, boolean>>({});

  if (!rejected && !failed) return null;

  const toggle = (key: string) =>
    setOpenIssues((prev) => ({ ...prev, [key]: !prev[key] }));

  return (
    <div className={`callout-card ${failed ? 'tone-danger' : 'tone-warning'}`}>
      <div className="callout-header">
        <WarningCircle size={15} weight="fill" />
        <span>
          {failed
            ? '本轮执行出现异常'
            : review?.verdict === 'escalate_to_human'
              ? '反重力请你确认后再继续'
              : `本轮验收发现 ${review?.issues.length || 1} 处需要修改`}
        </span>
      </div>

      {failed && (
        <div className="callout-item">
          <button
            type="button"
            className="callout-item-trigger"
            onClick={() => toggle('__err')}
          >
            <span>查看异常详情</span>
            <CaretRight size={13} className={openIssues.__err ? 'rot-90' : ''} />
          </button>
          {openIssues.__err && (
            <pre className="raw-log">{codexRun.error ?? codexRun.currentActivity}</pre>
          )}
        </div>
      )}

      {rejected && review && (
        <>
          {review.issues.length > 0 ? (
            <div className="callout-list">
              {review.issues.map((issue) => {
                const expanded = Boolean(openIssues[issue.id]);
                return (
                  <div key={issue.id} className="callout-item">
                    <button
                      type="button"
                      className="callout-item-trigger"
                      onClick={() => toggle(issue.id)}
                    >
                      <span className="callout-issue-title">{issue.title}</span>
                      {issue.file && (
                        <code className="callout-file-tag">
                          {issue.file}
                          {issue.line ? `:${issue.line}` : ''}
                        </code>
                      )}
                      <CaretRight size={13} className={expanded ? 'rot-90' : ''} />
                    </button>
                    {expanded && (
                      <div className="callout-item-body">
                        <p>{issue.description}</p>
                        <p className="callout-fix">
                          <strong>修改方向：</strong>
                          {issue.requiredFix}
                        </p>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="callout-summary">{review.summary}</p>
          )}
        </>
      )}
    </div>
  );
}

interface DrawerProps {
  task: TaskRecord;
  round?: RoundRecord;
  liveEventCount?: number;
  loadRound: Props['loadRound'];
  onOpenFile: Props['onOpenFile'];
}

function RoundDrawers({ task, round, liveEventCount, loadRound, onOpenFile }: DrawerProps) {
  const [openTimeline, setOpenTimeline] = useState(false);
  const [openRawEvents, setOpenRawEvents] = useState(false);
  const [openFiles, setOpenFiles] = useState(false);
  const [openDiff, setOpenDiff] = useState(false);
  const [openReview, setOpenReview] = useState(false);

  const [expandedEvents, setExpandedEvents] = useState<Record<string, boolean>>({});
  const [expandedRuns, setExpandedRuns] = useState<Record<string, boolean>>({});
  const [detail, setDetail] = useState<RoundDetailPayload>();
  const [loadErr, setLoadErr] = useState<string>();
  const [offset, setOffset] = useState(0);

  const roundNumber = round?.roundNumber;
  const files = round?.evidence.filesChanged ?? [];
  const runs = round?.evidence.verificationRuns ?? [];
  const totalEvents = liveEventCount ?? detail?.totalEvents;
  const roundMetrics = formatRoundMetrics(round);
  const milestones = round ? buildRoundMilestones(round) : [];
  const shouldFetch = openRawEvents || openDiff || (liveEventCount === undefined && !detail);

  useEffect(() => {
    if (!roundNumber || !shouldFetch) return;
    let cancelled = false;
    loadRound(task.id, roundNumber, offset).then(
      (res) => {
        if (!cancelled) {
          setDetail(res);
          setLoadErr(undefined);
        }
      },
      (err) => {
        if (!cancelled) setLoadErr(err instanceof Error ? err.message : String(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [loadRound, task.id, roundNumber, shouldFetch, offset, liveEventCount, round?.evidence.collectedAt]);

  const criteria = task.acceptanceCriteria.map((c) => {
    const match = round?.review?.criteriaResults.find((r) => r.id === c.id);
    if (task.status === 'approved' && round === task.rounds.at(-1)) return c;
    return {
      ...c,
      status: !match ? 'pending' : match.passed ? 'passed' : 'failed',
      note: match?.note,
    };
  });
  const passedCount =
    criteria.filter((c) => c.status === 'passed').length + runs.filter((r) => r.passed).length;
  const totalChecks = criteria.length + runs.length;

  return (
    <div className="drawer-stack">
      {roundMetrics && <div className="round-metrics-line">{roundMetrics}</div>}
      {round && <RejectionCallout round={round} />}
      {loadErr && <div className="inline-err">读取本轮详细记录失败：{loadErr}</div>}

      {/* Drawer 1: Causal Milestones + Nested Raw Event Stream */}
      <div className={`accordion-card ${openTimeline ? 'is-open' : ''}`}>
        <button
          type="button"
          className="accordion-trigger"
          aria-expanded={openTimeline}
          onClick={() => setOpenTimeline((v) => !v)}
        >
          <span className="accordion-icon">
            <TerminalWindow size={14} weight="duotone" />
          </span>
          <span className="accordion-label">执行过程</span>
          <span className="count-pill">{round ? `${milestones.length} 阶段` : '暂无'}</span>
          <CaretRight size={13} className={`accordion-caret ${openTimeline ? 'rot-90' : ''}`} />
        </button>

        {openTimeline && (
          <div className="accordion-body">
            {!round ? (
              <div className="drawer-empty">还没有产生执行记录。</div>
            ) : (
              <>
                <div className="timeline-rail">
                  {milestones.map((m) => (
                    <div key={m.id} className="timeline-node">
                      <span className={`timeline-dot tone-${m.tone}`} />
                      <div className="timeline-content">
                        <span className={`timeline-text ${m.tone === 'danger' ? 'text-danger' : ''}`}>
                          {m.text}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>

                <div className="nested-diff-wrap">
                  <button
                    type="button"
                    className="nested-diff-trigger"
                    aria-expanded={openRawEvents}
                    onClick={() => setOpenRawEvents((v) => !v)}
                  >
                    <TerminalWindow size={13} />
                    <span>
                      {openRawEvents
                        ? '收起原始事件流'
                        : `查看原始事件流（${totalEvents ?? '…'} 条）`}
                    </span>
                    <CaretRight size={12} className={openRawEvents ? 'rot-90' : ''} />
                  </button>

                  {openRawEvents && (
                    !detail && !loadErr ? (
                      <div className="drawer-empty">正在读取原始记录…</div>
                    ) : detail && detail.events.length === 0 ? (
                      <div className="drawer-empty">暂无原始事件。</div>
                    ) : (
                      <>
                        <div className="timeline-rail nested-rail">
                          {detail?.events.map((evt) => {
                            const isExp = Boolean(expandedEvents[evt.id]);
                            const rawDetail = [evt.title, evt.meta?.command, evt.detail]
                              .filter(Boolean)
                              .join('\n');
                            return (
                              <div key={evt.id} className="timeline-node">
                                <span
                                  className={`timeline-dot ${
                                    evt.status === 'error'
                                      ? 'tone-danger'
                                      : evt.actor === 'brain'
                                        ? 'tone-info'
                                        : evt.actor === 'codex'
                                          ? 'tone-success'
                                          : 'tone-muted'
                                  }`}
                                />
                                <div className="timeline-content">
                                  <div className="timeline-row">
                                    <span
                                      className={`timeline-text ${evt.status === 'error' ? 'text-danger' : ''}`}
                                    >
                                      {humanizeEvent(evt)}
                                    </span>
                                    <div className="timeline-right">
                                      <time className="timeline-time">
                                        {new Date(evt.ts).toLocaleTimeString('zh-CN', { hour12: false })}
                                      </time>
                                      {rawDetail && (
                                        <button
                                          type="button"
                                          className="tiny-link-btn"
                                          onClick={() =>
                                            setExpandedEvents((prev) => ({
                                              ...prev,
                                              [evt.id]: !prev[evt.id],
                                            }))
                                          }
                                        >
                                          {isExp ? '收起' : '原文'}
                                        </button>
                                      )}
                                    </div>
                                  </div>
                                  {isExp && rawDetail && <pre className="raw-log">{rawDetail}</pre>}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                        {detail && (offset > 0 || offset + detail.events.length < detail.totalEvents) && (
                          <div className="pager-row">
                            {offset > 0 && (
                              <button
                                type="button"
                                className="btn-ghost sm"
                                onClick={() => setOffset(Math.max(0, offset - 400))}
                              >
                                上一页
                              </button>
                            )}
                            {offset + detail.events.length < detail.totalEvents && (
                              <button
                                type="button"
                                className="btn-ghost sm"
                                onClick={() => setOffset(offset + detail.events.length)}
                              >
                                查看更多记录
                              </button>
                            )}
                          </div>
                        )}
                      </>
                    )
                  )}
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {/* Drawer 2: Changed Files & Nested Diff */}
      <div className={`accordion-card ${openFiles ? 'is-open' : ''}`}>
        <button
          type="button"
          className="accordion-trigger"
          aria-expanded={openFiles}
          onClick={() => setOpenFiles((v) => !v)}
        >
          <span className="accordion-icon">
            <FileCode size={14} weight="duotone" />
          </span>
          <span className="accordion-label">改动的文件</span>
          <span className="count-pill">{files.length} 个</span>
          <CaretRight size={13} className={`accordion-caret ${openFiles ? 'rot-90' : ''}`} />
        </button>

        {openFiles && (
          <div className="accordion-body">
            {files.length === 0 ? (
              <div className="drawer-empty">本轮暂无检测到文件改动。</div>
            ) : (
              <div className="file-cards">
                {files.map((file) => (
                  <button
                    key={file.path}
                    type="button"
                    className="file-item-btn"
                    onClick={() => onOpenFile(file.path)}
                    title="点击在 Antigravity 中打开该文件"
                  >
                    <span className={`file-badge status-${file.status}`}>
                      {fileStatusLabels[file.status]}
                    </span>
                    <code className="file-path">{file.path}</code>
                    <span className="file-stats">
                      <span className="stat-add">+{file.additions}</span>
                      <span className="stat-del">-{file.deletions}</span>
                    </span>
                    <ArrowUpRight size={13} className="file-open-icon" />
                  </button>
                ))}
              </div>
            )}

            {round && (
              <div className="nested-diff-wrap">
                <button
                  type="button"
                  className="nested-diff-trigger"
                  aria-expanded={openDiff}
                  onClick={() => setOpenDiff((v) => !v)}
                >
                  <Code size={13} />
                  <span>{openDiff ? '收起代码差异 (Diff)' : '展开查看代码差异 (Diff)'}</span>
                  <CaretRight size={12} className={openDiff ? 'rot-90' : ''} />
                </button>
                {openDiff && (
                  detail ? (
                    <>
                      {detail.diffTruncated && (
                        <div className="drawer-note">改动较大，此处仅预览前一部分差异。</div>
                      )}
                      <DiffCodeView patch={detail.diffPatch} />
                    </>
                  ) : !loadErr ? (
                    <div className="drawer-empty">正在读取代码差异…</div>
                  ) : null
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Drawer 3: Acceptance Criteria & Verification Runs */}
      <div className={`accordion-card ${openReview ? 'is-open' : ''}`}>
        <button
          type="button"
          className="accordion-trigger"
          aria-expanded={openReview}
          onClick={() => setOpenReview((v) => !v)}
        >
          <span className="accordion-icon">
            <CheckSquare size={14} weight="duotone" />
          </span>
          <span className="accordion-label">验收标准与测试</span>
          <span className={`count-pill ${totalChecks > 0 && passedCount === totalChecks ? 'tone-success' : ''}`}>
            通过 {passedCount}/{totalChecks}
          </span>
          <CaretRight size={13} className={`accordion-caret ${openReview ? 'rot-90' : ''}`} />
        </button>

        {openReview && (
          <div className="accordion-body">
            {round?.review?.summary && (
              <div className="review-summary-box">{round.review.summary}</div>
            )}

            {criteria.length > 0 && (
              <div className="check-list">
                {criteria.map((c) => (
                  <div key={c.id} className="check-item">
                    <span
                      className={`check-pill ${
                        c.status === 'passed'
                          ? 'tone-success'
                          : c.status === 'failed'
                            ? 'tone-danger'
                            : 'tone-muted'
                      }`}
                    >
                      {c.status === 'passed' ? '通过' : c.status === 'failed' ? '未通过' : '待验'}
                    </span>
                    <div className="check-body">
                      <div className="check-text">{c.text}</div>
                      {c.note && <div className="check-note">{c.note}</div>}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {runs.length > 0 && (
              <div className="verify-list">
                {runs.map((run) => {
                  const isExp = Boolean(expandedRuns[run.id]);
                  const log = [
                    `耗时 ${(run.durationMs / 1000).toFixed(1)} 秒 · 退出码 ${run.exitCode ?? '未知'}`,
                    run.stdoutTail,
                    run.stderrTail ? `--- stderr ---\n${run.stderrTail}` : '',
                  ]
                    .filter(Boolean)
                    .join('\n');
                  return (
                    <div key={run.id} className="verify-item">
                      <button
                        type="button"
                        className="verify-trigger"
                        onClick={() =>
                          setExpandedRuns((prev) => ({ ...prev, [run.id]: !prev[run.id] }))
                        }
                      >
                        <span className={`check-pill ${run.passed ? 'tone-success' : 'tone-danger'}`}>
                          {run.passed ? '通过' : '失败'}
                        </span>
                        <code className="verify-cmd">{run.command}</code>
                        <span className="verify-dur">{(run.durationMs / 1000).toFixed(1)}s</span>
                        <CaretRight size={12} className={isExp ? 'rot-90' : ''} />
                      </button>
                      {isExp && <pre className="raw-log">{log}</pre>}
                    </div>
                  );
                })}
              </div>
            )}

            {!criteria.length && !runs.length && (
              <div className="drawer-empty">本步骤暂无验收条目或测试记录。</div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function StepCard({
  task,
  autoOpen,
  liveEventCount,
  loadRound,
  onOpenFile,
}: {
  task: TaskRecord;
  autoOpen: boolean;
  liveEventCount?: number;
  loadRound: Props['loadRound'];
  onOpenFile: Props['onOpenFile'];
}) {
  const [autoOpened, setAutoOpened] = useState(autoOpen);
  const [userOpen, setUserOpen] = useState<boolean>();
  const [selectedRoundNum, setSelectedRoundNum] = useState<number>();

  useEffect(() => {
    if (autoOpen) setAutoOpened(true);
  }, [autoOpen]);

  const isOpen = userOpen ?? autoOpened;
  const latestRound = task.rounds.at(-1);
  const activeRound =
    task.rounds.find((r) => r.roundNumber === selectedRoundNum) ?? latestRound;

  const isActive = ['codex_running', 'verifying', 'in_review', 'changes_requested'].includes(
    task.status,
  );

  return (
    <article className={`step-card ${isOpen ? 'is-open' : ''} ${isActive ? 'is-active' : ''}`}>
      <button
        type="button"
        className="step-header"
        aria-expanded={isOpen}
        onClick={() => setUserOpen(!isOpen)}
      >
        <StepStatusBadge status={task.status} />
        <div className="step-text">
          <div className="step-title">
            <span className="step-num">{task.index + 1}.</span>
            <span>{task.title}</span>
          </div>
          <div className="step-summary">{humanizeStepSummary(task)}</div>
        </div>
        <CaretRight size={15} className={`step-caret ${isOpen ? 'rot-90' : ''}`} />
      </button>

      {isOpen && (
        <div className="step-body">
          {task.rounds.length > 1 && (
            <div className="round-switcher" role="tablist" aria-label="切换执行轮次">
              {task.rounds.map((r) => {
                const selected = activeRound?.roundNumber === r.roundNumber;
                return (
                  <button
                    key={r.roundNumber}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className={`round-tab ${selected ? 'is-selected' : ''}`}
                    onClick={() =>
                      setSelectedRoundNum(r.roundNumber === latestRound?.roundNumber ? undefined : r.roundNumber)
                    }
                  >
                    <span>第 {r.roundNumber} 轮</span>
                    <span className="round-tab-state">{roundStatusLabel(r)}</span>
                  </button>
                );
              })}
            </div>
          )}

          <RoundDrawers
            key={activeRound?.roundNumber ?? 0}
            task={task}
            round={activeRound}
            liveEventCount={activeRound === latestRound ? liveEventCount : undefined}
            loadRound={loadRound}
            onOpenFile={onOpenFile}
          />
        </div>
      )}
    </article>
  );
}

export function StepChecklist({ mission, eventCount, loadRound, onOpenFile }: Props) {
  return (
    <section className="steps-section" aria-label="任务步骤清单">
      <div className="section-label-row">
        <span className="section-label">执行步骤</span>
        <span className="section-hint">默认折叠细节，点击任意步骤展开查看</span>
      </div>
      <div className="steps-list">
        {mission.tasks.map((task) => {
          const isActiveMissionTask = task.id === mission.activeTaskId;
          const autoOpen =
            isActiveMissionTask &&
            !['approved', 'queued', 'cancelled'].includes(task.status);
          return (
            <StepCard
              key={task.id}
              task={task}
              autoOpen={autoOpen}
              liveEventCount={isActiveMissionTask ? eventCount : undefined}
              loadRound={loadRound}
              onOpenFile={onOpenFile}
            />
          );
        })}
      </div>
    </section>
  );
}
