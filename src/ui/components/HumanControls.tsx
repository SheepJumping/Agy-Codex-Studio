import { useState } from 'react';
import { classifyRunError, resolveProviderDisplayName } from '../plainText';
import type { CodexConnectionProfile, TaskRecord } from '../types';

interface Props {
  task: TaskRecord;
  maxRounds: number;
  busy: boolean;
  canMessageBrain: boolean;
  profiles?: CodexConnectionProfile[];
  currentProfileId?: string;
  onStopCodex: () => void;
  onAction: (
    action: 'extend_rounds' | 'force_approve' | 'add_note_rework' | 'retry_round' | 'message',
    note: string,
    profileId?: string,
  ) => Promise<boolean>;
}

export function HumanControls({
  task,
  maxRounds,
  busy,
  canMessageBrain,
  profiles = [],
  currentProfileId,
  onStopCodex,
  onAction,
}: Props) {
  const [note, setNote] = useState('');
  const latestRun = task.rounds.at(-1)?.codexRun;
  const isRunning = task.status === 'codex_running' || latestRun?.status === 'starting' || latestRun?.status === 'running' || latestRun?.status === 'collecting_evidence';
  const isBlocked = task.status === 'blocked_max_rounds';
  const canEdit = !isRunning && task.status !== 'verifying';
  const canRetry = task.status !== 'approved' && (task.status === 'failed' || task.status === 'cancelled' ||
    latestRun?.status === 'interrupted' || latestRun?.status === 'failed' || latestRun?.status === 'cancelled');

  const activeProfileId = latestRun?.profileId ?? currentProfileId;
  const currentType = profiles.find((p) => p.id === activeProfileId)?.providerType ?? latestRun?.providerType;
  const backupProfiles = profiles
    .filter((p) => p.id !== activeProfileId)
    .sort((a, b) => Number(a.providerType === currentType) - Number(b.providerType === currentType));
  const [selectedBackupId, setSelectedBackupId] = useState<string>('');
  const backupId = backupProfiles.some((p) => p.id === selectedBackupId)
    ? selectedBackupId
    : backupProfiles[0]?.id;
  const selectedBackup = backupProfiles.find((p) => p.id === backupId);
  const channelError = classifyRunError(latestRun?.error)?.isChannelError ?? false;

  async function trigger(action: Parameters<Props['onAction']>[0], profileId?: string) {
    if (await onAction(action, note.trim(), profileId)) setNote('');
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
            {canRetry && (
              <button type="button" className={channelError && selectedBackup ? 'btn' : 'btn primary'} onClick={() => trigger('retry_round')} disabled={busy}>
                重试本轮
              </button>
            )}
            {canRetry && selectedBackup && (
              <span className="channel-switch-group">
                {backupProfiles.length > 1 && (
                  <select
                    className="channel-select"
                    aria-label="选择备用通道"
                    value={backupId}
                    onChange={(e) => setSelectedBackupId(e.target.value)}
                    disabled={busy}
                  >
                    {backupProfiles.map((p) => (
                      <option key={p.id} value={p.id}>
                        {resolveProviderDisplayName(p)}（{p.name}）
                      </option>
                    ))}
                  </select>
                )}
                <button
                  type="button"
                  className={channelError ? 'btn primary' : 'btn'}
                  title={`切换到备用通道「${selectedBackup.name}」并重新执行本轮`}
                  onClick={() => trigger('retry_round', selectedBackup.id)}
                  disabled={busy}
                >
                  {backupProfiles.length === 1
                    ? `切「${resolveProviderDisplayName(selectedBackup)}」重试`
                    : '切通道重试'}
                </button>
              </span>
            )}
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
