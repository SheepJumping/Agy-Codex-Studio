import type {
  CodexConnectionProfile,
  CodexDiscoveredEnvironment,
  CodexProviderType,
  MissionRecord,
  RoundRecord,
} from './types';

const providerTypeLabels: Record<CodexProviderType, string> = {
  relay: '中转站',
  official: '官方账号',
  inherit: '本机默认',
};

export function extractVisualArtifacts(round?: RoundRecord): string[] {
  if (!round) return [];
  const paths = new Set<string>();
  function add(candidate: string) {
    const path = candidate.trim().replaceAll('\\', '/').replace(/^(?:\.\/)+/, '');
    if (!/[^/]\.(?:png|jpe?g|webp)$/i.test(path) || path.startsWith('/') || path.startsWith('~/') ||
        path.includes('..') || /[:?#<>|"*\x00-\x1f]|%(?:2e|2f|5c)/i.test(path)) return;
    paths.add(path.replace(/\/{2,}/g, '/'));
  }

  const { structuredReport, lastMessage } = round.codexRun;
  if (Array.isArray(structuredReport?.files_changed)) {
    for (const path of structuredReport.files_changed) {
      if (typeof path === 'string') add(path);
    }
  }
  if (lastMessage) {
    // Consume whole links and URIs so their labels or trailing segments cannot become local paths.
    const tokens = /\[[^\[\]\n]*\]\(((?:[^()\n]|\([^()\n]*\))*)\)|([`"'])([^\n]*?)\2|(?:data:|https?:\/\/)[^\s，。；、]+|[a-z]:[\\/][^\n,;，。；、]*?\.(?:png|jpe?g|webp)\b|[^\s`"'<>\[\](),;，。；、：（）]+/gi;
    for (const [token, link, , quoted] of lastMessage.matchAll(tokens)) {
      if (link !== undefined) {
        add(link.replace(/\s+"[^"]*"$/, '').replace(/^<(.+)>$/, '$1').replaceAll('%20', ' '));
      } else {
        add(quoted ?? token.replace(/[.!。！]$/, ''));
      }
    }
  }
  return [...paths];
}

export function formatCurrentActivity(activity: string): string {
  const line = activity.replace(/\s+/g, ' ').trim()
    .replace(/^Running: /, '正在执行 · ')
    .replace(/^Command ok: /, '命令成功 · ')
    .replace(/^Command failed \(([^)]+)\): /, '命令失败 ($1) · ')
    .replace(/^Editing: /, '正在编辑 · ')
    .replace(/^Thinking: /, '正在分析 · ')
    .replace(/^Completed \((\d+) file\(s\) changed\)$/, '已完成 · 改动 $1 个文件');
  return line.length > 90 ? `${line.slice(0, 89)}…` : line;
}

function hostFromUrl(rawUrl?: string): string | undefined {
  if (!rawUrl) return undefined;
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return rawUrl;
  }
}

export function formatReasoningEffort(effort?: string): string | undefined {
  if (!effort) return undefined;
  const key = effort.trim().toLowerCase();
  const labels: Record<string, string> = {
    minimal: '极低强度',
    low: '低强度',
    medium: '中强度',
    high: '高强度',
    xhigh: '超高强度',
  };
  return labels[key] ?? effort;
}

export function resolveProviderDisplayName(
  profile?: CodexConnectionProfile,
  codexEnv?: CodexDiscoveredEnvironment,
): string {
  if (profile?.providerName?.trim()) return profile.providerName.trim();
  if (profile?.baseUrl) {
    const host = hostFromUrl(profile.baseUrl);
    if (host) return host;
  }
  if (codexEnv?.activeProviderName) return codexEnv.activeProviderName;
  if (profile?.providerType === 'official') return 'OpenAI 官方直连';
  if (profile) return providerTypeLabels[profile.providerType];
  return '本机 Codex';
}

function formatDurationShort(startedAt?: string, finishedAt?: string): string | undefined {
  if (!startedAt || !finishedAt) return undefined;
  const ms = Date.parse(finishedAt) - Date.parse(startedAt);
  if (Number.isNaN(ms) || ms < 0) return undefined;
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

function formatCompactCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function roundTokenTotal(round: RoundRecord): number {
  const usage = round.codexRun.incrementalTokenUsage ?? round.codexRun.tokenUsage;
  return usage?.totalTokens ?? ((usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0));
}

export function formatRoundMetrics(round?: RoundRecord): string | undefined {
  if (!round) return undefined;
  const parts: string[] = [];
  const dur = formatDurationShort(round.codexRun.startedAt, round.codexRun.finishedAt);
  if (dur) parts.push(`耗时 ${dur}`);

  const usage = round.codexRun.incrementalTokenUsage ?? round.codexRun.tokenUsage;
  const total = roundTokenTotal(round);
  if (total > 0) {
    const input = usage?.inputTokens ?? 0;
    const cached = usage?.cachedInputTokens ?? 0;
    const cachePct = input > 0 && cached > 0 ? Math.min(100, Math.round((cached / input) * 100)) : 0;
    const label = round.roundNumber > 1 && round.codexRun.incrementalTokenUsage ? '本轮新增' : '消耗';
    parts.push(
      cachePct > 0
        ? `${label} ${formatCompactCount(total)} tokens（缓存 ${cachePct}%）`
        : `${label} ${formatCompactCount(total)} tokens`,
    );
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

export function formatMissionMetrics(mission?: MissionRecord): string | undefined {
  if (!mission) return undefined;
  let durationMs = 0;
  let totalTokens = 0;
  for (const task of mission.tasks) {
    for (const round of task.rounds) {
      const start = Date.parse(round.codexRun.startedAt);
      const end = round.codexRun.finishedAt ? Date.parse(round.codexRun.finishedAt) : Date.now();
      if (!Number.isNaN(start) && !Number.isNaN(end) && end >= start) durationMs += end - start;
      totalTokens += roundTokenTotal(round);
    }
  }
  const seconds = Math.floor(durationMs / 1000);
  const duration = seconds >= 3600
    ? `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`
    : seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
  const parts = durationMs > 0 ? [`累计耗时 ${duration}`] : [];
  if (totalTokens > 0) parts.push(`累计消耗 ${formatCompactCount(totalTokens)} tokens`);
  return parts.length ? parts.join(' · ') : undefined;
}

export function formatLimitResetTime(iso?: string): string | undefined {
  if (!iso) return undefined;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return undefined;
  return d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatMissionTimestamp(iso?: string): { short: string; full: string } | undefined {
  if (!iso) return undefined;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return undefined;
  const y = d.getFullYear();
  const m = pad2(d.getMonth() + 1);
  const day = pad2(d.getDate());
  const hh = pad2(d.getHours());
  const mm = pad2(d.getMinutes());
  const ss = pad2(d.getSeconds());
  const sameYear = y === new Date().getFullYear();
  return {
    short: sameYear ? `${m}-${day} ${hh}:${mm}` : `${y}-${m}-${day} ${hh}:${mm}`,
    full: `${y}-${m}-${day} ${hh}:${mm}:${ss}`,
  };
}
