import { useCallback, useEffect, useRef, useState } from 'react';
import {
  App as McpApp,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { CaretDown, Check, Clock, Coins, FolderSimple, Sparkle, Trash } from '@phosphor-icons/react';
import { z } from 'zod';
import { DualAgentHeader } from './components/DualAgentHeader';
import { HumanControls } from './components/HumanControls';
import { TaskQueueBar } from './components/TaskQueueBar';
import { getWorkflowLiveStep, WorkflowStage } from './components/WorkflowStage';
import { formatMissionBreakdown, formatMissionMetrics, formatMissionTimestamp, formatReasoningEffort, formatRoundMetrics, resolveProviderDisplayName } from './plainText';
import type { DashboardSnapshot, RoundDetailPayload } from './types';
import { StageDetailPanel } from './components/StageDetailPanel';

function toFileUri(workspacePath: string, relativePath: string): string {
  const base = workspacePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const rel = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const joined = `${base}/${rel}`;
  return (
    (joined.startsWith('/') ? 'file://' : 'file:///') +
    encodeURI(joined).replaceAll('#', '%23').replaceAll('?', '%3F')
  );
}

type DeleteRequest = { missionId: string } | { pruneCompleted: true; workspacePath?: string };
type MissionItem = DashboardSnapshot['missions'][number];

function canDelete(item: MissionItem) {
  return item.status === 'completed' || item.status === 'cancelled';
}

function folderName(path: string) {
  return path.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || path;
}

function MissionMenu({ missions, selected, busy, onSelect, onDelete }: {
  missions: MissionItem[];
  selected?: MissionItem;
  busy: boolean;
  onSelect: (id: string) => void;
  onDelete: (request: DeleteRequest) => void;
}) {
  const [projectOnly, setProjectOnly] = useState(false);
  const [search, setSearch] = useState('');
  const [confirmation, setConfirmation] = useState<string>();
  const workspacePath = projectOnly ? selected?.workspacePath : undefined;
  const query = missions.length > 5 ? search.trim().toLowerCase() : '';
  const filtered = missions.filter((item) =>
    (!projectOnly || item.workspacePath.toLowerCase() === workspacePath?.toLowerCase()) &&
    (!query || item.title.toLowerCase().includes(query) || folderName(item.workspacePath).toLowerCase().includes(query)),
  );
  // The server can prune a workspace or all missions, never a search result.
  const candidates = query ? [] : filtered.filter(canDelete);
  const scope = JSON.stringify([workspacePath, ...candidates.map((item) => item.id)]);
  const confirming = confirmation === scope;

  useEffect(() => {
    if (!confirmation) return;
    const timer = setTimeout(() => setConfirmation(undefined), 3000);
    return () => clearTimeout(timer);
  }, [confirmation]);

  return (
    <div className="mission-menu" role="group" aria-label="任务列表">
      <div className="mission-tools">
        <div className="mission-scope">
          <button type="button" aria-pressed={!projectOnly} onClick={() => { setProjectOnly(false); setConfirmation(undefined); }}>全部</button>
          <button type="button" aria-pressed={projectOnly} disabled={!selected} onClick={() => { setProjectOnly(true); setConfirmation(undefined); }}>当前项目</button>
        </div>
        {missions.length > 5 && <input type="search" aria-label="搜索任务或目录" placeholder="搜索任务或目录"
          value={search} onChange={(event) => { setSearch(event.target.value); setConfirmation(undefined); }} />}
        {candidates.length > 0 && <button type="button" className="mission-prune" disabled={busy}
          data-confirming={confirming} title="清理此范围内已完成和已中止的任务"
          onClick={() => {
            if (!confirming) return setConfirmation(scope);
            setConfirmation(undefined);
            onDelete({ pruneCompleted: true, workspacePath });
          }}>
          {confirming ? `确认清理 ${candidates.length} 条` : '清理已完成'}
        </button>}
      </div>
      {filtered.length === 0 && <div className="mission-empty muted">没有匹配的任务</div>}
      {filtered.map((item) => {
        const current = item.id === selected?.id;
        const statusLabel = item.status === 'completed' ? '已完成' : item.status === 'cancelled' ? '已中止' : item.status === 'needs_human' ? '待确认' : '进行中';
        const stamp = formatMissionTimestamp(item.updatedAt);
        const timePrefix = item.status === 'completed' ? '完成于' : item.status === 'cancelled' ? '中止于' : '更新于';
        return <div className="mission-row" key={item.id}>
          <button type="button" aria-current={current} className={`mission-option ${current ? 'selected' : ''}`}
            disabled={busy} onClick={() => onSelect(item.id)}>
            <span className="mission-option-main"><strong>{item.title}</strong>{current && <Check size={16} weight="bold" aria-hidden="true" />}</span>
            <span className="mission-option-meta">
              <span className={`mission-status ${item.status}`}><i />{statusLabel}</span>
              <span className="mission-steps">{item.completedTasks}/{item.totalTasks} 步</span>
              <span className="mission-folder" title={item.workspacePath}>{folderName(item.workspacePath)}</span>
              {stamp && <time className="mission-time" dateTime={item.updatedAt} title={`${timePrefix} ${stamp.full}`}>{stamp.short}</time>}
            </span>
          </button>
          {canDelete(item) && <button type="button" className="mission-delete" disabled={busy}
            aria-label={`删除任务「${item.title}」`} title="删除任务"
            onClick={(event) => { event.stopPropagation(); setConfirmation(undefined); onDelete({ missionId: item.id }); }}>
            <Trash size={15} aria-hidden="true" />
          </button>}
        </div>;
      })}
    </div>
  );
}

export function App() {
  const appRef = useRef<McpApp | null>(null);
  const reqSeqRef = useRef(0);

  const [connected, setConnected] = useState(false);
  const [canMessageBrain, setCanMessageBrain] = useState(false);
  const [snapshot, setSnapshot] = useState<DashboardSnapshot>();
  const [selectedId, setSelectedId] = useState<string>();
  const [selection, setSelection] = useState<{ missionId: string; taskId: string; round?: number }>();
  const [inspectedStep, setInspectedStep] = useState<number>();
  const [missionMenuOpen, setMissionMenuOpen] = useState(false);
  const missionPickerRef = useRef<HTMLDivElement>(null);
  const [detail, setDetail] = useState<RoundDetailPayload>();
  const [detailError, setDetailError] = useState<string>();
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [syncError, setSyncError] = useState<string>();

  const callTool = useCallback(async (name: string, args: Record<string, unknown>) => {
    const app = appRef.current;
    if (!app) throw new Error('工作台尚未连接');
    const result = await app.callServerTool({ name, arguments: args });
    if (result.isError || !result.structuredContent) {
      const msg = result.content?.find((c) => c.type === 'text');
      throw new Error(msg?.text ?? '服务端未返回有效结果');
    }
    return result.structuredContent;
  }, []);

  const refresh = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    try {
      const data = await callTool('app_get_snapshot', { missionId: selectedId });
      if (seq === reqSeqRef.current) {
        setSnapshot(data as unknown as DashboardSnapshot);
        setSyncError(undefined);
      }
    } catch (err) {
      if (seq === reqSeqRef.current) {
        setSyncError(`状态同步失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }, [callTool, selectedId]);

  useEffect(() => {
    const app = new McpApp({ name: 'Agy-Codex-Studio', version: '1.3.0' }, {});
    appRef.current = app;

    app.ontoolinput = ({ arguments: args }) => {
      if (typeof args?.missionId === 'string') setSelectedId(args.missionId);
    };
    app.ontoolresult = (result) => {
      if (result.structuredContent && 'missions' in result.structuredContent) {
        const data = result.structuredContent as unknown as DashboardSnapshot;
        reqSeqRef.current++;
        setSnapshot(data);
        setSelectedId(data.activeMission?.id);
      }
    };
    app.onhostcontextchanged = (ctx) => {
      if (ctx.theme) applyDocumentTheme(ctx.theme);
      if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    };

    void app
      .connect()
      .then(() => {
        if (appRef.current !== app) return;
        const ctx = app.getHostContext();
        if (ctx?.theme) applyDocumentTheme(ctx.theme);
        if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
        setCanMessageBrain(Boolean(app.getHostCapabilities()?.message));
        setConnected(true);
      })
      .catch((err) => {
        if (appRef.current === app) {
          setSyncError(`无法连接工作台：${err instanceof Error ? err.message : String(err)}`);
        }
      });

    return () => {
      appRef.current = null;
      void app.close();
    };
  }, []);

  const mission = snapshot?.activeMission ?? null;
  const missionId = mission?.id;
  const activeTask = mission?.tasks.find((t) => t.id === mission.activeTaskId) ?? mission?.tasks.at(-1);
  const running = activeTask?.status === 'codex_running' || ['starting', 'running', 'collecting_evidence'].includes(activeTask?.rounds.at(-1)?.codexRun.status ?? '');
  const isLive = mission?.status === 'running' || running || activeTask?.status === 'verifying';
  const currentSelection = selection?.missionId === missionId ? selection : undefined;
  const selectedTask = mission?.tasks.find((t) => t.id === currentSelection?.taskId) ?? activeTask;
  const selectedTaskId = selectedTask?.id;
  const snapshotRound = selectedTask?.rounds.find((r) => r.roundNumber === currentSelection?.round)
    ?? selectedTask?.rounds.at(-1);
  const selectedRoundNum = snapshotRound?.roundNumber;
  const roundDetail = detail && detail.missionId === missionId && detail.taskId === selectedTaskId &&
    detail.roundNumber === selectedRoundNum ? detail : undefined;
  const selectedRound = roundDetail?.round ?? snapshotRound;
  const metrics = formatRoundMetrics(selectedRound);
  const missionMetrics = formatMissionMetrics(mission ?? undefined);
  const totalRounds = mission ? mission.tasks.reduce((sum, task) => sum + task.rounds.length, 0) : 0;
  const missionBreakdown = formatMissionBreakdown(mission ?? undefined);
  const liveStep = getWorkflowLiveStep(mission ?? undefined, selectedTask);
  const activeSummary = snapshot?.missions.find((item) => item.id === selectedId) ??
    snapshot?.missions.find((item) => item.id === missionId);

  useEffect(() => {
    if (!missionMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!missionPickerRef.current?.contains(event.target as Node)) setMissionMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMissionMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [missionMenuOpen]);

  useEffect(() => { setInspectedStep(undefined); }, [missionId, selectedTaskId]);

  const activeProfile =
    snapshot?.profiles.find((p) => p.id === mission?.config.profileId) ??
    snapshot?.profiles.find((p) => p.id === snapshot.defaultProfileId);
  const codexEnv = snapshot?.codexEnv;
  const run = running ? activeTask?.rounds.at(-1)?.codexRun : undefined;
  const providerDisplayName = run?.providerName ?? resolveProviderDisplayName(activeProfile, codexEnv);
  const modelDisplay = run?.model ?? mission?.config.model ?? activeProfile?.model ?? codexEnv?.activeModel ?? '跟随客户端默认';
  const effortDisplay = formatReasoningEffort(
    run?.reasoningEffort ?? mission?.config.reasoningEffort ?? codexEnv?.activeReasoningEffort,
  );
  const environment = [providerDisplayName, modelDisplay, effortDisplay].filter(Boolean).join(' · ');

  const pollTarget = useRef<typeof refresh | null>(null);
  useEffect(() => {
    if (!connected) return;
    const interval = isLive ? 1500 : 10000;
    let timer: ReturnType<typeof setTimeout>;
    let generation = 0;
    function syncVisibility(event?: Event) {
      clearTimeout(timer);
      const current = ++generation;
      if (document.visibilityState === 'hidden') return;
      async function tick() {
        await refresh();
        if (current === generation) timer = setTimeout(tick, interval);
      }
      // A status change only reschedules the next poll. Selection and visibility need fresh data.
      if (event || pollTarget.current !== refresh) {
        pollTarget.current = refresh;
        void tick();
      } else {
        timer = setTimeout(tick, interval);
      }
    }
    document.addEventListener('visibilitychange', syncVisibility);
    syncVisibility();
    return () => {
      document.removeEventListener('visibilitychange', syncVisibility);
      generation++;
      reqSeqRef.current++;
      clearTimeout(timer);
    };
  }, [connected, refresh, isLive]);

  useEffect(() => {
    setDetailError(undefined);
    if (!connected || !missionId || !selectedTaskId || !selectedRoundNum) {
      setDetail(undefined);
      return;
    }
    let cancelled = false;
    const args = { missionId, taskId: selectedTaskId, roundNumber: selectedRoundNum };
    async function loadRound() {
      // The store pages by log line, with up to 400 events per response.
      const events: RoundDetailPayload['events'] = [];
      for (let eventOffset = 0; ; eventOffset += 400) {
        const page = await callTool('app_get_round_detail', { ...args, eventOffset }) as unknown as RoundDetailPayload;
        if (cancelled) return;
        events.push(...page.events);
        if (eventOffset + 400 >= page.totalEvents) {
          setDetail({ ...page, events });
          return;
        }
      }
    }
    void loadRound().catch((err) => {
      if (!cancelled) setDetailError(`轮次同步失败：${err instanceof Error ? err.message : String(err)}`);
    });
    return () => { cancelled = true; };
  }, [connected, callTool, missionId, selectedTaskId, selectedRoundNum, snapshot?.activeRoundEventCount,
    snapshotRound?.evidence.collectedAt, snapshotRound?.review?.reviewedAt, snapshotRound?.codexRun.finishedAt, reload]);

  async function runAction(fn: () => Promise<unknown>): Promise<boolean> {
    setBusy(true);
    setError(undefined);
    try {
      await fn();
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      await refresh();
      setBusy(false);
    }
  }

  async function deleteMissions(request: DeleteRequest) {
    setBusy(true);
    setError(undefined);
    try {
      const result = await callTool('app_delete_mission', request);
      const next = result.snapshot as DashboardSnapshot;
      const keepSelected = next.missions.some((item) => item.id === missionId);
      reqSeqRef.current++;
      // Deletion returns the latest mission even when a different one was selected.
      if (keepSelected && next.activeMission?.id !== missionId) {
        setSnapshot((prev) => prev && { ...prev, missions: next.missions });
        setSelectedId(missionId);
      } else {
        setSnapshot(next);
        setSelectedId(next.activeMission?.id);
      }
      if (!keepSelected) {
        setSelection(undefined);
        setInspectedStep(undefined);
      }
      if (!next.missions.length) setMissionMenuOpen(false);
      setSyncError(undefined);
    } catch (err) {
      setError(`删除任务失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  }

  async function handleOpenFile(relativePath: string) {
    const app = appRef.current;
    if (!app || !mission) return;
    try {
      const res = await app.request(
        {
          method: 'com.google.antigravity/toggle-aux-pane',
          params: { tabType: 'fileView', uri: toFileUri(mission.workspacePath, relativePath) },
        } as unknown as Parameters<typeof app.request>[0],
        z.object({ isError: z.boolean().optional() }).passthrough(),
      );
      if (res.isError) {
        await callTool('app_open_workspace', { missionId: mission.id, relativePath });
      }
      setError(undefined);
    } catch {
      try {
        await callTool('app_open_workspace', { missionId: mission.id, relativePath });
        setError(undefined);
      } catch (fallbackErr) {
        setError(`无法打开文件：${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)}`);
      }
    }
  }

  async function handleOpenWorkspace() {
    if (!missionId) return;
    try {
      await callTool('app_open_workspace', { missionId });
      setError(undefined);
    } catch (err) {
      setError(`无法打开项目目录：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const stopCodex = () => runAction(() => callTool('app_cancel_codex', {
    missionId,
    taskId: activeTask?.id,
    reason: '用户从工作台中止执行',
  }));

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand-group">
          <div className="brand-mark" aria-hidden="true"><Sparkle size={16} weight="fill" /></div>
          <span className="brand-title">Agy-Codex-Studio</span>
          {snapshot && snapshot.missions.length > 0 && (
            <div className="mission-picker" ref={missionPickerRef}>
              <button type="button" className="mission-trigger" aria-label="切换任务"
                aria-expanded={missionMenuOpen} disabled={busy} onClick={() => setMissionMenuOpen((open) => !open)}>
                <span className={`dot mission-live-dot ${activeSummary?.status ?? ''} ${activeSummary?.status === 'running' ? 'pulse' : ''}`} />
                <span className="mission-trigger-title" title={activeSummary?.title}>{activeSummary?.title ?? '选择任务'}</span>
                <span className="mission-trigger-count">{activeSummary ? `${activeSummary.completedTasks}/${activeSummary.totalTasks}` : ''}</span>
                <CaretDown className={missionMenuOpen ? 'mission-caret open' : 'mission-caret'} size={14} weight="bold" />
              </button>
              {missionMenuOpen && <MissionMenu missions={snapshot.missions} selected={activeSummary} busy={busy}
                onDelete={deleteMissions} onSelect={(id) => {
                  setSelectedId(id);
                  setSelection(undefined);
                  setInspectedStep(undefined);
                  setError(undefined);
                  setMissionMenuOpen(false);
                }} />}
            </div>
          )}
        </div>
        <div className="topbar-meta">
          <span
            className="pill environment"
            title={`自动跟随本机 Codex 客户端：${environment}。如需覆盖模型或推理强度，请直接在对话中说明。`}
          >
            <span className={`dot env-dot ${running ? 'pulse' : ''}`} />
            <span className="env-provider">{providerDisplayName}</span>
            <span className="env-sep" aria-hidden="true">·</span>
            <span className="env-model">{modelDisplay}</span>
            {effortDisplay && (
              <>
                <span className="env-sep" aria-hidden="true">·</span>
                <span className="env-effort">{effortDisplay}</span>
              </>
            )}
          </span>
          <button type="button" className="btn topbar-refresh-btn" disabled={!connected || busy}
            onClick={() => { void refresh(); setReload((n) => n + 1); }}>
            刷新
          </button>
        </div>
      </header>

      {(error || syncError || detailError) && (
        <div className="error-strip" role="alert">{error ?? syncError ?? detailError}</div>
      )}

      {mission && <div className="project-context">
        <button
          type="button"
          className="project-path"
          onClick={() => void handleOpenWorkspace()}
          title={`点击在文件管理器中打开项目目录：${mission.workspacePath}`}
        >
          <FolderSimple size={14} weight="regular" aria-hidden="true" />
          <span>{mission.workspacePath}</span>
        </button>
        <span
          className="project-metrics"
          title={[metrics, missionMetrics, missionBreakdown].filter(Boolean).join('\n')}
        >
          {(metrics ?? missionMetrics)?.split(' · ').map((part, index) => (
            <span key={index}>
              {part.includes('耗时') ? <Clock size={13} aria-hidden="true" /> : <Coins size={13} aria-hidden="true" />}
              {part}
            </span>
          ))}
          {metrics && missionMetrics && totalRounds > 1 && (
            <span className="project-metrics-total">总计 · {missionMetrics}</span>
          )}
        </span>
      </div>}

      <main className="main-scroll" key={missionId}>
        {!mission ? (
          <div className="empty-state">
            <WorkflowStage />
            <strong>{snapshot ? '欢迎使用 Agy-Codex-Studio' : '正在连接工作台…'}</strong>
            {snapshot && <span>在对话中描述开发需求，即可在这里跟踪任务、查看改动和验收结果。</span>}
          </div>
        ) : (
          <>
            <DualAgentHeader
              mission={mission}
              activeTask={activeTask}
              providerName={providerDisplayName}
              model={modelDisplay}
              effort={effortDisplay}
              onStopCodex={stopCodex}
              stopping={busy}
            />

            <div className="linked-flow">
              <TaskQueueBar
                tasks={mission.tasks}
                selectedTaskId={selectedTaskId}
                maxRounds={mission.config.maxRoundsPerTask}
                onSelectTask={(taskId) => { setSelection({ missionId: mission.id, taskId }); setInspectedStep(undefined); }}
              />
              <WorkflowStage mission={mission} activeTask={selectedTask} inspectedStep={inspectedStep}
                onSelectStep={setInspectedStep} />
              {selectedTask && <StageDetailPanel task={selectedTask} round={selectedRound}
                detail={roundDetail} step={inspectedStep ?? liveStep} liveStep={liveStep}
                onFollow={() => setInspectedStep(undefined)}
                onSelectRound={(round) => setSelection({ missionId: mission.id, taskId: selectedTask.id, round })}
                onOpenFile={handleOpenFile} />}
            </div>
          </>
        )}
      </main>

      {mission && activeTask && (
        <HumanControls
          key={`${mission.id}-${activeTask.id}`}
          task={activeTask}
          maxRounds={mission.config.maxRoundsPerTask}
          profiles={snapshot?.profiles}
          currentProfileId={activeProfile?.id}
          onStopCodex={stopCodex}
          busy={busy}
          canMessageBrain={canMessageBrain}
          onAction={(action, note, profileId) =>
            runAction(async () => {
              if (action === 'message') {
                const text = note
                  ? `[关于「${activeTask.title}」的补充要求] ${note}`
                  : `请查看「${mission.title}」的进度并继续推进。`;
                const res = await appRef.current!.sendMessage({
                  role: 'user',
                  content: [{ type: 'text', text }],
                });
                if (res.isError) throw new Error('未能把消息发送给反重力');
                return;
              }
              const args = { missionId, taskId: activeTask.id, note: note || undefined };
              await callTool('app_human_action', {
                ...args,
                action,
                extraRounds: action === 'extend_rounds' ? 2 : undefined,
                profileId: action === 'retry_round' ? profileId : undefined,
              });
              if (action === 'extend_rounds') {
                await callTool('app_human_action', { ...args, action: 'add_note_rework' });
              }
              if (action === 'retry_round') {
                setSelection(undefined);
                setInspectedStep(undefined);
              }
            })
          }
        />
      )}
    </div>
  );
}
