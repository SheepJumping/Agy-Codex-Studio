import React, { useEffect, useRef } from 'react';
import { ArrowRight, Check, Warning } from '@phosphor-icons/react';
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
  const selectedNode = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const node = selectedNode.current?.parentElement;
    const list = node?.closest('ol');
    if (node && list && list.scrollWidth > list.clientWidth) {
      list.scrollLeft = node.offsetLeft - (list.clientWidth - node.offsetWidth) / 2;
    }
  }, [selectedTaskId]);

  return (
    <div className="panel">
      <div className="panel-header">
        <span>任务流程</span>
        <span className="muted">
          已通过 {tasks.filter((t) => t.status === 'approved').length}/{tasks.length}
        </span>
      </div>
      <ol className="task-list">
        {tasks.map((task, index) => {
          const takenOver = task.status === 'approved' && Boolean(task.rounds.at(-1)?.review?.takenOverByBrain);
          const badge = takenOver ? { text: '主脑接管', tone: 'success' } : STATUS_BADGE[task.status];
          const selected = task.id === selectedTaskId;
          const approved = task.status === 'approved';
          const stopped = ['blocked_max_rounds', 'failed', 'cancelled'].includes(task.status);
          const active = !approved && !stopped && task.status !== 'queued';
          const incoming = tasks[index - 1]?.status === 'approved';
          const passed = task.acceptanceCriteria.filter((c) => c.status === 'passed').length;
          const total = task.acceptanceCriteria.length;
          return (
            <li key={task.id}>
              {index > 0 && <span className={`task-link ${incoming && active ? 'flowing' : incoming && approved ? 'passed' : ''}`} aria-hidden="true"><ArrowRight size={14} weight="bold" /></span>}
              <button
                ref={selected ? selectedNode : undefined}
                type="button"
                className={`task-item ${selected ? 'selected' : ''}`}
                aria-pressed={selected}
                onClick={() => onSelectTask(task.id)}
              >
                <span className={`task-node ${approved ? 'passed' : stopped ? 'stopped' : active ? 'running' : ''}`} aria-hidden="true">
                  {approved ? <Check size={16} weight="bold" /> : stopped ? <Warning size={16} weight="fill" /> : task.index + 1}
                </span>
                <span className="task-item-top">
                  <span className="task-title" title={task.title}>#{task.index + 1} {task.title}</span>
                  <span className={`pill ${badge.tone}`}>{badge.text}</span>
                </span>
                <span className="task-meta">
                  <span>R{task.currentRound}/{maxRounds}</span>
                  <span className="task-meter" aria-hidden="true">
                    <span style={{ transform: `scaleX(${total ? passed / total : 0})` }} />
                  </span>
                  <span>验收 {passed}/{total}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </div>
  );
};
