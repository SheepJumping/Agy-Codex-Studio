import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  App as McpApp,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import { ActivityStream } from './components/ActivityStream';
import { DualAgentHeader } from './components/DualAgentHeader';
import { FilesDiffPanel } from './components/FilesDiffPanel';
import { HumanControls } from './components/HumanControls';
import { ProfileModal } from './components/ProfileModal';
import { ReviewScorecard } from './components/ReviewScorecard';
import { TaskQueueBar } from './components/TaskQueueBar';
import type { CodexConnectionProfile, DashboardSnapshot, RoundDetailPayload } from './types';

function toFileUri(workspacePath: string, relativePath: string): string {
  const normalizedBase = workspacePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const normalizedRel = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const joined = `${normalizedBase}/${normalizedRel}`;
  return joined.startsWith('/') ? `file://${joined}` : `file:///${joined}`;
}

export const App: React.FC = () => {
  const appRef = useRef<McpApp | null>(null);
  const pollingInFlightRef = useRef(false);

  const [connected, setConnected] = useState(false);
  const [canMessageBrain, setCanMessageBrain] = useState(false);
  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(null);
  const [selectedMissionId, setSelectedMissionId] = useState<string | undefined>(undefined);
  const [selectedTaskId, setSelectedTaskId] = useState<string | undefined>(undefined);
  const [selectedRoundNum, setSelectedRoundNum] = useState<number | undefined>(undefined);
  const [activeTab, setActiveTab] = useState<'activity' | 'diff' | 'review'>('activity');
  const [roundDetail, setRoundDetail] = useState<RoundDetailPayload | null>(null);
  const [busyAction, setBusyAction] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [showProfilesModal, setShowProfilesModal] = useState(false);

  const fetchSnapshot = useCallback(async (missionId?: string) => {
    const app = appRef.current;
    if (!app || pollingInFlightRef.current) return;
    pollingInFlightRef.current = true;
    try {
      const res = await app.callServerTool({
        name: 'app_get_snapshot',
        arguments: missionId ? { missionId } : {},
      });
      if (res.structuredContent) {
        setSnapshot(res.structuredContent as unknown as DashboardSnapshot);
      }
      setBannerError(null);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      pollingInFlightRef.current = false;
    }
  }, []);

  const fetchRoundDetail = useCallback(
    async (missionId: string, taskId: string, roundNumber: number) => {
      const app = appRef.current;
      if (!app) return;
      try {
        const res = await app.callServerTool({
          name: 'app_get_round_detail',
          arguments: { missionId, taskId, roundNumber },
        });
        if (res.structuredContent) {
          setRoundDetail(res.structuredContent as unknown as RoundDetailPayload);
        }
      } catch {
        // Non-fatal; snapshot still renders
      }
    },
    [],
  );

  // Initialize MCP App SDK connection once
  useEffect(() => {
    const app = new McpApp({ name: 'Agy-Codex-Studio', version: '0.1.0' }, {});
    appRef.current = app;

    app.ontoolinput = ({ arguments: args }) => {
      if (args && typeof args.missionId === 'string') {
        setSelectedMissionId(args.missionId);
      }
    };

    app.ontoolresult = (result) => {
      if (result.structuredContent && 'missions' in result.structuredContent) {
        const snap = result.structuredContent as unknown as DashboardSnapshot;
        setSnapshot(snap);
        if (snap.activeMission) {
          setSelectedMissionId(snap.activeMission.id);
        }
      }
    };

    app.onhostcontextchanged = (ctx) => {
      if (ctx.theme) applyDocumentTheme(ctx.theme);
      if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    };

    let cancelled = false;
    app
      .connect()
      .then(() => {
        if (cancelled) return;
        const ctx = app.getHostContext();
        if (ctx?.theme) applyDocumentTheme(ctx.theme);
        if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

        const caps = app.getHostCapabilities();
        setCanMessageBrain(Boolean(caps?.message));
        setConnected(true);
        void fetchSnapshot();
      })
      .catch((err) => {
        if (!cancelled) {
          setBannerError(`MCP App handshake failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [fetchSnapshot]);

  const activeMission = snapshot?.activeMission ?? null;

  const selectedTask = useMemo(() => {
    if (!activeMission) return undefined;
    return (
      activeMission.tasks.find((t) => t.id === selectedTaskId) ??
      activeMission.tasks.find((t) => t.id === activeMission.activeTaskId) ??
      activeMission.tasks[0]
    );
  }, [activeMission, selectedTaskId]);

  const effectiveRoundNumber = useMemo(() => {
    if (!selectedTask || selectedTask.rounds.length === 0) return undefined;
    if (
      selectedRoundNum &&
      selectedTask.rounds.some((r) => r.roundNumber === selectedRoundNum)
    ) {
      return selectedRoundNum;
    }
    return selectedTask.rounds[selectedTask.rounds.length - 1].roundNumber;
  }, [selectedTask, selectedRoundNum]);

  const selectedRound = useMemo(() => {
    if (!selectedTask || !effectiveRoundNumber) return undefined;
    return selectedTask.rounds.find((r) => r.roundNumber === effectiveRoundNumber);
  }, [selectedTask, effectiveRoundNumber]);

  const isCodexActive = Boolean(
    activeMission?.tasks.some((t) => t.status === 'codex_running' || t.status === 'verifying'),
  );

  // Adaptive live polling
  useEffect(() => {
    if (!connected) return;
    const intervalMs = isCodexActive ? 1200 : 3500;
    const id = setInterval(() => {
      void fetchSnapshot(selectedMissionId);
    }, intervalMs);
    return () => clearInterval(id);
  }, [connected, isCodexActive, selectedMissionId, fetchSnapshot]);

  // Fetch full round detail whenever selected task/round changes or snapshot updates
  useEffect(() => {
    if (!connected || !activeMission || !selectedTask || !effectiveRoundNumber) {
      setRoundDetail(null);
      return;
    }
    void fetchRoundDetail(activeMission.id, selectedTask.id, effectiveRoundNumber);
  }, [
    connected,
    activeMission?.id,
    activeMission?.updatedAt,
    snapshot?.activeRoundEventCount,
    selectedTask?.id,
    effectiveRoundNumber,
    fetchRoundDetail,
  ]);

  const handleOpenFile = async (relativePath: string) => {
    const app = appRef.current;
    if (!app || !activeMission) return;
    const uri = toFileUri(activeMission.workspacePath, relativePath);
    try {
      await app.request(
        {
          method: 'com.google.antigravity/toggle-aux-pane',
          params: { tabType: 'fileView', uri },
        } as unknown as Parameters<typeof app.request>[0],
        z.object({ isError: z.boolean().optional() }).passthrough(),
      );
    } catch {
      // Ignore on surfaces without aux-pane fileView support
    }
  };

  const handleStopCodex = async () => {
    const app = appRef.current;
    if (!app || !activeMission || !selectedTask) return;
    setBusyAction(true);
    try {
      await app.callServerTool({
        name: 'app_cancel_codex',
        arguments: {
          missionId: activeMission.id,
          taskId: selectedTask.id,
          reason: 'Stopped from AGY × Codex dashboard',
        },
      });
      await fetchSnapshot(activeMission.id);
    } finally {
      setBusyAction(false);
    }
  };

  const runHumanAction = async (
    action: 'extend_rounds' | 'force_approve' | 'add_note_rework',
    note: string,
  ) => {
    const app = appRef.current;
    if (!app || !activeMission || !selectedTask) return;
    setBusyAction(true);
    try {
      await app.callServerTool({
        name: 'app_human_action',
        arguments: {
          missionId: activeMission.id,
          taskId: selectedTask.id,
          action,
          note: note || undefined,
          extraRounds: action === 'extend_rounds' ? 2 : undefined,
        },
      });
      await fetchSnapshot(activeMission.id);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleNotifyBrain = async (text: string) => {
    const app = appRef.current;
    if (!app || !canMessageBrain) return;
    setBusyAction(true);
    try {
      await app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text }],
      });
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleSetDefaultProfile = async (profileId: string) => {
    const app = appRef.current;
    if (!app) return;
    setBusyAction(true);
    try {
      await app.callServerTool({
        name: 'app_set_default_profile',
        arguments: { profileId },
      });
      await fetchSnapshot(selectedMissionId);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleApplyMissionProfile = async (profileId: string) => {
    const app = appRef.current;
    if (!app || !activeMission) return;
    setBusyAction(true);
    try {
      await app.callServerTool({
        name: 'app_set_mission_profile',
        arguments: { missionId: activeMission.id, profileId },
      });
      await fetchSnapshot(activeMission.id);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleSaveProfile = async (
    profile: Omit<CodexConnectionProfile, 'id'> & { id?: string; setAsDefault?: boolean },
  ) => {
    const app = appRef.current;
    if (!app) return;
    setBusyAction(true);
    try {
      await app.callServerTool({
        name: 'app_save_profile',
        arguments: profile as Record<string, unknown>,
      });
      await fetchSnapshot(selectedMissionId);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleDeleteProfile = async (profileId: string) => {
    const app = appRef.current;
    if (!app) return;
    setBusyAction(true);
    try {
      await app.callServerTool({
        name: 'app_delete_profile',
        arguments: { profileId },
      });
      await fetchSnapshot(selectedMissionId);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const profiles = snapshot?.profiles ?? [];
  const defaultProfileId = snapshot?.defaultProfileId ?? 'relay-compat';
  const effectiveProfileId = activeMission?.config.profileId ?? defaultProfileId;
  const effectiveProfile = profiles.find((p) => p.id === effectiveProfileId) ?? profiles[0];

  const eventsToDisplay =
    roundDetail &&
    roundDetail.taskId === selectedTask?.id &&
    roundDetail.roundNumber === effectiveRoundNumber
      ? roundDetail.events
      : snapshot?.recentEvents ?? [];

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand-group">
          <div className="brand-mark">ACS</div>
          <span className="brand-title">Agy-Codex-Studio</span>
          {snapshot && snapshot.missions.length > 0 && (
            <select
              className="mission-select"
              value={activeMission?.id ?? ''}
              onChange={(e) => {
                const nextId = e.target.value;
                setSelectedMissionId(nextId);
                setSelectedTaskId(undefined);
                setSelectedRoundNum(undefined);
                void fetchSnapshot(nextId);
              }}
            >
              {snapshot.missions.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.title} ({m.completedTasks}/{m.totalTasks})
                </option>
              ))}
            </select>
          )}
        </div>

        <div className="topbar-meta">
          <button
            type="button"
            className={`btn ${effectiveProfile?.providerType === 'official' ? 'primary' : 'warning'}`}
            style={{ padding: '3px 8px', fontSize: 11 }}
            onClick={() => setShowProfilesModal(true)}
            title="切换或配置 Codex 通道（中转站 / 官方账号）"
          >
            通道: {effectiveProfile?.name ?? effectiveProfileId}
          </button>
          <span className={`pill ${isCodexActive ? 'success' : ''}`}>
            <span className={`dot ${isCodexActive ? 'pulse' : ''}`} />
            {isCodexActive ? '实时监控中' : connected ? '已连接' : '连接中…'}
          </span>
          <button
            type="button"
            className="btn"
            style={{ padding: '3px 8px', fontSize: 11 }}
            onClick={() => void fetchSnapshot(selectedMissionId)}
          >
            刷新
          </button>
        </div>
      </header>

      {bannerError && (
        <div
          style={{
            padding: '6px 14px',
            background: 'var(--bg-danger)',
            color: 'var(--text-danger)',
            fontSize: 12,
          }}
        >
          {bannerError}
        </div>
      )}

      <main className="main-scroll">
        {!activeMission ? (
          <div className="empty-state">
            <div style={{ fontSize: 15, fontWeight: 650, color: 'var(--text-primary)' }}>
              欢迎使用 Agy-Codex-Studio
            </div>
            <div style={{ maxWidth: 440 }}>
              在对话里告诉 Antigravity 你的开发需求（例如“用 Agy-Codex-Studio 协同完成 XXX”），反重力主脑会自动拆解子任务、派发给 Codex 执行、独立检查 Diff 与测试，并在这里实时直播全过程。
            </div>
          </div>
        ) : (
          <>
            <DualAgentHeader
              mission={activeMission}
              activeTask={selectedTask}
              activeProfileName={effectiveProfile?.name}
              activeProviderType={effectiveProfile?.providerType}
              onStopCodex={handleStopCodex}
              stopping={busyAction}
            />

            <div className="workspace-layout">
              <TaskQueueBar
                tasks={activeMission.tasks}
                selectedTaskId={selectedTask?.id}
                maxRounds={activeMission.config.maxRoundsPerTask}
                onSelectTask={(tid) => {
                  setSelectedTaskId(tid);
                  setSelectedRoundNum(undefined);
                }}
              />

              <section className="panel">
                <div className="panel-header">
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {selectedTask
                      ? `#${selectedTask.index + 1} ${selectedTask.title}`
                      : '任务详情'}
                  </span>
                  <span className="muted" style={{ fontFamily: 'var(--font-mono)' }}>
                    {activeMission.workspacePath}
                  </span>
                </div>

                {selectedTask && (
                  <>
                    <div className="round-bar">
                      <div className="round-pills">
                        <span className="muted">执行轮次:</span>
                        {selectedTask.rounds.length === 0 ? (
                          <span className="muted">尚未派发</span>
                        ) : (
                          selectedTask.rounds.map((r) => {
                            const icon =
                              r.review?.verdict === 'approved'
                                ? '✓'
                                : r.review?.verdict === 'changes_requested'
                                  ? '↺'
                                  : r.codexRun.status === 'running'
                                    ? '●'
                                    : '';
                            return (
                              <button
                                key={r.roundNumber}
                                type="button"
                                className={`round-btn ${r.roundNumber === effectiveRoundNumber ? 'active' : ''}`}
                                onClick={() => setSelectedRoundNum(r.roundNumber)}
                              >
                                R{r.roundNumber} {icon} ({r.mode === 'resume' ? '返工' : '首轮'})
                              </button>
                            );
                          })
                        )}
                      </div>
                      {selectedRound?.codexRun.tokenUsage?.totalTokens ? (
                        <span className="muted" style={{ fontFamily: 'var(--font-mono)' }}>
                          Tokens: {selectedRound.codexRun.tokenUsage.totalTokens.toLocaleString()}
                        </span>
                      ) : null}
                    </div>

                    <div className="tab-strip">
                      <button
                        type="button"
                        className={`tab-btn ${activeTab === 'activity' ? 'active' : ''}`}
                        onClick={() => setActiveTab('activity')}
                      >
                        实时动态 ({eventsToDisplay.length})
                      </button>
                      <button
                        type="button"
                        className={`tab-btn ${activeTab === 'diff' ? 'active' : ''}`}
                        onClick={() => setActiveTab('diff')}
                      >
                        改动与 Diff ({selectedRound?.evidence.filesChanged.length ?? 0})
                      </button>
                      <button
                        type="button"
                        className={`tab-btn ${activeTab === 'review' ? 'active' : ''}`}
                        onClick={() => setActiveTab('review')}
                      >
                        验收与审查 ({selectedRound?.review?.issues.length ?? 0})
                      </button>
                    </div>

                    <div className="panel-body">
                      {activeTab === 'activity' && <ActivityStream events={eventsToDisplay} />}

                      {activeTab === 'diff' && (
                        <FilesDiffPanel
                          workspacePath={activeMission.workspacePath}
                          filesChanged={selectedRound?.evidence.filesChanged ?? []}
                          diffStat={selectedRound?.evidence.diffStat ?? ''}
                          diffPatch={roundDetail?.diffPatch ?? ''}
                          diffTruncated={roundDetail?.diffTruncated ?? false}
                          onOpenFile={handleOpenFile}
                        />
                      )}

                      {activeTab === 'review' && (
                        <ReviewScorecard
                          criteria={selectedTask.acceptanceCriteria}
                          round={selectedRound}
                        />
                      )}
                    </div>
                  </>
                )}
              </section>
            </div>
          </>
        )}
      </main>

      {activeMission && (
        <HumanControls
          mission={activeMission}
          task={selectedTask}
          canMessageBrain={canMessageBrain}
          busy={busyAction}
          onStopCodex={handleStopCodex}
          onExtendRounds={(note) => void runHumanAction('extend_rounds', note)}
          onForceApprove={(note) => void runHumanAction('force_approve', note)}
          onManualRework={(note) => void runHumanAction('add_note_rework', note)}
          onNotifyBrain={(msg) => void handleNotifyBrain(msg)}
        />
      )}

      {showProfilesModal && (
        <ProfileModal
          profiles={profiles}
          defaultProfileId={defaultProfileId}
          activeMissionId={activeMission?.id}
          activeMissionProfileId={activeMission?.config.profileId}
          busy={busyAction}
          onClose={() => setShowProfilesModal(false)}
          onSetDefault={handleSetDefaultProfile}
          onApplyToMission={handleApplyMissionProfile}
          onSaveProfile={handleSaveProfile}
          onDeleteProfile={handleDeleteProfile}
        />
      )}
    </div>
  );
};
