import React, { useMemo, useState } from 'react';
import type { TimelineActor, TimelineEvent } from '../types';

interface Props {
  events: TimelineEvent[];
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export const ActivityStream: React.FC<Props> = ({ events }) => {
  const [filter, setFilter] = useState<'all' | TimelineActor>('all');
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});

  const filtered = useMemo(() => {
    const list = filter === 'all' ? events : events.filter((e) => e.actor === filter);
    return [...list].reverse();
  }, [events, filter]);

  const toggleExpand = (id: string, expanded: boolean) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !expanded }));
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div className="filter-row">
        {(['all', 'brain', 'codex', 'verifier', 'human'] as const).map((actor) => (
          <button
            key={actor}
            type="button"
            className={`chip-btn ${filter === actor ? 'active' : ''}`}
            aria-pressed={filter === actor}
            onClick={() => setFilter(actor)}
          >
            {actor === 'all'
              ? `全部 (${events.length})`
              : actor === 'brain'
                ? '主脑 Brain'
                : actor === 'codex'
                  ? 'Codex'
                  : actor === 'verifier'
                    ? '校验器'
                    : '人工'}
          </button>
        ))}
      </div>

      {filtered.length === 0 ? (
        <div className="muted" style={{ padding: '16px 4px' }}>
          {events.length ? '当前筛选条件下没有记录。' : '暂无活动记录。派发任务后将自动更新。'}
        </div>
      ) : (
        <div className="event-list">
          {filtered.map((evt) => {
            const hasDetail = Boolean(evt.detail && evt.detail.trim().length > 0);
            const isExpanded = expandedIds[evt.id] ?? (evt.kind === 'review' || evt.kind === 'error');
            return (
              <div key={evt.id} className="event-card">
                <div className="event-top">
                  <div className="event-left">
                    <span className={`actor-badge ${evt.actor}`}>{evt.actor}</span>
                    <span className="event-title" title={evt.title}>
                      {evt.title}
                    </span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    {hasDetail && (
                      <button
                        type="button"
                        className="chip-btn"
                        aria-expanded={isExpanded}
                        onClick={() => toggleExpand(evt.id, isExpanded)}
                      >
                        {isExpanded ? '收起' : '详情'}
                      </button>
                    )}
                    <span className="event-time">{formatTime(evt.ts)}</span>
                  </div>
                </div>
                {hasDetail && isExpanded && <pre className="code-pre">{evt.detail}</pre>}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
