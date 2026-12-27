import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  CodexConnectionProfile,
  CodexDiscoveredEnvironment,
  CodexModelOption,
  CodexProviderInfo,
  LiveModelFetchResult,
} from './types.js';

export function expandUserPath(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function resolveCodexHomeDir(codexHomeOverride?: string): string {
  return (
    expandUserPath(codexHomeOverride) ||
    expandUserPath(process.env.CODEX_HOME) ||
    path.join(os.homedir(), '.codex')
  );
}

function unquoteTomlString(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function stripTomlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && line[i - 1] !== '\\') inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble) return line.slice(0, i);
  }
  return line;
}

function hostLabelFromUrl(rawUrl?: string): string | undefined {
  if (!rawUrl) return undefined;
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname;
  } catch {
    return undefined;
  }
}

interface ParsedCodexToml {
  model?: string;
  modelProvider?: string;
  reasoningEffort?: string;
  providers: Map<string, CodexProviderInfo>;
  cliProfiles: Set<string>;
}

const SENSITIVE_KEY_RE = /(key|token|secret|password|bearer|authorization|cookie)/i;

export function parseCodexConfigToml(text: string): ParsedCodexToml {
  const result: ParsedCodexToml = {
    providers: new Map(),
    cliProfiles: new Set(),
  };

  let currentSection = '';
  for (const rawLine of text.split(/\r?\n/)) {
    const clean = stripTomlComment(rawLine).trim();
    if (!clean) continue;

    const sectionMatch = clean.match(/^\[([^\]]+)\]$/);
    if (sectionMatch) {
      currentSection = sectionMatch[1].trim();
      const profMatch = currentSection.match(/^profiles\.([A-Za-z0-9._-]+|"[^"]+"|'[^']+')$/);
      if (profMatch) {
        result.cliProfiles.add(unquoteTomlString(profMatch[1]));
      }
      const provMatch = currentSection.match(/^model_providers\.([A-Za-z0-9._-]+|"[^"]+"|'[^']+')$/);
      if (provMatch) {
        const key = unquoteTomlString(provMatch[1]);
        if (!result.providers.has(key)) {
          result.providers.set(key, { key, name: key });
        }
      }
      continue;
    }

    const kvMatch = clean.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
    if (!kvMatch) continue;
    const key = kvMatch[1].trim();
    const val = unquoteTomlString(kvMatch[2]);

    // Never store raw secret values; only allow env_key (which is an env var NAME, not a secret)
    if (SENSITIVE_KEY_RE.test(key) && key !== 'env_key') {
      continue;
    }

    if (!currentSection) {
      if (key === 'model') result.model = val;
      else if (key === 'model_provider') result.modelProvider = val;
      else if (key === 'model_reasoning_effort') result.reasoningEffort = val;
      continue;
    }

    const provMatch = currentSection.match(/^model_providers\.([A-Za-z0-9._-]+|"[^"]+"|'[^']+')$/);
    if (provMatch) {
      const pKey = unquoteTomlString(provMatch[1]);
      const info = result.providers.get(pKey) ?? { key: pKey, name: pKey };
      if (key === 'name' && val) info.name = val;
      else if (key === 'base_url' && val) info.baseUrl = val;
      else if (key === 'wire_api' && val) info.wireApi = val;
      else if (key === 'env_key' && val) info.envKey = val;
      result.providers.set(pKey, info);
    }
  }

  return result;
}

export function readCodexModelsCache(codexHome: string): CodexModelOption[] {
  const candidates = [
    path.join(codexHome, 'models_cache.json'),
    path.join(codexHome, 'cc-switch-model-catalog.json'),
  ];

  const seen = new Set<string>();
  const models: CodexModelOption[] = [];

  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object'
          ? (Array.isArray((parsed as Record<string, unknown>).models)
              ? ((parsed as Record<string, unknown>).models as unknown[])
              : Array.isArray((parsed as Record<string, unknown>).data)
                ? ((parsed as Record<string, unknown>).data as unknown[])
                : [])
          : [];

      for (const entry of list) {
        if (!entry || typeof entry !== 'object') continue;
        const m = entry as Record<string, unknown>;
        const id =
          (typeof m.slug === 'string' && m.slug.trim()) ||
          (typeof m.id === 'string' && m.id.trim()) ||
          (typeof m.model === 'string' && m.model.trim()) ||
          '';
        if (!id || seen.has(id)) continue;

        const visibility = typeof m.visibility === 'string' ? m.visibility.toLowerCase() : '';
        if (visibility === 'hide' || visibility === 'hidden' || visibility === 'none') continue;
        if (m.supported_in_api === false) continue;

        seen.add(id);
        const displayName =
          (typeof m.display_name === 'string' && m.display_name.trim()) ||
          (typeof m.name === 'string' && m.name.trim()) ||
          id;
        const description =
          typeof m.description === 'string' && m.description.trim()
            ? m.description.trim().slice(0, 120)
            : undefined;
        const defaultReasoningEffort =
          (typeof m.default_reasoning_level === 'string' && m.default_reasoning_level.trim()) ||
          (typeof m.default_reasoning_effort === 'string' && m.default_reasoning_effort.trim()) ||
          undefined;

        models.push({
          id,
          displayName,
          description,
          defaultReasoningEffort,
          source: 'codex_cache',
        });
      }

      // If models_cache.json yielded models, prefer it directly without mixing third-party catalogs
      if (models.length > 0 && filePath.endsWith('models_cache.json')) {
        break;
      }
    } catch {
      // ignore unreadable cache file
    }
  }

  return models.slice(0, 80);
}

