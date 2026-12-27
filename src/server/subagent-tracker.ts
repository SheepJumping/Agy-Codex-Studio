import fs from 'node:fs';
import path from 'node:path';
import { makeId } from './store.js';
import { resolveCodexHomeDir } from './codex-discovery.js';
import type { CodexSubagentActivity, CodexSubagentState, CodexSubagentStatus, TimelineEvent } from './types.js';

type Obj = Record<string, unknown>;
export interface SubagentCollabUpdate {
  tool: string;
  ids: string[];
  agentUpdates?: Record<string, { status?: CodexSubagentStatus; message?: string }>;
  status?: CodexSubagentStatus;
  prompt?: string;
  role?: string;
  name?: string;
  model?: string;
  message?: string;
  timelineEvent: TimelineEvent;
}

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (...values: unknown[]): string | undefined => values.find((v) => typeof v === 'string' && v.trim()) as string | undefined;
function normalizeStatus(raw: unknown): CodexSubagentStatus | undefined {
  if (typeof raw !== 'string') return undefined;
  switch (raw.toLowerCase()) {
    case 'completed': case 'done': return 'completed';
    case 'errored': case 'failed': case 'error': return 'failed';
    case 'shutdown': case 'closed': return 'closed';
    case 'running': case 'pending_init': case 'in_progress': return 'running';
    case 'spawning': case 'starting': return 'spawning';
    default: return undefined;
  }
}

export function extractSubagentCollabUpdate(eventType: string, item: Obj): SubagentCollabUpdate | undefined {
  const tool = str(item.tool, item.tool_name, item.name) ?? '';
  const itemType = str(item.type) ?? '';
  const tools = new Set(['spawn_agent', 'send_input', 'send_message', 'wait', 'wait_agent', 'resume_agent', 'close_agent']);
  if (!['collab_tool_call', 'collab_agent_tool_call', 'subagent_tool_call'].includes(itemType) && !tools.has(tool)) return undefined;
  const args = isObj(item.arguments) ? item.arguments : {};
  const prompt = str(item.prompt, item.message, args.message, args.prompt);
  const role = str(item.agent_type, item.role, args.agent_type);
  const name = str(item.nickname, item.name, args.nickname);
  const model = str(item.model, args.model);
  const idSet = new Set<string>();
  for (const key of ['receiver_thread_ids', 'receiver_thread_id', 'new_thread_id', 'agent_id', 'thread_id']) {
    const value = item[key];
    if (typeof value === 'string') idSet.add(value);
    if (Array.isArray(value)) for (const id of value) if (typeof id === 'string') idSet.add(id);
  }
  const agentStates = isObj(item.agents_states) ? item.agents_states : {};
  for (const id of Object.keys(agentStates)) idSet.add(id);
  const ids = [...idSet];
  const agentUpdates: NonNullable<SubagentCollabUpdate['agentUpdates']> = {};
  for (const [id, value] of Object.entries(agentStates)) {
    if (!isObj(value)) continue;
    agentUpdates[id] = { status: normalizeStatus(value.status), message: str(value.message) };
  }
  const status = normalizeStatus(item.status) ??
    (tool === 'spawn_agent' ? 'spawning' : tool === 'close_agent' ? 'closed' : undefined);
  const verb = tool || itemType.replaceAll('_', ' ');
  const detail = str(item.message, prompt) ?? (ids.length ? `Agent ${ids.join(', ')}` : undefined);
  const timelineEvent: TimelineEvent = {
    id: makeId('evt'), ts: new Date().toISOString(), actor: 'codex', kind: status === 'failed' ? 'error' : 'status',
    title: `Subagent ${verb.replaceAll('_', ' ')}`, detail, status: status === 'failed' ? 'error' : status === 'completed' || status === 'closed' ? 'ok' : 'running',
    meta: { collabTool: tool || itemType, subagentIds: ids },
  };
  return { tool: tool || itemType, ids, agentUpdates, status, prompt, role, name, model, message: str(item.message), timelineEvent };
}

