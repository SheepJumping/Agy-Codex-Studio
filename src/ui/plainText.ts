import type {
  CodexConnectionProfile,
  CodexDiscoveredEnvironment,
  CodexProviderType,
  FileChangeStat,
  RoundRecord,
  TaskRecord,
  TimelineEvent,
} from './types';

export const providerTypeLabels: Record<CodexProviderType, string> = {
  relay: '中转站',
  official: '官方账号',
  inherit: '本机默认',
};

export const fileStatusLabels: Record<FileChangeStat['status'], string> = {
  added: '新增',
  untracked: '新增',
  modified: '修改',
  deleted: '删除',
  renamed: '改名',
  unknown: '改动',
};

export function hostFromUrl(rawUrl?: string): string | undefined {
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

function classifyCommand(command: string): string {
  if (/\b(test|vitest|jest|pytest|playwright)\b/i.test(command)) return '测试';
  if (/\b(build|vite|webpack|esbuild)\b/i.test(command)) return '构建';
  if (/\b(typecheck|tsc)\b/i.test(command)) return '类型检查';
  if (/\b(lint|eslint)\b/i.test(command)) return '代码规范检查';
  if (/\bgit\b/i.test(command)) return 'Git 检查';
  return '终端命令';
}

export function humanizeActivity(text: string): string {
  if (!text) return '准备开始这一步…';
  if (text.startsWith('Running:')) return `正在运行${classifyCommand(text)}…`;
  if (text.startsWith('Editing:')) {
    const clean = text.slice(8).trim().replace(/^(edit|add|update|delete|modify)\s+/i, '');
    return clean === 'workspace files' ? '正在修改项目文件…' : `正在修改 ${clean}`;
  }
  if (/^(Thinking|Codex analyzing)/i.test(text)) return '正在阅读上下文并构思方案…';
  if (/^(Launching|Session initialized|Codex process running)/i.test(text)) return '正在启动 Codex 执行环境…';
  if (/^Command ok/i.test(text)) return `${classifyCommand(text)}已通过`;
  if (/^(Command failed|Error:)/i.test(text)) return '运行中遇到异常，正在排查原因…';
  if (/^Cancelling/i.test(text)) return '正在安全中止执行…';
  if (/^(Turn completed|Completed|Codex wrote)/i.test(text)) return '本轮编码已完成，正在整理改动…';
  return '正在推进当前步骤…';
}

export function humanizeEvent(event: TimelineEvent): string {
  const { title, kind, status } = event;
  const running = status === 'running';

  if (title.startsWith('User force-approved')) return '你已手动批准通过这一步';
  if (title.startsWith('User extended')) return '你已放宽返工轮次上限';
  if (title.startsWith('Brain →')) {
    const phase = title.slice(8).trim();
    const map: Record<string, string> = {
      idle: '反重力处于待命状态',
      planning: '反重力正在拆解任务与验收标准',
      dispatching: '反重力正在准备派发给 Codex',
      monitoring: '反重力正在实时跟进 Codex 进展',
      reviewing: '反重力正在逐项审查代码与测试结果',
      waiting_user: '反重力暂停，等待你的决定',
      done: '反重力已完成全部验收',
    };
    return map[phase] ?? '反重力更新了任务状态';
  }
  if (title.startsWith('Auto-fallback')) return '检测到中转站不兼容旧方式，已自动无感切换重试';
  if (title.startsWith('Circuit breaker')) return '已达到最大返工轮次上限，自动熔断等你决定';
  if (title.startsWith('Dispatched Round')) {
    const roundNum = title.split(' ')[2] ?? '';
    return `反重力将第 ${roundNum} 轮任务派发给了 Codex`;
  }
  if (title.startsWith('Collected Git')) {
    const countMatch = title.match(/(\d+)\s+file/);
    return countMatch ? `已采集本轮真实代码改动（${countMatch[1]} 个文件）` : '已采集本轮真实代码改动';
  }
  if (title.toLowerCase().includes('cancelled')) return '已中止本轮执行';

  switch (kind) {
    case 'command': {
      const cmdLabel = classifyCommand(String(event.meta?.command ?? title));
      if (running) return `Codex 正在运行${cmdLabel}`;
      return `Codex 运行${cmdLabel}${status === 'error' ? '未通过' : '通过'}`;
    }
    case 'file_edit': {
      const changes = event.meta?.changes;
      if (Array.isArray(changes) && changes.length === 1 && typeof changes[0]?.path === 'string') {
        return `${running ? 'Codex 正在修改' : 'Codex 修改了'} ${changes[0].path}`;
      }
      if (Array.isArray(changes) && changes.length > 1) {
        return `${running ? 'Codex 正在修改' : 'Codex 修改了'} ${changes.length} 个文件`;
      }
      return running ? 'Codex 正在修改工作区文件' : 'Codex 已更新工作区文件';
    }
    case 'reasoning':
      return 'Codex 正在分析实现思路';
    case 'verification':
      if (running) return '反重力正在独立运行校验命令';
      return status === 'ok' ? '独立校验命令全部通过' : '独立校验命令发现失败项';
    case 'review':
      if (title.includes('APPROVED')) return '反重力审查通过，准予进入下一步';
      if (title.includes('CHANGES_REQUESTED')) return '反重力审查未通过，已出具问题单打回重修';
      return '反重力请求你介入确认';
    case 'error':
      return '执行过程出现错误';
    case 'message':
      return 'Codex 提交了本轮完成说明';
    case 'status':
      if (title === 'Turn started') return 'Codex 开始分析任务指令';
      if (title === 'Codex turn completed') return 'Codex 完成了本轮操作';
      if (title === 'Codex session started') return 'Codex 会话已连接就绪';
      return '执行进度已更新';
  }
}

export function formatDurationShort(startedAt?: string, finishedAt?: string): string | undefined {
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

export function formatRoundMetrics(round?: RoundRecord): string | undefined {
  if (!round) return undefined;
  const parts: string[] = [];
  const dur = formatDurationShort(round.codexRun.startedAt, round.codexRun.finishedAt);
  if (dur) parts.push(`耗时 ${dur}`);

  const usage = round.codexRun.incrementalTokenUsage ?? round.codexRun.tokenUsage;
  const total = usage?.totalTokens ?? ((usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0));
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

export function formatLimitResetTime(iso?: string): string | undefined {
  if (!iso) return undefined;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return undefined;
  return d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
}

export interface RoundMilestone {
  id: string;
  tone: 'info' | 'success' | 'warning' | 'danger' | 'muted';
  text: string;
}

export function buildRoundMilestones(round: RoundRecord): RoundMilestone[] {
  const list: RoundMilestone[] = [];
  const modeNote =
    round.mode === 'resume'
      ? '（延续原对话返工）'
      : round.mode === 'fresh_retry'
        ? '（新开对话带上下文重试）'
        : '';
  list.push({
    id: 'dispatch',
    tone: 'info',
    text: `反重力派发第 ${round.roundNumber} 轮任务给 Codex${modeNote}`,
  });

  const { codexRun, evidence, review } = round;
  if (codexRun.status === 'running' || codexRun.status === 'starting') {
    list.push({
      id: 'running',
      tone: 'info',
      text: humanizeActivity(codexRun.currentActivity),
    });
    return list;
  }

  if (codexRun.status === 'failed' || codexRun.status === 'interrupted') {
    const reset = formatLimitResetTime(codexRun.limitedUntil);
    list.push({
      id: 'failed',
      tone: 'danger',
      text: reset
        ? `Codex 额度暂时达上限，预计 ${reset} 左右恢复`
        : `Codex 本轮执行异常中断（退出码 ${codexRun.exitCode ?? '未知'}）`,
    });
  } else if (codexRun.status === 'cancelled') {
    list.push({
      id: 'cancelled',
      tone: 'muted',
      text: '本轮执行已被手动中止',
    });
  } else {
    const fileCount = evidence.filesChanged.length;
    const dur = formatDurationShort(codexRun.startedAt, codexRun.finishedAt);
    list.push({
      id: 'codex-done',
      tone: 'success',
      text: `Codex 完成编码${fileCount > 0 ? `，改动 ${fileCount} 个文件` : ''}${dur ? `（耗时 ${dur}）` : ''}`,
    });
  }

  if (evidence.verificationRuns.length > 0) {
    const passed = evidence.verificationRuns.filter((r) => r.passed).length;
    const total = evidence.verificationRuns.length;
    list.push({
      id: 'verify',
      tone: passed === total ? 'success' : 'danger',
      text:
        passed === total
          ? `反重力独立校验 ${passed}/${total} 项全部通过`
          : `反重力独立校验发现失败（通过 ${passed}/${total} 项）`,
    });
  }

  if (review) {
    if (review.verdict === 'approved') {
      list.push({
        id: 'review',
        tone: 'success',
        text: '反重力审查通过，准予进入下一步',
      });
    } else if (review.verdict === 'changes_requested') {
      list.push({
        id: 'review',
        tone: 'warning',
        text:
          review.issues.length > 0
            ? `反重力审查发现 ${review.issues.length} 处问题，已打回给 Codex 修改`
            : '反重力审查未通过，已打回给 Codex 修改',
      });
    } else {
      list.push({
        id: 'review',
        tone: 'danger',
        text: '反重力暂停并请求你介入决策',
      });
    }
  }

  return list;
}

export function roundStatusLabel(round: RoundRecord): string {
  if (round.review) {
    return {
      approved: '验收通过',
      changes_requested: '打回重修',
      escalate_to_human: '等待人工',
    }[round.review.verdict];
  }
  return {
    starting: '启动中',
    running: '执行中',
    completed: '待验收',
    cancelled: '已中止',
    failed: '执行失败',
    interrupted: '已中断',
  }[round.codexRun.status];
}

export function humanizeStepSummary(task: TaskRecord): string {
  const { status, currentRound, rounds } = task;
  const latest = rounds.at(-1);
  const review = latest?.review;
  const issueCount = review?.issues.length ?? 0;

  switch (status) {
    case 'approved': {
      const files = new Set(rounds.flatMap((r) => r.evidence.filesChanged.map((f) => f.path)));
      const runs = latest?.evidence.verificationRuns ?? [];
      const parts = [
        review?.verdict === 'approved' ? '已验收通过' : '已人工通过',
        rounds.length > 1 ? `历时 ${rounds.length} 轮` : '首轮通过',
        files.size > 0 ? `改动 ${files.size} 个文件` : '',
        runs.length > 0 ? (runs.every((r) => r.passed) ? '校验全过' : '含未通过校验') : '',
      ].filter(Boolean);
      return parts.join(' · ');
    }
    case 'queued':
      return task.index > 0 ? '等待上一步通过后自动开始' : '已就绪，等待反重力派发';
    case 'codex_running':
      return currentRound > 1
        ? `第 ${currentRound} 轮 · Codex 正在按审查意见修改`
        : '第 1 轮 · Codex 正在编写代码';
    case 'verifying':
      return '编码结束，正在采集真实改动与日志';
    case 'in_review':
      return `第 ${currentRound} 轮已完成 · 等待反重力审查`;
    case 'changes_requested':
      return issueCount > 0
        ? `第 ${currentRound} 轮发现 ${issueCount} 处问题，已打回让 Codex 修改`
        : `第 ${currentRound} 轮未通过验收，已打回重修`;
    case 'blocked_max_rounds':
      return issueCount > 0
        ? `第 ${currentRound} 轮仍有 ${issueCount} 处待解决，暂停等你拍板`
        : `已达到第 ${currentRound} 轮上限，暂停等你决定`;
    case 'failed':
      return '本轮执行出现异常，点开可查看具体原因';
    case 'cancelled':
      return '本步骤已被手动中止';
  }
}