export function inspectCodexEnvironment(codexHomeOverride?: string): CodexDiscoveredEnvironment {
  const codexHome = resolveCodexHomeDir(codexHomeOverride);
  const configPath = path.join(codexHome, 'config.toml');
  const authPath = path.join(codexHome, 'auth.json');

  let parsed: ParsedCodexToml = {
    providers: new Map(),
    cliProfiles: new Set(),
  };
  let hasConfig = false;

  if (fs.existsSync(configPath)) {
    try {
      parsed = parseCodexConfigToml(fs.readFileSync(configPath, 'utf8'));
      hasConfig = true;
    } catch {
      // ignore
    }
  }

  // Also detect V2 `<name>.config.toml` profile files
  try {
    if (fs.existsSync(codexHome)) {
      for (const entry of fs.readdirSync(codexHome)) {
        if (entry.endsWith('.config.toml') && entry !== 'config.toml') {
          parsed.cliProfiles.add(entry.slice(0, -'.config.toml'.length));
        }
      }
    }
  } catch {
    // ignore
  }

  const providers = Array.from(parsed.providers.values());
  const activeKey = parsed.modelProvider;
  const activeProvider = activeKey ? parsed.providers.get(activeKey) : undefined;
  const activeBaseUrl = activeProvider?.baseUrl || process.env.OPENAI_BASE_URL || undefined;
  const inferredIsRelay = Boolean(
    activeBaseUrl && !/^https:\/\/api\.openai\.com(\/|$)/i.test(activeBaseUrl),
  );

  // Structural-only auth check (never reads or exposes any token/key values)
  let isChatGptOAuth = false;
  const hasAuthFile = fs.existsSync(authPath);
  if (hasAuthFile) {
    try {
      const authObj = JSON.parse(fs.readFileSync(authPath, 'utf8')) as Record<string, unknown>;
      isChatGptOAuth =
        authObj.auth_mode === 'chatgpt' ||
        (typeof authObj.tokens === 'object' && authObj.tokens !== null);
    } catch {
      // ignore
    }
  }

  const officialLabel = isChatGptOAuth ? 'ChatGPT 官方直连' : 'OpenAI 官方直连';
  const activeProviderName = inferredIsRelay
    ? activeProvider?.name ||
      (activeKey && activeKey !== 'openai' ? activeKey : undefined) ||
      hostLabelFromUrl(activeBaseUrl) ||
      '第三方中转站'
    : officialLabel;

  const cachedModels = readCodexModelsCache(codexHome);
  const allModels: CodexModelOption[] = [...cachedModels];
  if (parsed.model && !allModels.some((m) => m.id === parsed.model)) {
    allModels.unshift({
      id: parsed.model,
      displayName: parsed.model,
      description: '当前 Codex 配置默认模型',
      source: 'codex_config',
    });
  }

  const matchedModelMeta = parsed.model
    ? allModels.find((m) => m.id === parsed.model)
    : undefined;
  const effectiveReasoningEffort =
    parsed.reasoningEffort || matchedModelMeta?.defaultReasoningEffort;

  return {
    hasConfig,
    hasAuthFile,
    activeProviderKey: activeKey,
    activeProviderName,
    activeBaseUrl,
    activeModel: parsed.model,
    activeReasoningEffort: effectiveReasoningEffort,
    inferredProviderType: inferredIsRelay ? 'relay' : 'official',
    providers,
    cliProfiles: Array.from(parsed.cliProfiles).sort(),
    cachedModels: allModels,
  };
}

/**
 * Strictly server-side helper: reads the bearer token for querying `<baseUrl>/models`.
 * NEVER returns or logs this key outside the HTTP Authorization header.
 */
function resolveServerSideApiKey(profile: CodexConnectionProfile, envInfo: CodexDiscoveredEnvironment): string | undefined {
  if (profile.apiKeyEnv && process.env[profile.apiKeyEnv]) {
    return process.env[profile.apiKeyEnv];
  }

  const activeProvider = envInfo.activeProviderKey
    ? envInfo.providers.find((p) => p.key === envInfo.activeProviderKey)
    : undefined;
  if (activeProvider?.envKey && process.env[activeProvider.envKey]) {
    return process.env[activeProvider.envKey];
  }

  const codexHome = resolveCodexHomeDir(profile.codexHome);
  const authPath = path.join(codexHome, 'auth.json');
  if (fs.existsSync(authPath)) {
    try {
      const auth = JSON.parse(fs.readFileSync(authPath, 'utf8')) as Record<string, unknown>;
      if (typeof auth.OPENAI_API_KEY === 'string' && auth.OPENAI_API_KEY.trim()) {
        return auth.OPENAI_API_KEY.trim();
      }
      if (typeof auth.api_key === 'string' && auth.api_key.trim()) {
        return auth.api_key.trim();
      }
    } catch {
      // ignore
    }
  }

  if (process.env.OPENAI_API_KEY) {
    return process.env.OPENAI_API_KEY;
  }

  return undefined;
}

