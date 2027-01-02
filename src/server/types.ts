export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

export type CodexProviderType = 'inherit' | 'relay' | 'official';

export type ReworkStrategy = 'auto_resume' | 'always_fresh';

export interface CodexProviderInfo {
  key: string;
  name: string;
  baseUrl?: string;
  wireApi?: string;
  envKey?: string;
}

export interface CodexModelOption {
  id: string;
  displayName: string;
  description?: string;
  defaultReasoningEffort?: string;
  source: 'live_api' | 'codex_cache' | 'codex_config';
}

export interface CodexDiscoveredEnvironment {
  hasConfig: boolean;
  hasAuthFile: boolean;
  activeProviderKey?: string;
  activeProviderName: string;
  activeBaseUrl?: string;
  activeModel?: string;
  activeReasoningEffort?: string;
  inferredProviderType: 'relay' | 'official';
  providers: CodexProviderInfo[];
  cliProfiles: string[];
  cachedModels: CodexModelOption[];
}

export interface CodexConnectionProfile {
  id: string;
  name: string;
  providerName?: string;
  providerType: CodexProviderType;
  description?: string;
  /** Optional Codex CLI `-p <profile>` name (used on initial/fresh_retry exec) */
  codexCliProfile?: string;
  /** Optional isolated CODEX_HOME directory (cleanly separates official OAuth vs relay config) */
  codexHome?: string;
  /** Optional model override (e.g. gpt-5.4, gpt-5.3-codex) */
  model?: string;
  /** Optional base URL override injected via OPENAI_BASE_URL */
  baseUrl?: string;
  /** Optional env variable name holding the API key (mapped to OPENAI_API_KEY for the child process) */
  apiKeyEnv?: string;
  /** Whether to pass --output-schema (official supports fully; relay often safer with false) */
  useOutputSchema: boolean;
  /** How rework rounds are dispatched: try resume with automatic fresh_retry fallback, or always fresh */
  reworkStrategy: ReworkStrategy;
  /** Built-in preset flag */
  builtIn?: boolean;
}

export interface ProfilesConfigFile {
  defaultProfileId: string;
  profiles: CodexConnectionProfile[];
}

export type BrainPhase =
  | 'idle'
  | 'planning'
  | 'dispatching'
  | 'monitoring'
  | 'reviewing'
  | 'waiting_user'
  | 'done';

export type MissionStatus =
  | 'planning'
  | 'running'
  | 'reviewing'
  | 'needs_human'
  | 'completed'
  | 'cancelled';

export type TaskStatus =
  | 'queued'
  | 'codex_running'
  | 'verifying'
  | 'in_review'
  | 'changes_requested'
  | 'approved'
  | 'blocked_max_rounds'
  | 'failed'
  | 'cancelled';

export type RoundMode = 'initial' | 'resume' | 'fresh_retry';

export type CodexRunStatus =
  | 'starting'
  | 'running'
  | 'collecting_evidence'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

export type ReviewVerdict = 'approved' | 'changes_requested' | 'escalate_to_human';

export type IssueSeverity = 'blocker' | 'major' | 'minor';

export interface BrainState {
  phase: BrainPhase;
  message: string;
  updatedAt: string;
}

export interface AcceptanceCriterion {
  id: string;
  text: string;
  status: 'pending' | 'passed' | 'failed';
  note?: string;
}

export interface CodexStructuredReport {
  status?: 'completed' | 'partial' | 'blocked';
  summary?: string;
  files_changed?: string[];
  commands_run?: string[];
  acceptance_self_check?: Array<{
    criterion_id?: string;
    status?: string;
    notes?: string;
  }>;
  risks_or_blockers?: string[];
}

export interface TokenUsage {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  reasoningOutputTokens?: number;
  totalTokens?: number;
}

export type CodexSubagentStatus = 'spawning' | 'running' | 'completed' | 'failed' | 'closed';

export interface CodexSubagentActivity {
  id: string;
  ts: string;
  kind: 'command' | 'file_edit' | 'reasoning' | 'message' | 'status' | 'error';
  title: string;
  detail?: string;
  status?: 'running' | 'ok' | 'warn' | 'error';
}

export interface CodexSubagentState {
  id: string;
  name: string;
  role?: string;
  model?: string;
  prompt?: string;
  status: CodexSubagentStatus;
  currentActivity: string;
  resultSummary?: string;
  commandCount: number;
  fileEditCount: number;
  recentActivities: CodexSubagentActivity[];
  rolloutTracked?: boolean;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
}

