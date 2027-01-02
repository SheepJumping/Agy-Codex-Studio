import React from 'react';
import type { FileChangeStat } from '../types';

interface Props {
  filesChanged: FileChangeStat[];
  thisRoundFiles?: string[];
  priorUnchangedCount?: number;
  diffStat?: string;
  diffPatch?: string;
  diffTruncated?: boolean;
  onOpenFile: (relativePath: string) => void;
}

export const FilesDiffPanel: React.FC<Props> = ({
  filesChanged,
  thisRoundFiles,
  priorUnchangedCount,
  diffStat,
  diffPatch,
  diffTruncated,
  onOpenFile,
}) => {
  const diffLines = diffPatch ? diffPatch.split(/\r?\n/) : [];
  const hasPriorSplit = Boolean(thisRoundFiles && priorUnchangedCount && priorUnchangedCount > 0);
  const thisRoundSet = hasPriorSplit ? new Set(thisRoundFiles) : undefined;
  const currentFiles = thisRoundSet ? filesChanged.filter((file) => thisRoundSet.has(file.path)) : filesChanged;
  const priorFiles = thisRoundSet ? filesChanged.filter((file) => !thisRoundSet.has(file.path)) : [];

  const renderFileRow = (file: FileChangeStat) => (
    <button
      key={file.path}
      type="button"
      className="file-row"
      onClick={() => onOpenFile(file.path)}
      title="点击在 Antigravity 侧边栏打开文件"
    >
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        <span className="pill" style={{ marginRight: 6, fontSize: 10, padding: '0px 5px' }}>
          {file.status}
        </span>
        {file.path}
      </span>
      <span style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
        <span className="diff-add">+{file.additions}</span>
        <span className="diff-del">-{file.deletions}</span>
      </span>
    </button>
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div className="muted">{diffStat || '本轮尚未采集到 Git 变更。'}</div>

      {hasPriorSplit && (
        <div className="diff-section-label">本轮改动文件（{currentFiles.length}）</div>
      )}

      {currentFiles.length > 0 ? (
        <div className="file-list">
          {currentFiles.map(renderFileRow)}
        </div>
      ) : hasPriorSplit ? (
        <div className="muted">本轮未新增工作区文件改动。</div>
      ) : null}

      {priorFiles.length > 0 && (
        <details className="prior-files-group">
          <summary>前置任务未改动脏文件（{priorFiles.length} 个，已从本轮 Diff 过滤）</summary>
          <div className="file-list">{priorFiles.map(renderFileRow)}</div>
        </details>
      )}

      {diffLines.length > 0 ? (
        <div>
          <div className="muted" style={{ marginBottom: 4 }}>
            Unified Diff {diffTruncated ? '（已截断展示）' : ''}
          </div>
          <div className="diff-viewer">
            {diffLines.map((line, i) => {
              let cls = 'diff-line-ctx';
              if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff --git') || line.startsWith('@@')) {
                cls = 'diff-line-hunk';
              } else if (line.startsWith('+')) {
                cls = 'diff-line-add';
              } else if (line.startsWith('-')) {
                cls = 'diff-line-del';
              }
              return (
                <span key={i} className={cls}>
                  {line || ' '}
                </span>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="muted" style={{ padding: '12px 4px' }}>
          暂无 Diff 内容。Codex 完成一轮执行后会自动抓取真实工作区 Diff。
        </div>
      )}
    </div>
  );
};
