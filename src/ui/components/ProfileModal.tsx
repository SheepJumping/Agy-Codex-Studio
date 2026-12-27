import React, { useState } from 'react';
import type { CodexConnectionProfile, CodexProviderType, ReworkStrategy } from '../types';

interface Props {
  profiles: CodexConnectionProfile[];
  defaultProfileId: string;
  activeMissionId?: string;
  activeMissionProfileId?: string;
  busy: boolean;
  onClose: () => void;
  onSetDefault: (profileId: string) => Promise<void>;
  onApplyToMission: (profileId: string) => Promise<void>;
  onSaveProfile: (
    profile: Omit<CodexConnectionProfile, 'id'> & { id?: string; setAsDefault?: boolean },
  ) => Promise<void>;
  onDeleteProfile: (profileId: string) => Promise<void>;
}

const PROVIDER_LABELS: Record<CodexProviderType, string> = {
  relay: '中转站 Relay',
  official: '官方 Official',
  inherit: '本机默认',
};

export const ProfileModal: React.FC<Props> = ({
  profiles,
  defaultProfileId,
  activeMissionId,
  activeMissionProfileId,
  busy,
  onClose,
  onSetDefault,
  onApplyToMission,
  onSaveProfile,
  onDeleteProfile,
}) => {
  const [editing, setEditing] = useState<CodexConnectionProfile | null>(null);
  const [creating, setCreating] = useState(false);

  const [name, setName] = useState('');
  const [providerType, setProviderType] = useState<CodexProviderType>('relay');
  const [description, setDescription] = useState('');
  const [codexCliProfile, setCodexCliProfile] = useState('');
  const [codexHome, setCodexHome] = useState('');
  const [model, setModel] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKeyEnv, setApiKeyEnv] = useState('');
  const [useOutputSchema, setUseOutputSchema] = useState(false);
  const [reworkStrategy, setReworkStrategy] = useState<ReworkStrategy>('auto_resume');
  const [setAsDefault, setSetAsDefault] = useState(false);

  const openEditor = (p: CodexConnectionProfile | null) => {
    if (p) {
      setEditing(p);
      setCreating(false);
      setName(p.name);
      setProviderType(p.providerType);
      setDescription(p.description ?? '');
      setCodexCliProfile(p.codexCliProfile ?? '');
      setCodexHome(p.codexHome ?? '');
      setModel(p.model ?? '');
      setBaseUrl(p.baseUrl ?? '');
      setApiKeyEnv(p.apiKeyEnv ?? '');
      setUseOutputSchema(p.useOutputSchema);
      setReworkStrategy(p.reworkStrategy);
      setSetAsDefault(p.id === defaultProfileId);
    } else {
      setEditing(null);
      setCreating(true);
      setName('');
      setProviderType('relay');
      setDescription('');
      setCodexCliProfile('');
      setCodexHome('');
      setModel('');
      setBaseUrl('');
      setApiKeyEnv('');
      setUseOutputSchema(false);
      setReworkStrategy('auto_resume');
      setSetAsDefault(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    await onSaveProfile({
      id: editing?.id,
      name: name.trim(),
      providerType,
      description: description.trim() || undefined,
      codexCliProfile: codexCliProfile.trim() || undefined,
      codexHome: codexHome.trim() || undefined,
      model: model.trim() || undefined,
      baseUrl: baseUrl.trim() || undefined,
      apiKeyEnv: apiKeyEnv.trim() || undefined,
      useOutputSchema,
      reworkStrategy,
      setAsDefault,
    });
    setEditing(null);
    setCreating(false);
  };

  const showForm = creating || Boolean(editing);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div>
            <div style={{ fontWeight: 650, fontSize: 13.5 }}>Codex 连接通道配置（中转站 / 官方）</div>
            <div className="muted">同时支持第三方中转站与 OpenAI 官方账号，支持独立 CODEX_HOME 隔离与兼容降级</div>
          </div>
          <button type="button" className="btn" onClick={onClose}>
            关闭
          </button>
        </div>

        <div className="modal-body">
          {!showForm ? (
            <>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span className="muted">点击“设为默认”切换新任务的默认通道，也可单独绑定当前任务。</span>
                <button type="button" className="btn primary" onClick={() => openEditor(null)} disabled={busy}>
                  + 新建通道
                </button>
              </div>

              <div className="profile-list">
                {profiles.map((p) => {
                  const isDefault = p.id === defaultProfileId;
                  const isMissionCurrent = p.id === activeMissionProfileId;
                  return (
                    <div key={p.id} className={`profile-card ${isDefault ? 'is-default' : ''}`}>
                      <div className="agent-card-top">
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <strong style={{ fontSize: 12.5 }}>{p.name}</strong>
                          <span className={`pill ${p.providerType === 'official' ? 'info' : p.providerType === 'relay' ? 'warning' : ''}`}>
                            {PROVIDER_LABELS[p.providerType]}
                          </span>
                          {isDefault && <span className="pill success">全局默认</span>}
                          {isMissionCurrent && <span className="pill info">当前任务使用</span>}
                        </div>
                        <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                          {!isDefault && (
                            <button
                              type="button"
                              className="btn primary"
                              style={{ padding: '2px 7px', fontSize: 11 }}
                              disabled={busy}
                              onClick={() => void onSetDefault(p.id)}
                            >
                              设为默认
                            </button>
                          )}
                          {activeMissionId && !isMissionCurrent && (
                            <button
                              type="button"
                              className="btn"
                              style={{ padding: '2px 7px', fontSize: 11 }}
                              disabled={busy}
                              onClick={() => void onApplyToMission(p.id)}
                            >
                              用于当前任务
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn"
                            style={{ padding: '2px 7px', fontSize: 11 }}
                            disabled={busy}
                            onClick={() => openEditor(p)}
                          >
                            编辑
                          </button>
                          {!p.builtIn && (
                            <button
                              type="button"
                              className="btn danger"
                              style={{ padding: '2px 7px', fontSize: 11 }}
                              disabled={busy}
                              onClick={() => void onDeleteProfile(p.id)}
                            >
                              删除
                            </button>
                          )}
                        </div>
                      </div>

                      {p.description && <div className="agent-message">{p.description}</div>}

                      <div className="agent-submeta">
                        <span>schema: {p.useOutputSchema ? 'on' : 'off (中转兼容)'}</span>
                        <span>返工: {p.reworkStrategy === 'always_fresh' ? '每次新会话' : 'Resume+自动降级'}</span>
                        {p.model && <span>model: {p.model}</span>}
                        {p.codexCliProfile && <span>-p {p.codexCliProfile}</span>}
                        {p.codexHome && <span>CODEX_HOME: {p.codexHome}</span>}
                        {p.baseUrl && <span>baseUrl: {p.baseUrl}</span>}
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="hint-box">
                <strong>双账号零冲突小贴士：</strong>
                后续购买官方账号后，可在“官方账号模式”里填写独立目录（例如 <code>~/.codex-official</code>，支持自动展开用户主目录），并在终端执行一次{' '}
                <code>set CODEX_HOME=%USERPROFILE%\.codex-official &amp;&amp; codex login</code>，即可与现有的中转站 <code>~/.codex</code> 彻底隔离、随时在面板一键切换。
              </div>
            </>
          ) : (
            <form className="profile-form" onSubmit={(e) => void handleSubmit(e)}>
              <div className="form-grid">
                <label className="form-field">
                  <span>通道名称 *</span>
                  <input
                    className="note-input"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="例如：主力中转站 / 官方 Plus"
                    required
                  />
                </label>

                <label className="form-field">
                  <span>通道类型</span>
                  <select
                    className="mission-select"
                    style={{ maxWidth: 'none', width: '100%', padding: '6px 8px' }}
                    value={providerType}
                    onChange={(e) => {
                      const next = e.target.value as CodexProviderType;
                      setProviderType(next);
                      if (creating) {
                        setUseOutputSchema(next !== 'relay');
                      }
                    }}
                  >
                    <option value="relay">中转站服务 (Relay)</option>
                    <option value="official">官方购买登录 (Official)</option>
                    <option value="inherit">本机默认配置 (Local)</option>
                  </select>
                </label>

                <label className="form-field">
                  <span>模型覆盖（可选）</span>
                  <input
                    className="note-input"
                    value={model}
                    onChange={(e) => setModel(e.target.value)}
                    placeholder="留空则使用 Codex 默认模型"
                  />
                </label>

                <label className="form-field">
                  <span>Codex CLI `-p` Profile（可选）</span>
                  <input
                    className="note-input"
                    value={codexCliProfile}
                    onChange={(e) => setCodexCliProfile(e.target.value)}
                    placeholder="对应 ~/.codex/<name>.config.toml"
                  />
                </label>

                <label className="form-field form-span-2">
                  <span>独立 CODEX_HOME 目录（可选，强烈推荐用于隔离官方与中转站）</span>
                  <input
                    className="note-input"
                    value={codexHome}
                    onChange={(e) => setCodexHome(e.target.value)}
                    placeholder="例如：~/.codex-official（留空复用默认 ~/.codex）"
                  />
                </label>

                <label className="form-field">
                  <span>自定义 OPENAI_BASE_URL（可选）</span>
                  <input
                    className="note-input"
                    value={baseUrl}
                    onChange={(e) => setBaseUrl(e.target.value)}
                    placeholder="例如：https://relay.example.com/v1"
                  />
                </label>

                <label className="form-field">
                  <span>API Key 环境变量名（可选，不存明文）</span>
                  <input
                    className="note-input"
                    value={apiKeyEnv}
                    onChange={(e) => setApiKeyEnv(e.target.value)}
                    placeholder="例如：RELAY_OPENAI_API_KEY"
                  />
                </label>

                <label className="form-field">
                  <span>打回返工策略</span>
                  <select
                    className="mission-select"
                    style={{ maxWidth: 'none', width: '100%', padding: '6px 8px' }}
                    value={reworkStrategy}
                    onChange={(e) => setReworkStrategy(e.target.value as ReworkStrategy)}
                  >
                    <option value="auto_resume">优先 Resume，失败自动降级新会话（推荐）</option>
                    <option value="always_fresh">每次返工都开新会话（兼容最弱中转站）</option>
                  </select>
                </label>

                <label className="form-field" style={{ justifyContent: 'center' }}>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={useOutputSchema}
                      onChange={(e) => setUseOutputSchema(e.target.checked)}
                    />
                    启用 `--output-schema`（官方推荐开启，中转站建议关闭）
                  </span>
                </label>

                <label className="form-field form-span-2">
                  <span>备注说明（可选）</span>
                  <input
                    className="note-input"
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder="记录此通道的用途或注意事项"
                  />
                </label>
              </div>

              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 8 }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={setAsDefault}
                    onChange={(e) => setSetAsDefault(e.target.checked)}
                  />
                  保存并设为全局默认通道
                </label>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      setEditing(null);
                      setCreating(false);
                    }}
                  >
                    取消
                  </button>
                  <button type="submit" className="btn primary" disabled={busy || !name.trim()}>
                    保存配置
                  </button>
                </div>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};