export interface CodexRunState {
  status: CodexRunStatus;
  pid?: number;
  profileId?: string;
  profileName?: string;
  providerName?: string;
  providerType?: CodexProviderType;
  model?: string;
  reasoningEffort?: string;
  sandboxMode: SandboxMode;
  useOutputSchema?: boolean;
  fallbackTriggered?: string;
  startedAt: string;
  lastActivityAt?: string;
  finishedAt?: string;
  exitCode?: number | null;
  currentActivity: string;
  lastMessage?: string;
  structuredReport?: CodexStructuredReport;
  tokenUsage?: TokenUsage;
  incrementalTokenUsage?: TokenUsage;
  limitedUntil?: string;
  error?: string;
  subagents?: CodexSubagentState[];
}

export interface FileChangeStat {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked' | 'restored' | 'unknown';
  additions: number;
  deletions: number;
}

export interface VerificationRunResult {
  id: string;
  command: string;
  exitCode: number | null;
  passed: boolean;
  durationMs: number;
  stdoutTail: string;
  stderrTail: string;
  ranAt: string;
}

export interface RoundEvidence {
  isGitRepo: boolean;
  baseHead?: string;
  gitStatusBefore: string[];
  gitStatusAfter: string[];
  filesChanged: FileChangeStat[];
  thisRoundFiles?: string[];
  priorUnchangedCount?: number;
  hygieneWarnings?: string[];
  diffStat: string;
  diffPatchFile?: string;
  collectedAt?: string;
  verificationRuns: VerificationRunResult[];
}

export interface ReviewIssue {
  id: string;
  severity: IssueSeverity;
  file?: string;
  line?: number;
  title: string;
  description: string;
  requiredFix: string;
}

export interface CriterionReviewResult {
  id: string;
  passed: boolean;
  note?: string;
}

export interface ReviewRecord {
  verdict: ReviewVerdict;
  summary: string;
  criteriaResults: CriterionReviewResult[];
  issues: ReviewIssue[];
  takenOverByBrain?: boolean;
  reviewedAt: string;
}

export interface RoundRecord {
  roundNumber: number;
  mode: RoundMode;
  promptSent: string;
  targetFiles?: string[];
  humanNote?: string;
  eventsFile: string;
  codexRun: CodexRunState;
  evidence: RoundEvidence;
  review?: ReviewRecord;
}

export interface TaskRecord {
  id: string;
  index: number;
  title: string;
  description: string;
  acceptanceCriteria: AcceptanceCriterion[];
  executorChecks?: string[];
  targetFiles?: string[];
  status: TaskStatus;
  codexSessionId?: string;
  currentRound: number;
  rounds: RoundRecord[];
  createdAt: string;
  updatedAt: string;
}

export interface MissionConfig {
  maxRoundsPerTask: number;
  sandboxMode: SandboxMode;
  profileId: string;
  model?: string;
  reasoningEffort?: string;
  verificationCommands: string[];
}

export interface MissionRecord {
  id: string;
  title: string;
  goal: string;
  workspacePath: string;
  status: MissionStatus;
  brainState: BrainState;
  config: MissionConfig;
  activeTaskId?: string;
  tasks: TaskRecord[];
  createdAt: string;
  updatedAt: string;
}

export type TimelineActor = 'brain' | 'codex' | 'verifier' | 'human' | 'system';

export type TimelineEventKind =
  | 'status'
  | 'command'
  | 'file_edit'
  | 'reasoning'
  | 'message'
  | 'review'
  | 'verification'
  | 'error';

export interface TimelineEvent {
  id: string;
  ts: string;
  actor: TimelineActor;
  kind: TimelineEventKind;
  title: string;
  detail?: string;
  status?: 'running' | 'ok' | 'warn' | 'error';
  meta?: Record<string, unknown>;
}

export interface MissionSummaryItem {
  id: string;
  title: string;
  workspacePath: string;
  status: MissionStatus;
  brainPhase: BrainPhase;
  completedTasks: number;
  totalTasks: number;
  updatedAt: string;
}

export interface DashboardSnapshot {
  serverTime: string;
  defaultProfileId: string;
  profiles: CodexConnectionProfile[];
  codexEnv: CodexDiscoveredEnvironment;
  missions: MissionSummaryItem[];
  activeMission: MissionRecord | null;
  activeRoundEventCount: number;
}

export interface RoundDetailPayload {
  missionId: string;
  taskId: string;
  roundNumber: number;
  round: RoundRecord;
  events: TimelineEvent[];
  totalEvents: number;
  diffPatch: string;
  diffTruncated: boolean;
}