function buildModelsEndpoint(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  if (clean.endsWith('/models')) return clean;
  if (clean.endsWith('/v1') || /\/v1beta$/i.test(clean)) return `${clean}/models`;
  // Handle relays whose base_url already includes a version or custom path like /codex/v1
  if (/\/v\d+$/i.test(clean)) return `${clean}/models`;
  return `${clean}/v1/models`;
}

export async function fetchLiveModelsForProfile(
  profile: CodexConnectionProfile,
  overrideBaseUrl?: string,
): Promise<LiveModelFetchResult> {
  const envInfo = inspectCodexEnvironment(profile.codexHome);
  const baseUrl =
    overrideBaseUrl?.trim() ||
    profile.baseUrl?.trim() ||
    envInfo.activeBaseUrl ||
    (profile.providerType === 'official' ? 'https://api.openai.com/v1' : undefined);

  const providerName =
    profile.providerName?.trim() ||
    envInfo.activeProviderName ||
    hostLabelFromUrl(baseUrl) ||
    profile.name;

  if (!baseUrl) {
    return {
      ok: envInfo.cachedModels.length > 0,
      source: 'codex_cache',
      providerName,
      models: envInfo.cachedModels,
      message:
        envInfo.cachedModels.length > 0
          ? `未配置自定义接口地址，已从本机 Codex 缓存加载 ${envInfo.cachedModels.length} 个模型`
          : '未检测到接口地址，请填写中转站地址或先运行一次 Codex CLI',
    };
  }

  const apiKey = resolveServerSideApiKey(profile, envInfo);
  const endpoint = buildModelsEndpoint(baseUrl);
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);

  try {
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const resp = await fetch(endpoint, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    const latencyMs = Date.now() - started;

    if (!resp.ok) {
      return {
        ok: envInfo.cachedModels.length > 0,
        source: 'codex_cache',
        providerName,
        baseUrl,
        latencyMs,
        models: envInfo.cachedModels,
        message:
          envInfo.cachedModels.length > 0
            ? `服务商 /models 接口返回 ${resp.status}，已回退使用本机 Codex 缓存（${envInfo.cachedModels.length} 个模型）`
            : `服务商接口返回 HTTP ${resp.status}，未能拉取在线模型列表`,
      };
    }

    const payload = (await resp.json()) as Record<string, unknown>;
    const rawList = Array.isArray(payload?.data)
      ? (payload.data as unknown[])
      : Array.isArray(payload?.models)
        ? (payload.models as unknown[])
        : [];

    const seen = new Set<string>();
    const liveModels: CodexModelOption[] = [];
    for (const item of rawList) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const id =
        (typeof obj.id === 'string' && obj.id.trim()) ||
        (typeof obj.slug === 'string' && obj.slug.trim()) ||
        '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      liveModels.push({
        id,
        displayName:
          (typeof obj.display_name === 'string' && obj.display_name.trim()) || id,
        source: 'live_api',
      });
    }

    // Prioritize Codex / GPT / O-series coding models first, then alphabetically
    liveModels.sort((a, b) => {
      const score = (id: string) => {
        if (/codex/i.test(id)) return 0;
        if (/^gpt-5/i.test(id)) return 1;
        if (/^o[1-9]/i.test(id)) return 2;
        if (/^gpt-4/i.test(id)) return 3;
        return 4;
      };
      const diff = score(a.id) - score(b.id);
      return diff !== 0 ? diff : b.id.localeCompare(a.id);
    });

    if (liveModels.length === 0 && envInfo.cachedModels.length > 0) {
      return {
        ok: true,
        source: 'codex_cache',
        providerName,
        baseUrl,
        latencyMs,
        models: envInfo.cachedModels,
        message: `连接成功（${latencyMs}ms），接口返回空列表，已使用本机 Codex 缓存（${envInfo.cachedModels.length} 个模型）`,
      };
    }

    return {
      ok: true,
      source: 'live_api',
      providerName,
      baseUrl,
      latencyMs,
      models: liveModels.slice(0, 100),
      message: `连接成功（${latencyMs}ms），实时获取到 ${liveModels.length} 个可用模型`,
    };
  } catch (err) {
    const latencyMs = Date.now() - started;
    const reason = err instanceof Error ? err.message : String(err);
    return {
      ok: envInfo.cachedModels.length > 0,
      source: 'codex_cache',
      providerName,
      baseUrl,
      latencyMs,
      models: envInfo.cachedModels,
      message:
        envInfo.cachedModels.length > 0
          ? `在线拉取失败（${reason}），已使用本机 Codex 缓存（${envInfo.cachedModels.length} 个模型）`
          : `连接测试失败：${reason}`,
    };
  } finally {
    clearTimeout(timer);
  }
}
