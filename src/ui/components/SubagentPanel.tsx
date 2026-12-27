import type { CodexSubagentActivity, CodexSubagentState } from '../types';

const STATUS_LABELS: Record<CodexSubagentState['status'], string> = {
  spawning: '启动中',
  running: '干活中',
  completed: '已完成',
  failed: '执行失败',
  closed: '已关闭',
};

const ACTIVITY_LABELS: Record<CodexSubagentActivity['kind'], string> = {
  command: '命令',
  file_edit: '改文件',
  reasoning: '思考',
  message: '回复',
  status: '状态',
  error: '异常',
};

function formatActivityTime(value: string): string {
  const time = Date.parse(value);
  return Number.isNaN(time) ? value : new Date(time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function SubagentPanel({
  subagents,
  onSelectAgent,
  compact = false,
  expandAgentId,
}: {
  subagents: CodexSubagentState[];
  onSelectAgent?: (id: string) => void;
  compact?: boolean;
  expandAgentId?: string;
}) {
  if (subagents.length === 0) return null;
  if (compact) return <div className="subagent-list compact">{subagents.map((agent) => <button type="button" className={`subagent-mini-chip status-${agent.status}`} key={agent.id} onClick={() => onSelectAgent?.(agent.id)}><span className={`subagent-status-dot${agent.status === 'running' || agent.status === 'spawning' ? ' pulse' : ''}`} aria-hidden="true" />{agent.name}<span>{STATUS_LABELS[agent.status]}</span></button>)}</div>;

  return (
    <div className="subagent-list">
      {subagents.map((agent, index) => {
        const active = agent.status === 'running' || agent.status === 'spawning';
        const activities = [...agent.recentActivities].sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
        return (
          <details
            className={`subagent-card status-${agent.status}`}
            key={agent.id}
            open={agent.id === expandAgentId ? true : active || (subagents.length <= 2 && index === 0) || undefined}
          >
            <summary>
              <span className={`subagent-status-dot${active ? ' pulse' : ''}`} aria-hidden="true" />
              <span className="subagent-card-heading">
                <span className="subagent-name-row">
                  <strong>{agent.name}</strong>
                  {agent.role && <span className="subagent-role">{agent.role}</span>}
                  {agent.model && <code className="subagent-model">{agent.model}</code>}
                </span>
                <span className="subagent-current-activity">{agent.currentActivity}</span>
              </span>
              <span className={`subagent-status-label${active ? ' active' : ''}`}>{STATUS_LABELS[agent.status]}</span>
              <span className="subagent-counts"><span>命令 {agent.commandCount}</span><span>改文件 {agent.fileEditCount}</span></span>
              {agent.rolloutTracked && <span className="subagent-l2-badge">L2 实时追踪</span>}
            </summary>
            <div className="subagent-card-body">
              {agent.prompt && <section className="subagent-text-block"><h4>派发任务</h4><p>{agent.prompt}</p></section>}
              {agent.resultSummary && <section className="subagent-text-block result"><h4>交卷结论</h4><p>{agent.resultSummary}</p></section>}
              <section className="subagent-activity-block">
                <h4>内部操作流 <span>{activities.length}</span></h4>
                {activities.length ? <ol>{activities.map((activity) => (
                  <li key={activity.id}>
                    <span className={`subagent-kind kind-${activity.kind}`}>{ACTIVITY_LABELS[activity.kind]}</span>
                    <div className="subagent-activity-content">
                      <div className="subagent-activity-title"><strong>{activity.title}</strong><time>{formatActivityTime(activity.ts)}</time></div>
                      {activity.detail && <details className="subagent-raw-detail"><summary>查看详情</summary><pre className="code-pre">{activity.detail}</pre></details>}
                    </div>
                  </li>
                ))}</ol> : <p className="muted">暂无线程操作记录。</p>}
              </section>
            </div>
          </details>
        );
      })}
    </div>
  );
}
