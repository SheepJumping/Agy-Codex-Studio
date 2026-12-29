import { useState } from 'react';
import type { TaskRecord } from '../types';

interface Props {
  task: TaskRecord;
  maxRounds: number;
  busy: boolean;
  canMessageBrain: boolean;
  onStopCodex: () => void;
  onAction: (
    action: 'extend_rounds' | 'force_approve' | 'add_note_rework' | 'message',
    note: string,
  ) => Promise<boolean>;
}

export function HumanControls({ task, maxRounds, busy, canMessageBrain, onStopCodex, onAction }: Props) {
  const [note, setNote] = useState('');
  const latestRun = task.rounds.at(-1)?.codexRun;
  const isRunning = task.status === 'codex_running' || latestRun?.status === 'starting' || latestRun?.status === 'running' || latestRun?.status === 'collecting_evidence';
  const isBlocked = task.status === 'blocked_max_rounds';
  const canEdit = !isRunning && task.status !== 'verifying';

  async function trigger(action: Parameters<Props['onAction']>[0]) {
    if (await onAction(action, note.trim())) setNote('');
  }

  return (
    <footer className="human-bar">
      {isBlocked && (
        <div className="pill danger">
          已达 {task.currentRound}/{maxRounds} 轮上限，请选择人工处置
        </div>
      )}
      <div className="human-row">
        <span className="muted" title={task.title}>当前任务 #{task.index + 1}</span>
        {(canMessageBrain || canEdit) && (
          <input
            className="note-input"
            type="text"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            aria-label="人工指导意见"
            placeholder={canEdit ? '输入指导意见或补充要求…' : '输入给主脑的指令…'}
            disabled={busy}
          />
        )}
        {isRunning && (
          <button type="button" className="btn danger" onClick={onStopCodex} disabled={busy}>
            中止 Codex
          </button>
        )}
        {canEdit && (
          <>
            {isBlocked && (
              <button type="button" className="btn primary" onClick={() => trigger('extend_rounds')} disabled={busy}>
                +2 轮继续
              </button>
            )}
            <button type="button" className="btn warning" disabled={busy || !note.trim()}
              onClick={() => trigger('add_note_rework')}>
              派回 Codex 修改
            </button>
            {task.status !== 'approved' && (
              <button type="button" className="btn success" onClick={() => trigger('force_approve')} disabled={busy}>
                人工强制通过
              </button>
            )}
          </>
        )}
        {canMessageBrain && (
          <button type="button" className="btn" onClick={() => trigger('message')} disabled={busy}>
            发给主脑
          </button>
        )}
      </div>
    </footer>
  );
}