export interface ParsedRolloutActivity {
  kind: CodexSubagentActivity['kind']; title: string; detail?: string; status?: CodexSubagentActivity['status'];
  currentActivity?: string; isCommand?: boolean; isFileEdit?: boolean; name?: string; role?: string; model?: string;
  resultSummary?: string; completed?: boolean; failed?: boolean;
}
function textFrom(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return undefined;
  const parts = value.map((x) => isObj(x) ? str(x.text, x.output_text) : undefined).filter(Boolean);
  return parts.length ? parts.join('\n') : undefined;
}
function sanitize(value: string): string {
  return value.replace(/(?:[A-Za-z]:\\|\\\\)[^\s"'<>|]+/g, '[path]').replace(/\/(?:Users|home|private|tmp)\/[^\s"'<>|]+/g, '[path]');
}
function toolInfo(payload: Obj, rawType: string): { name: string; args: Obj; raw?: string } {
  const name = str(payload.name, payload.tool, payload.type === 'local_shell_call' ? 'local_shell_call' : undefined) ?? rawType;
  let args: Obj = {};
  let raw: string | undefined;
  if (typeof payload.arguments === 'string') {
    raw = payload.arguments;
    try { const parsed: unknown = JSON.parse(raw); if (isObj(parsed)) args = parsed; } catch { args = { command: raw }; }
  } else if (isObj(payload.arguments)) args = payload.arguments;
  else if (isObj(payload.input)) args = payload.input;
  else if (isObj(payload.action)) args = payload.action;
  return { name, args, raw };
}
export function parseCodexRolloutLine(rawLine: string): ParsedRolloutActivity | null {
  let line: Obj;
  try { const parsed: unknown = JSON.parse(rawLine); if (!isObj(parsed)) return null; line = parsed; } catch { return null; }
  const type = str(line.type) ?? '';
  const payload = isObj(line.payload) ? line.payload : {};
  if (type === 'session_meta') return { kind: 'status', title: 'Subagent session started', name: str(payload.agent_nickname, payload.nickname), role: str(payload.agent_role, payload.role), model: str(payload.model) };
  if (type === 'response_item') {
    const ptype = str(payload.type) ?? '';
    if (['function_call', 'custom_tool_call', 'local_shell_call'].includes(ptype)) {
      const info = toolInfo(payload, ptype);
      const name = info.name.toLowerCase();
      const command = str(info.args.command, info.args.cmd, info.args.script, payload.command, info.raw);
      if (['exec_command', 'shell_command', 'shell', 'local_shell_call'].includes(name) || ptype === 'local_shell_call') {
        const clean = sanitize(command ?? '(shell command)');
        return { kind: 'command', title: `Run: ${clean.slice(0, 100)}`, detail: clean, currentActivity: `Running: ${clean.slice(0, 90)}`, isCommand: true, status: 'running' };
      }
      if (['apply_patch', 'write_file', 'edit_file'].includes(name)) {
        const patch = str(info.args.patch, info.args.content, info.args.file_path, info.raw) ?? '';
        const files = [...patch.matchAll(/\*\*\* (?:Update|Add|Delete) File: (.+)/g)].map((m) => m[1].trim());
        const summary = files.length ? files.map((f) => path.basename(f)).join(', ') : str(info.args.file_path) ?? 'workspace files';
        return { kind: 'file_edit', title: `Edited ${summary}`, detail: summary, currentActivity: `Editing: ${summary}`, isFileEdit: true, status: 'ok' };
      }
      return { kind: 'status', title: `Tool: ${name}`, detail: sanitize(str(info.raw) ?? name), status: 'ok' };
    }
    if (ptype === 'reasoning') {
      const summary = textFrom(payload.summary) ?? str(payload.text) ?? '';
      return summary ? { kind: 'reasoning', title: summary.slice(0, 120), detail: sanitize(summary), currentActivity: `Thinking: ${summary.slice(0, 90)}`, status: 'ok' } : null;
    }
    if (ptype === 'message' && payload.role === 'assistant') {
      const summary = textFrom(payload.content) ?? '';
      return summary ? { kind: 'message', title: 'Subagent message', detail: sanitize(summary), resultSummary: sanitize(summary), currentActivity: 'Subagent sent a message', status: 'ok' } : null;
    }
  }
  if (type === 'event_msg') {
    const subtype = str(payload.type, payload.event) ?? '';
    if (subtype === 'exec_command_begin' || subtype === 'exec_command_end') {
      const command = sanitize(str(payload.command, payload.cmd) ?? 'shell command');
      return { kind: 'command', title: `${subtype.endsWith('begin') ? 'Run' : 'Ran'}: ${command.slice(0, 100)}`, detail: command, currentActivity: subtype.endsWith('begin') ? `Running: ${command.slice(0, 90)}` : `Command finished: ${command.slice(0, 70)}`, isCommand: subtype.endsWith('begin'), status: subtype.endsWith('begin') ? 'running' : 'ok' };
    }
    if (subtype === 'patch_apply_begin' || subtype === 'patch_apply_end') return { kind: 'file_edit', title: 'Applied file patch', currentActivity: 'Editing workspace files', isFileEdit: subtype.endsWith('begin'), status: 'ok' };
    if (subtype === 'agent_reasoning') { const s = str(payload.text, payload.summary) ?? 'Subagent reasoning'; return { kind: 'reasoning', title: s.slice(0, 120), detail: sanitize(s), status: 'ok' }; }
    if (subtype === 'agent_message') { const s = str(payload.message, payload.text) ?? ''; return { kind: 'message', title: 'Subagent message', detail: sanitize(s), resultSummary: sanitize(s), status: 'ok' }; }
    if (subtype === 'task_complete') return { kind: 'status', title: 'Subagent completed', resultSummary: sanitize(str(payload.last_agent_message) ?? ''), completed: true, status: 'ok' };
    if (subtype === 'turn_aborted' || subtype === 'error') return { kind: 'error', title: 'Subagent failed', detail: sanitize(str(payload.message, payload.error) ?? subtype), failed: true, status: 'error' };
  }
  return null;
}

export class SubagentRolloutTracker {
  private readonly home: string;
  private readonly agents = new Map<string, CodexSubagentState>();
  private readonly files = new Map<string, { path: string; offset: number; partial: string }>();
  private timer?: NodeJS.Timeout;
  constructor(private readonly options: { codexHome: string; onUpdate: (subagents: CodexSubagentState[]) => void }) { this.home = resolveCodexHomeDir(options.codexHome); }
  getSnapshot(): CodexSubagentState[] { return [...this.agents.values()].map((a) => ({ ...a, recentActivities: [...a.recentActivities] })); }
  private notify(): void { this.options.onUpdate(this.getSnapshot()); }
  private applyRolloutActivity(agent: CodexSubagentState, parsed: ParsedRolloutActivity): void {
    const ts = new Date().toISOString();
    agent.name = parsed.name ?? agent.name; agent.role = parsed.role ?? agent.role; agent.model = parsed.model ?? agent.model;
    agent.currentActivity = parsed.currentActivity ?? parsed.title; agent.resultSummary = parsed.resultSummary ?? agent.resultSummary;
    if (parsed.isCommand) agent.commandCount++; if (parsed.isFileEdit) agent.fileEditCount++;
    if (parsed.completed) agent.status = 'completed'; if (parsed.failed) agent.status = 'failed';
    if (parsed.completed || parsed.failed) agent.finishedAt = ts;
    agent.updatedAt = ts;
    agent.recentActivities.push({ id: makeId('act'), ts, kind: parsed.kind, title: sanitize(parsed.title), detail: parsed.detail ? sanitize(parsed.detail) : undefined, status: parsed.status });
    agent.recentActivities = agent.recentActivities.slice(-40);
  }
  applyCollabUpdate(update: SubagentCollabUpdate): void {
    const ids = update.ids.length ? update.ids : [];
    const ts = new Date().toISOString();
    for (const id of ids) {
      const perAgent = update.agentUpdates?.[id];
      let agent = this.agents.get(id);
      if (!agent) {
        agent = { id, name: update.name ?? update.role ?? 'Subagent', role: update.role, model: update.model, prompt: update.prompt, status: perAgent?.status ?? update.status ?? 'spawning', currentActivity: `Subagent ${update.tool}`, commandCount: 0, fileEditCount: 0, recentActivities: [], startedAt: ts, updatedAt: ts };
        this.agents.set(id, agent);
      } else {
        agent.name = update.name ?? agent.name; agent.role = update.role ?? agent.role; agent.model = update.model ?? agent.model; agent.prompt = agent.prompt ?? update.prompt;
        const status = perAgent?.status ?? update.status;
        if (status) agent.status = status;
        agent.updatedAt = ts;
      }
      const agentStatus = perAgent?.status ?? update.status;
      const message = perAgent?.message ?? update.message;
      if (message && (perAgent?.message || agentStatus === 'completed' || agentStatus === 'failed')) agent.resultSummary = sanitize(message);
      const detail = message ?? update.prompt;
      agent.recentActivities.push({ id: makeId('act'), ts, kind: agentStatus === 'failed' ? 'error' : 'status', title: `Subagent ${update.tool.replaceAll('_', ' ')}`, detail: detail ? sanitize(detail) : undefined, status: agentStatus === 'failed' ? 'error' : agentStatus === 'completed' || agentStatus === 'closed' ? 'ok' : 'running' });
      agent.recentActivities = agent.recentActivities.slice(-40);
      if (agentStatus === 'completed' || agentStatus === 'failed' || agentStatus === 'closed') agent.finishedAt = ts;
    }
    if (ids.length) { if (!this.timer) this.start(); this.pollNow(); }
    this.notify();
  }
  private findRollout(id: string): string | undefined {
    const sessions = path.join(this.home, 'sessions');
    if (!fs.existsSync(sessions)) return undefined;
    const now = new Date();
    for (let delta = 0; delta <= 1; delta++) {
      const date = new Date(now); date.setDate(date.getDate() - delta);
      const dir = path.join(sessions, String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0'));
      if (!fs.existsSync(dir)) continue;
      const found = fs.readdirSync(dir).find((f) => f.endsWith(`-${id}.jsonl`) || f === `${id}.jsonl`);
      if (found) return path.join(dir, found);
    }
    let visited = 0;
    const walk = (dir: string): string | undefined => {
      if (visited++ > 500) return undefined;
      let entries: fs.Dirent[]; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return undefined; }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isFile() && (entry.name.endsWith(`-${id}.jsonl`) || entry.name === `${id}.jsonl`)) return full;
        if (entry.isDirectory()) { const found = walk(full); if (found) return found; }
      }
      return undefined;
    };
    return walk(sessions);
  }
  pollNow(): void {
    let changed = false;
    for (const [id, agent] of this.agents) {
      let file = this.files.get(id);
      if (!file) {
        const found = this.findRollout(id); if (!found) continue;
        file = { path: found, offset: 0, partial: '' }; this.files.set(id, file); agent.rolloutTracked = true; changed = true;
      }
      let fd: number | undefined;
      try {
        fd = fs.openSync(file.path, 'r'); const size = fs.fstatSync(fd).size; const amount = Math.max(0, size - file.offset);
        if (!amount) continue;
        const buffer = Buffer.alloc(amount); const read = fs.readSync(fd, buffer, 0, amount, file.offset); file.offset += read;
        const chunks = (file.partial + buffer.subarray(0, read).toString('utf8')).split('\n'); file.partial = chunks.pop() ?? '';
        for (const raw of chunks) {
          const parsed = parseCodexRolloutLine(raw); if (!parsed) continue;
          this.applyRolloutActivity(agent, parsed); changed = true;
        }
      } catch { /* Rollout may be rotated or temporarily inaccessible. Retry on next poll. */ }
      finally { if (fd !== undefined) fs.closeSync(fd); }
    }
    if (changed) this.notify();
  }
  start(intervalMs = 600): void { if (this.timer) return; this.timer = setInterval(() => this.pollNow(), intervalMs); this.timer.unref(); }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.pollNow();
    let changed = false;
    for (const [id, file] of this.files) {
      if (!file.partial) continue;
      const parsed = parseCodexRolloutLine(file.partial);
      file.partial = '';
      const agent = this.agents.get(id);
      if (parsed && agent) { this.applyRolloutActivity(agent, parsed); changed = true; }
    }
    if (changed) this.notify();
  }
}
