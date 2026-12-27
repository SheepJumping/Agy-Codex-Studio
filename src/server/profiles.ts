import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CodexConnectionProfile, ProfilesConfigFile } from './types.js';

export const BUILTIN_PROFILES: CodexConnectionProfile[] = [
  {
    id: 'relay-compat',
    name: '中转站兼容模式 (Relay)',
    providerType: 'relay',
    description:
      '适合第三方中转站：默认关闭 --output-schema 避免 400/500 兼容问题；打回返工时若 resume 失败自动降级为带全量审查上下文的新会话。',
    useOutputSchema: false,
    reworkStrategy: 'auto_resume',
    builtIn: true,
  },
  {
    id: 'official',
    name: '官方账号模式 (Official)',
    providerType: 'official',
    description:
      '适合 OpenAI 官方订阅/API：启用完整 --output-schema 结构化交付与 exec resume 会话续接。可绑定独立 CODEX_HOME 或 -p profile 与中转站彻底隔离。',
    useOutputSchema: true,
    reworkStrategy: 'auto_resume',
    builtIn: true,
  },
  {
    id: 'default',
    name: '本机默认配置 (Local)',
    providerType: 'inherit',
    description:
      '直接继承当前系统 ~/.codex 默认配置与登录状态，启用完整特性并在 resume 失败时自动回退。',
    useOutputSchema: true,
    reworkStrategy: 'auto_resume',
    builtIn: true,
  },
];

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    fs.copyFileSync(tmp, filePath);
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
  }
}

export class ProfileManager {
  readonly filePath: string;
  private config: ProfilesConfigFile;

  constructor(dataDir: string) {
    this.filePath = path.join(path.resolve(dataDir), 'profiles.json');
    this.config = this.load();
  }

  private load(): ProfilesConfigFile {
    if (fs.existsSync(this.filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<ProfilesConfigFile>;
        if (Array.isArray(parsed.profiles) && parsed.profiles.length > 0) {
          // Ensure all built-in presets exist without overwriting user edits to them
          const merged = [...parsed.profiles];
          for (const preset of BUILTIN_PROFILES) {
            if (!merged.some((p) => p.id === preset.id)) {
              merged.push({ ...preset });
            }
          }
          const defaultProfileId =
            parsed.defaultProfileId && merged.some((p) => p.id === parsed.defaultProfileId)
              ? parsed.defaultProfileId
              : merged[0].id;
          return { defaultProfileId, profiles: merged };
        }
      } catch {
        // fall through to defaults
      }
    }

    const initial: ProfilesConfigFile = {
      defaultProfileId: 'relay-compat',
      profiles: BUILTIN_PROFILES.map((p) => ({ ...p })),
    };
    writeJsonAtomic(this.filePath, initial);
    return initial;
  }

  private persist(): void {
    writeJsonAtomic(this.filePath, this.config);
  }

  list(): ProfilesConfigFile {
    return {
      defaultProfileId: this.config.defaultProfileId,
      profiles: this.config.profiles.map((p) => ({ ...p })),
    };
  }

  getDefaultProfile(): CodexConnectionProfile {
    return (
      this.config.profiles.find((p) => p.id === this.config.defaultProfileId) ??
      this.config.profiles[0]
    );
  }

  resolveProfile(profileId?: string): CodexConnectionProfile {
    if (profileId) {
      const found = this.config.profiles.find((p) => p.id === profileId);
      if (found) return { ...found };
    }
    return { ...this.getDefaultProfile() };
  }

  setDefaultProfile(profileId: string): ProfilesConfigFile {
    if (!this.config.profiles.some((p) => p.id === profileId)) {
      throw new Error(`Unknown Codex profile: ${profileId}`);
    }
    this.config.defaultProfileId = profileId;
    this.persist();
    return this.list();
  }

  setProfileModel(profileId: string, model?: string): ProfilesConfigFile {
    const profile = this.config.profiles.find((p) => p.id === profileId);
    if (!profile) {
      throw new Error(`Profile not found: ${profileId}`);
    }
    profile.model = model?.trim() || undefined;
    this.persist();
    return this.list();
  }

  upsertProfile(input: Omit<CodexConnectionProfile, 'id'> & { id?: string }, setAsDefault = false): CodexConnectionProfile {
    const cleanId =
      input.id?.trim() ||
      input.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '') ||
      `profile-${crypto.randomBytes(3).toString('hex')}`;

    const existingIdx = this.config.profiles.findIndex((p) => p.id === cleanId);
    const record: CodexConnectionProfile = {
      id: cleanId,
      name: input.name.trim() || cleanId,
      providerName: input.providerName?.trim() || undefined,
      providerType: input.providerType,
      description: input.description?.trim() || undefined,
      codexCliProfile: input.codexCliProfile?.trim() || undefined,
      codexHome: input.codexHome?.trim() || undefined,
      model: input.model?.trim() || undefined,
      baseUrl: input.baseUrl?.trim() || undefined,
      apiKeyEnv: input.apiKeyEnv?.trim() || undefined,
      useOutputSchema: Boolean(input.useOutputSchema),
      reworkStrategy: input.reworkStrategy === 'always_fresh' ? 'always_fresh' : 'auto_resume',
      builtIn: existingIdx >= 0 ? this.config.profiles[existingIdx].builtIn : false,
    };

    if (existingIdx >= 0) {
      this.config.profiles[existingIdx] = record;
    } else {
      this.config.profiles.push(record);
    }

    if (setAsDefault) {
      this.config.defaultProfileId = record.id;
    }
    this.persist();
    return { ...record };
  }

  deleteProfile(profileId: string): ProfilesConfigFile {
    const target = this.config.profiles.find((p) => p.id === profileId);
    if (!target) {
      throw new Error(`Profile not found: ${profileId}`);
    }
    if (target.builtIn) {
      throw new Error(`Built-in profile "${profileId}" cannot be deleted (you can still edit its settings).`);
    }
    this.config.profiles = this.config.profiles.filter((p) => p.id !== profileId);
    if (this.config.defaultProfileId === profileId) {
      this.config.defaultProfileId = this.config.profiles[0]?.id ?? 'relay-compat';
    }
    this.persist();
    return this.list();
  }
}
