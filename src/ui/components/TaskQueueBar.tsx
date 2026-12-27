import React from 'react';
import type { TaskRecord, TaskStatus } from '../types';

interface Props {
  tasks: TaskRecord[];
  selectedTaskId?: string;
  maxRounds: number;
  onSelectTask: (taskId: string) => void;
}

const STATUS_BADGE: Record<TaskStatus, { text: string; tone: string }> = {
  queued: { text: '排队中', tone: '' },
  codex_running: { text: 'Codex 运行中', tone: 'success' },
  verifying: { text: '采证中', tone: 'info' },
  in_review: { text: '待主脑审查', tone: 'warning' },
  changes_requested: { text: '打回返工', tone: 'warning' },
  approved: { text: '已通过', tone: 'success' },
  blocked_max_rounds: { text: '熔断', tone: 'danger' },
  failed: { text: '失败', tone: 'danger' },
  cancelled: { text: '已中止', tone: '' },
};

export const TaskQueueBar: React.FC<Props> = ({
  tasks,
  selectedTaskId,
  maxRounds,
  onSelectTask,
}) => {
  return (
    <div className="panel">
      <div className="panel-header">
        <span>串行子任务队列</span>
        <span className="muted">
          {tasks.filter((t) => t.status === 'approved').length}/{tasks.length}
        </span>
      </div>
      <div className="task-list">
        {tasks.map((task) => {
          const badge = STATUS_BADGE[task.status] ?? { text: task.status, tone: '' };
          const selected = task.id === selectedTaskId;
          return (
            <button
              key={task.id}
              type="button"
              className={`task-item ${selected ? 'selected' : ''}`}
              onClick={() => onSelectTask(task.id)}
            >
              <div className="task-item-top">
                <span className="task-title">
                  #{task.index + 1} {task.title}
                </span>
                <span className={`pill ${badge.tone}`}>
                  {task.status === 'codex_running' && <span className="dot pulse" />}
                  {badge.text}
                </span>
              </div>
              <div className="task-meta">
                <span>轮次 {task.currentRound}/{maxRounds}</span>
                <span>标准 {task.acceptanceCriteria.filter((c) => c.status === 'passed').length}/{task.acceptanceCriteria.length}</span>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
};
