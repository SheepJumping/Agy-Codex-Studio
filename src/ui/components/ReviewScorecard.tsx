import React from 'react';
import type { AcceptanceCriterion, RoundRecord } from '../types';

interface Props {
  criteria: AcceptanceCriterion[];
  round?: RoundRecord;
}

export const ReviewScorecard: React.FC<Props> = ({ criteria, round }) => {
  const review = round?.review;
  const verifications = round?.evidence.verificationRuns ?? [];
  const report = round?.codexRun.structuredReport;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {/* Acceptance Criteria */}
      <div>
        <div style={{ fontWeight: 600, marginBottom: 6 }}>验收标准 Checklist</div>
        {criteria.length === 0 ? (
          <div className="muted">未配置显式验收条目。</div>
        ) : (
          <div className="criteria-list">
            {criteria.map((c) => {
              const roundResult = review?.criteriaResults.find((cr) => cr.id === c.id);
              const status = roundResult
                ? roundResult.passed
                  ? 'passed'
                  : 'failed'
                : c.status;
              const note = roundResult?.note ?? c.note;
              const tone = status === 'passed' ? 'success' : status === 'failed' ? 'danger' : '';
              const label = status === 'passed' ? 'PASS' : status === 'failed' ? 'FAIL' : 'PENDING';
              return (
                <div key={c.id} className="criterion-row">
                  <span className={`pill ${tone}`}>{label}</span>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontWeight: 550 }}>
                      <span className="muted" style={{ marginRight: 6 }}>{c.id}</span>
                      {c.text}
                    </div>
                    {note && <div className="muted" style={{ marginTop: 2 }}>{note}</div>}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Brain Review Verdict & Issues */}
      <div>
        <div style={{ fontWeight: 600, marginBottom: 6 }}>Antigravity 主脑审查结论</div>
        {!review ? (
          <div className="muted">本轮尚未提交主脑审查结论。</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div className="criterion-row">
              <span
                className={`pill ${
                  review.verdict === 'approved'
                    ? 'success'
                    : review.verdict === 'escalate_to_human'
                      ? 'danger'
                      : 'warning'
                }`}
              >
                {review.verdict === 'approved'
                  ? '验收通过'
                  : review.verdict === 'escalate_to_human'
                    ? '升级人工'
                    : '打回返工'}
              </span>
              <div style={{ flex: 1 }}>{review.summary}</div>
            </div>

            {review.issues.length > 0 && (
              <div className="issue-list">
                {review.issues.map((iss) => (
                  <div key={iss.id} className={`issue-card ${iss.severity}`}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                      <span style={{ fontWeight: 650 }}>
                        [{iss.severity.toUpperCase()}] {iss.title}
                      </span>
                      {iss.file && (
                        <span className="muted" style={{ fontFamily: 'var(--font-mono)' }}>
                          {iss.file}{iss.line ? `:${iss.line}` : ''}
                        </span>
                      )}
                    </div>
                    <div style={{ color: 'var(--text-secondary)', fontSize: 12 }}>{iss.description}</div>
                    <div style={{ fontSize: 12 }}>
                      <strong>修复要求：</strong>
                      {iss.requiredFix}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Independent Verification Commands */}
      <div>
        <div style={{ fontWeight: 600, marginBottom: 6 }}>独立校验命令结果 ({verifications.length})</div>
        {verifications.length === 0 ? (
          <div className="muted">本轮未执行独立校验命令。</div>
        ) : (
          <div className="issue-list">
            {verifications.map((v) => (
              <div key={v.id} className="event-card">
                <div className="event-top">
                  <span style={{ fontFamily: 'var(--font-mono)', fontSize: 12, fontWeight: 600 }}>
                    $ {v.command}
                  </span>
                  <span className={`pill ${v.passed ? 'success' : 'danger'}`}>
                    {v.passed ? 'PASS' : `EXIT ${v.exitCode ?? '?'}`} · {(v.durationMs / 1000).toFixed(1)}s
                  </span>
                </div>
                {(v.stdoutTail || v.stderrTail) && (
                  <pre className="code-pre">
                    {[v.stdoutTail, v.stderrTail].filter(Boolean).join('\n--- stderr ---\n')}
                  </pre>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Codex Self-Report */}
      {report && (
        <div>
          <div style={{ fontWeight: 600, marginBottom: 6 }}>Codex 交付自述报告</div>
          <div className="event-card">
            <div style={{ fontSize: 12 }}>{report.summary}</div>
            {report.risks_or_blockers && report.risks_or_blockers.length > 0 && (
              <div className="muted" style={{ marginTop: 4 }}>
                风险/阻塞：{report.risks_or_blockers.join('；')}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
