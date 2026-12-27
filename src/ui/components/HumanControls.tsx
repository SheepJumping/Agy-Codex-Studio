import React, { useState } from 'react';
import type { MissionRecord, TaskRecord } from '../types';

interface Props {
  mission: MissionRecord;
  task?: TaskRecord;
  canMessageBrain: boolean;
  busy: boolean;
  onStopCodex: () => void;
  onExtendRounds: (note: string) => void;
  onForceApprove: (note: string) => void;
  onManualRework: (note: string) => void;
  onNotifyBrain: (message: string) => void;
}

export const HumanControls: React.FC<Props> = ({
  mission,
  task,
  canMessageBrain,
  busy,
  onStopCodex,
  onExtendRounds,
  onForceApprove,
  onManualRework,
  onNotifyBrain,
}) => {
  const [note, setNote] = useState('');
  if (!task) return null;

  const isRunning = task.status === 'codex_running';
  const isBlocked = task.status === 'blocked_max_rounds';

  const submitAndClear = (fn: (val: string) => void) => {
    fn(note.trim());
    setNote('');
  };

  return (
    <div className="human-bar">
      {isBlocked && (
        <div className="pill danger" style={{ alignSelf: 'flex-start' }}>
          熔断保护触发：已达 {task.currentRound}/{mission.config.maxRoundsPerTask} 轮上限，请选择人工处置
        </div>
      )}

      <div className="human-row">
        <input
          className="note-input"
          type="text"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="输入人工指导意见、补充约束或给主脑的指令…"
          disabled={busy}
        />

        {isRunning ? (
          <button
            type="button"
            className="btn danger"
            onClick={onStopCodex}
            disabled={busy}
          >
            中止 Codex
          </button>
        ) : (
          <>
            {isBlocked && (
              <button
                type="button"
                className="btn primary"
                onClick={() => submitAndClear(onExtendRounds)}
                disabled={busy}
              >
                +2 轮继续
              </button>
            )}

            <button
              type="button"
              className="btn warning"
              onClick={() => submitAndClear(onManualRework)}
              disabled={busy || !note.trim()}
              title="将上述人工意见直接派回给 Codex 返工"
            >
              派回 Codex 修改
            </button>

            {task.status !== 'approved' && (
              <button
                type="button"
                className="btn success"
                onClick={() => submitAndClear(onForceApprove)}
                disabled={busy}
              >
                人工强制通过
              </button>
            )}
          </>
        )}

        {canMessageBrain && (
          <button
            type="button"
            className="btn"
            onClick={() => {
              const text = note.trim()
                ? `[来自 AGY × Codex 面板针对任务 "${task.title}" 的人工指示] ${note.trim()}`
                : `请查看 AGY × Codex 任务 "${mission.title}" 当前状态并继续推进。`;
              onNotifyBrain(text);
              setNote('');
            }}
            disabled={busy}
          >
            发给主脑
          </button>
        )}
      </div>
    </div>
  );
};
