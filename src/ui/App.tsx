import { useCallback, useEffect, useRef, useState } from 'react';
import {
  App as McpApp,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import {
  CaretDown,
  Check,
  Cpu,
  PlugsConnected,
  Sparkle,
} from '@phosphor-icons/react';
import { z } from 'zod';
import { HeroStatusCard } from './components/HeroStatusCard';
import { HumanControls } from './components/HumanControls';
import { StepChecklist } from './components/StepChecklist';
import { formatReasoningEffort, resolveProviderDisplayName } from './plainText';
import type { DashboardSnapshot, RoundDetailPayload } from './types';

function toFileUri(workspacePath: string, relativePath: string): string {
  const base = workspacePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const rel = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const joined = `${base}/${rel}`;
  return (
    (joined.startsWith('/') ? 'file://' : 'file:///') +
    encodeURI(joined).replaceAll('#', '%23').replaceAll('?', '%3F')
  );
}

export function App() {
  const appRef = useRef<McpApp | null>(null);
  const reqSeqRef = useRef(0);
  const missionMenuRef = useRef<HTMLDivElement>(null);

  const [connected, setConnected] = useState(false);
  const [canMessageBrain, setCanMessageBrain] = useState(false);
  const [snapshot, setSnapshot] = useState<DashboardSnapshot>();
  const [selectedId, setSelectedId] = useState<string>();
  const [missionMenuOpen, setMissionMenuOpen] = useState(false);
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
    const app = new McpApp({ name: 'Agy-Codex-Studio', version: '0.2.0' }, {});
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

  useEffect(() => {
    if (!missionMenuOpen) return;
    const onPointer = (e: PointerEvent) => {
      if (!missionMenuRef.current?.contains(e.target as Node)) setMissionMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMissionMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [missionMenuOpen]);

  const mission = snapshot?.activeMission ?? null;
  const missionId = mission?.id;
  const activeTask = mission?.tasks.find((t) => t.id === mission.activeTaskId);
  const isLive = activeTask?.status === 'codex_running' || activeTask?.status === 'verifying';
  const activeProfile =
    snapshot?.profiles.find((p) => p.id === mission?.config.profileId) ??
    snapshot?.profiles.find((p) => p.id === snapshot.defaultProfileId);
  const codexEnv = snapshot?.codexEnv;
  const activeModel = mission?.config.model ?? activeProfile?.model;
  const activeEffort = mission?.config.reasoningEffort ?? codexEnv?.activeReasoningEffort;
  const providerDisplayName = resolveProviderDisplayName(activeProfile, codexEnv);
  const modelDisplay = activeModel || codexEnv?.activeModel || '跟随客户端默认';
  const effortDisplay = formatReasoningEffort(activeEffort);

  useEffect(() => {
    if (!connected) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    async function tick() {
      await refresh();
      if (!cancelled) timer = setTimeout(tick, isLive ? 1200 : 3500);
    }
    void tick();
    return () => {
      cancelled = true;
      reqSeqRef.current++;
      clearTimeout(timer);
    };
  }, [connected, refresh, isLive]);

  const loadRound = useCallback(
    async (taskId: string, roundNumber: number, eventOffset: number) => {
      const data = await callTool('app_get_round_detail', {
        missionId,
        taskId,
        roundNumber,
        eventOffset,
      });
      return data as unknown as RoundDetailPayload;
    },
    [callTool, missionId],
  );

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

  function invokeTool(name: string, args: Record<string, unknown>): Promise<boolean> {
    return runAction(() => callTool(name, args));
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
      if (res.isError) throw new Error(relativePath);
      setError(undefined);
    } catch (err) {
      setError(`无法打开文件：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return (
    <div className="workbench">
      <header className="topbar">
        <div className="topbar-left">
          <div className="brand-badge" aria-hidden="true">
            <Sparkle size={13} weight="fill" />
          </div>
          <span className="brand-name">Agy-Codex-Studio</span>

          {snapshot && snapshot.missions.length > 0 && (
            <div ref={missionMenuRef} className="popover-anchor mission-picker">
              <button
                type="button"
                className={`mission-trigger ${missionMenuOpen ? 'is-open' : ''}`}
                disabled={busy}
                aria-expanded={missionMenuOpen}
                onClick={() => setMissionMenuOpen((v) => !v)}
                title={mission?.title}
              >
                <span className="mission-trigger-text">{mission?.title ?? '选择任务'}</span>
                <CaretDown size={11} className="chip-caret" />
              </button>

              {missionMenuOpen && (
                <div className="floating-menu mission-menu" role="listbox" aria-label="切换任务">
                  <div className="menu-header">
                    <span className="menu-title">任务列表</span>
                    <span className="count-pill">{snapshot.missions.length}</span>
                  </div>
                  <div className="menu-list">
                    {snapshot.missions.map((m) => {
                      const selected = m.id === missionId;
                      return (
                        <button
                          key={m.id}
                          type="button"
                          className={`menu-option ${selected ? 'is-selected' : ''}`}
                          onClick={() => {
                            setSelectedId(m.id);
                            setMissionMenuOpen(false);
                            setError(undefined);
                          }}
                        >
                          <div className="option-text">
                            <span className="option-name">{m.title}</span>
                            <span className="option-desc">
                              已完成 {m.completedTasks}/{m.totalTasks} 步 ·{' '}
                              {m.status === 'completed'
                                ? '已完成'
                                : m.status === 'needs_human'
                                  ? '待确认'
                                  : '进行中'}
                            </span>
                          </div>
                          {selected && <Check size={14} weight="bold" className="option-check" />}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="topbar-right">
          <div
            className="env-readonly-pill"
            title={`自动跟随本机 Codex 客户端：${providerDisplayName} · ${modelDisplay}${effortDisplay ? ` · ${effortDisplay}` : ''}（如需更换模型或强度，直接在对话里说明即可）`}
          >
            <span className={`env-live-dot ${isLive ? 'is-live' : ''}`} />
            <span className="env-pill-provider">{providerDisplayName}</span>
            <span className="env-pill-sep">·</span>
            <span className="env-pill-model">{modelDisplay}</span>
            {effortDisplay && (
              <>
                <span className="env-pill-sep">·</span>
                <span className="env-pill-effort">{effortDisplay}</span>
              </>
            )}
          </div>
        </div>
      </header>

      {(error || syncError) && (
        <div className="error-strip" role="alert">
          {error ?? syncError}
        </div>
      )}

      <main className="canvas" key={missionId ?? 'empty'}>
        <div className="canvas-column">
          {mission && snapshot ? (
            <>
              <HeroStatusCard
                mission={mission}
                task={activeTask}
                providerName={providerDisplayName}
                modelDisplay={modelDisplay}
                effortDisplay={effortDisplay}
                canMessageBrain={canMessageBrain}
                busy={busy}
                onStop={() =>
                  void invokeTool('app_cancel_codex', {
                    missionId,
                    taskId: activeTask?.id,
                    reason: '用户从工作台中止执行',
                  })
                }
                onDecision={(action) => {
                  if (!activeTask) return;
                  void runAction(async () => {
                    if (action === 'message') {
                      const text = `请接手处理「${activeTask.title}」当前遇到的阻塞并继续推进。`;
                      const res = await appRef.current!.sendMessage({
                        role: 'user',
                        content: [{ type: 'text', text }],
                      });
                      if (res.isError) throw new Error('未能把消息发送给反重力');
                      return;
                    }
                    const args = { missionId, taskId: activeTask.id };
                    await callTool('app_human_action', {
                      ...args,
                      action,
                      extraRounds: action === 'extend_rounds' ? 2 : undefined,
                    });
                    if (action === 'extend_rounds') {
                      await callTool('app_human_action', { ...args, action: 'add_note_rework' });
                    }
                  });
                }}
              />
              <StepChecklist
                mission={mission}
                eventCount={snapshot.activeRoundEventCount}
                loadRound={loadRound}
                onOpenFile={handleOpenFile}
              />
            </>
          ) : (
            <section className="empty-editorial">
              <div className="empty-orb" aria-hidden="true">
                <Sparkle size={22} weight="duotone" />
              </div>
              <h1>{snapshot ? '反重力主脑 × Codex 执行台已就绪' : '正在连接工作台…'}</h1>
              {snapshot && (
                <>
                  <p>
                    在对话中描述你想完成的功能或修复，反重力会拆解清晰步骤、派给 Codex 编码并逐项验收；所有过程都会在这里一目了然呈现。
                  </p>
                  <div className="empty-env-pills">
                    <span className="empty-pill">
                      <PlugsConnected size={13} />
                      当前服务商：{providerDisplayName}
                    </span>
                    <span className="empty-pill">
                      <Cpu size={13} />
                      当前模型：{modelDisplay}
                      {effortDisplay ? ` · ${effortDisplay}` : ''}
                    </span>
                  </div>
                  <p className="empty-tip">
                    自动兼容中转站与官方直连，默认跟随客户端模型；如需指定模型，直接在对话里说明即可。
                  </p>
                </>
              )}
            </section>
          )}
        </div>
      </main>

      {mission && activeTask && (
        <HumanControls
          key={activeTask.id}
          task={activeTask}
          busy={busy}
          canMessageBrain={canMessageBrain}
          onAction={(action, note) =>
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
              await callTool('app_human_action', {
                missionId,
                taskId: activeTask.id,
                action,
                note: note || undefined,
              });
            })
          }
        />
      )}
    </div>
  );
}
