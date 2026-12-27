import { useState } from 'react';
import { ArrowClockwise, PaperPlaneTilt } from '@phosphor-icons/react';
import type { TaskRecord } from '../types';

interface Props {
  task: TaskRecord;
  busy: boolean;
  canMessageBrain: boolean;
  onAction: (action: 'add_note_rework' | 'message', note: string) => Promise<boolean>;
}

export function HumanControls({ task, busy, canMessageBrain, onAction }: Props) {
  const [note, setNote] = useState('');
  const isRunning = task.status === 'codex_running' || task.status === 'verifying';

  async function trigger(action: Parameters<Props['onAction']>[0]) {
    if (await onAction(action, note.trim())) {
      setNote('');
    }
  }

  if (isRunning && !canMessageBrain) return null;

  return (
    <footer className="composer-dock">
      <div className="composer-inner">
        <form
          className="composer-box"
          onSubmit={(e) => {
            e.preventDefault();
            if (!note.trim()) return;
            void trigger(isRunning ? 'message' : 'add_note_rework');
          }}
        >
          <input
            type="text"
            className="composer-input"
            disabled={busy}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            aria-label="补充要求或给反重力的指令"
            placeholder={
              isRunning
                ? '想补充说明？输入后直接发给反重力主脑…'
                : '输入补充要求，可派回 Codex 修改或发给反重力…'
            }
          />
          <div className="composer-btns">
            {!isRunning && (
              <button
                type="submit"
                className="btn-solid sm"
                disabled={busy || !note.trim()}
                title="把你的补充意见直接派回给 Codex 修改"
              >
                <ArrowClockwise size={13} />
                <span>派回 Codex</span>
              </button>
            )}
            {canMessageBrain && (
              <button
                type="button"
                className="btn-ghost sm"
                disabled={busy}
                onClick={() => void trigger('message')}
                title="把消息发送到当前对话里的反重力主脑"
              >
                <PaperPlaneTilt size={13} />
                <span>发给反重力</span>
              </button>
            )}
          </div>
        </form>
      </div>
    </footer>
  );
}
