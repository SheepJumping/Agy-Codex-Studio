import { ArrowCounterClockwise, Check, CheckCircle, GearSix, Pause, Sparkle } from '@phosphor-icons/react';
import { formatLimitResetTime } from '../plainText';
import type { MissionRecord, TaskRecord } from '../types';

interface Props {
  mission?: MissionRecord;
  activeTask?: TaskRecord;
  inspectedStep?: number;
  onSelectStep?: (step: number) => void;
}

interface Scene {
  step: number;
  progress: string;
  caption: string;
  verdict?: '打回返工' | '熔断转人工' | '执行中断' | '已中止';
  tone?: 'success' | 'warning' | 'danger';
  reworkRound?: number;
}

function describeScene(mission?: MissionRecord, task?: TaskRecord): Scene {
  if (!mission) return { step: 0, progress: '待命', caption: '工坊就绪，等待第一份任务' };

  const phase = mission.brainState.phase;
  const latestRound = task?.rounds.at(-1);
  const run = latestRound?.codexRun;
  if (mission.status === 'completed' || task?.status === 'approved') {
    const takenOver = Boolean(latestRound?.review?.takenOverByBrain);
    return {
      step: 6,
      tone: 'success',
      progress: takenOver ? '主脑接管通过' : '已验收通过',
      caption: takenOver ? '主脑已接管完成并通过验收，任务箱已交付' : '主脑验收通过，任务箱已盖章交付',
    };
  }

  // A failed run can still be "reviewing", and rework can already be "dispatching".
  if (mission.status === 'cancelled' || task?.status === 'cancelled') {
    return { step: 3, tone: 'warning', verdict: '已中止', progress: '已中止', caption: '任务已中止，等待下一步指令' };
  }
  if (task?.status === 'failed') {
    return { step: 3, tone: 'danger', verdict: '执行中断', progress: '执行失败', caption: 'Codex 执行失败' };
  }
  if (task?.status === 'blocked_max_rounds' || phase === 'waiting_user' || mission.status === 'needs_human') {
    return {
      step: 6, tone: task?.status === 'blocked_max_rounds' ? 'danger' : 'warning',
      verdict: '熔断转人工', progress: '当前 · 待拍板', caption: '自动流程已暂停，等待人工决策',
    };
  }
  if (task?.status === 'changes_requested') {
    const reworkRound = task.currentRound + 1;
    return {
      step: 6, tone: 'warning', verdict: '打回返工', reworkRound,
      progress: `当前 · 返工 R${reworkRound}`, caption: '审查未通过 → 正把任务箱送回「3. Codex 制作」返修',
    };
  }
  if (run?.status === 'collecting_evidence') {
    return { step: 4, progress: '当前 · 整理改动', caption: '正在整理 Git 改动与交付证据' };
  }
  if (task?.status === 'verifying') {
    return { step: 4, progress: '当前 · 采证中', caption: '正在核对 Git Diff 与测试结果' };
  }
  if (task?.status === 'in_review' || phase === 'reviewing') {
    return { step: 5, progress: '当前 · 审查中', caption: '主脑正在对照验收标准逐项审查' };
  }
  if (phase === 'dispatching' || run?.status === 'starting') {
    return { step: 2, progress: '当前 · 派发中', caption: '柴犬正在把任务箱送往 Codex 工坊' };
  }
  if (task?.status === 'codex_running') {
    return {
      step: 3, progress: `当前 · 制作 R${task.currentRound}/${mission.config.maxRoundsPerTask}`,
      caption: `Codex 正在执行第 ${task.currentRound} 轮制作`,
    };
  }
  return { step: 1, progress: '当前 · 规划中', caption: '主脑正在拆解任务，绘制执行蓝图' };
}

export function getWorkflowLiveStep(mission?: MissionRecord, task?: TaskRecord): number {
  return describeScene(mission, task).step;
}

function Owl({ reviewLabel }: { reviewLabel?: string }) {
  return (
    <>
      <g transform="translate(-4 -5) scale(.43)" strokeWidth="3.5">
        <path fill="#6599ef" d="M30 75Q22 54 33 22L52 32Q65 28 79 32L98 22Q109 52 100 75Q96 103 65 107Q34 104 30 75Z" />
        <path fill="#eef7ff" d="M38 66Q35 40 65 49Q96 40 94 66L85 100H45Z" />
        {[50, 80].map(x => (
          <g key={x}>
            <circle cx={x} cy="61" r="16" fill="#fff" />
            <circle cx={x + 3} cy="62" r="7" fill="var(--ink)" />
            <circle cx={x + 5} cy="59" r="2.5" fill="#fff" stroke="none" />
            <path d={`M${x - 5} 81h7`} stroke="#ffa49a" strokeWidth="4" />
          </g>
        ))}
        <path fill="#ffbc51" d="M59 72L65 68L71 72L65 80Z" />
        <path fill="#416bc2" d="M36 79Q15 81 23 99Q33 109 47 90Z" />
      </g>
      {reviewLabel ? (
        <>
          <g transform="translate(46 32) scale(.6)"><Crate label={reviewLabel} /></g>
          <g className="wf-lens">
            <path d="M37 18H51L56 38H32Z" fill="#63ebff" opacity=".42" stroke="none" />
            <path d="M31 29L40 20" strokeWidth="4" />
            <circle cx="44" cy="15" r="9" fill="#aff1ff" fillOpacity=".85" strokeWidth="2.5" />
            <path d="M39 14Q40 10 44 10" stroke="white" strokeWidth="2.5" />
          </g>
        </>
      ) : (
        <>
          <path fill="#387ad1" d="M18 26H50L56 42H24Z" />
          <path className="wf-plan" stroke="#fff" d="M25 30H33L36 38H28ZM38 30H44M40 34H47M41 38H49" />
          <g className="wf-pencil">
            <path d="M38 32L40 26L54 11L59 16L44 31Z" fill="#ffcb56" />
            <ellipse cx="50" cy="24" rx="5" ry="4" fill="#6599ef" />
          </g>
        </>
      )}
    </>
  );
}

function Crate({ label }: { label: string }) {
  return (
    <g strokeWidth="2.5">
      <rect x="-21" y="-16" width="42" height="34" rx="4" fill="#ffcf80" />
      <rect x="-23" y="-19" width="46" height="9" rx="2" fill="#f6ad52" />
      <path d="M-5 -18H5V-10H-5Z" fill="#fff2bf" stroke="none" />
      <rect x="-16" y="-7" width="32" height="21" rx="3" fill="#fff9e8" stroke="none" />
      <text y="9" fill="var(--ink)" stroke="none" textAnchor="middle" fontWeight="800" fontSize={label.length > 3 ? 13 : 18}>{label}</text>
    </g>
  );
}

function Courier({ label, reworkRound }: { label: string; reworkRound?: number }) {
  return (
    <g className="wf-courier">
      <g transform={reworkRound ? 'translate(40 35) scale(-.47 .47)' : 'translate(24 35) scale(.47)'}
        fill="#f6a249" strokeWidth="3">
        <path d="M-14 4C-50 11 -41 -25 -25 -18Q-18 -14 -25 -9Q-33 -5 -17 -6Z" fill="#ffe8bc" />
        {[-9, 9].map(x => <rect className="wf-paw" key={x} x={x - 5} y="1" width="11" height="12" rx="5" fill="#fff1d8" />)}
        <rect x="-17" y="-23" width="36" height="30" rx="13" />
        <path d="M-20 -17L-29 -9L-17 -9L-8 -5L17 -16V-22Z" fill="#3c80e9" />
        <g>
          <path d="M-23 -38L-21 -62Q-18 -69 -5 -49M9 -49Q21 -69 23 -60L24 -37" />
          <path d="M-18 -46L-17 -55L-10 -46M14 -46L20 -55L20 -44" fill="#f37e68" stroke="none" />
        </g>
        <path d="M-24 -34C-23 -59 25 -58 26 -34Q33 -13 1 -13Q-32 -13 -24 -34Z" />
        <path fill="#fff3d9" stroke="none" d="M-23 -30Q-13 -24 -2 -30Q8 -38 16 -31L25 -33Q31 -14 1 -14Q-22 -14 -23 -30" />
        <path d="M-10 -35V-32M16 -36V-33" strokeWidth="4" />
        <path d="M-14 -41L-10 -42M13 -42L17 -42" stroke="#fff1d8" strokeWidth="3" />
        <ellipse cx="6" cy="-29" rx="4" ry="2.6" fill="var(--ink)" />
        <path d="M6 -27Q5 -21 0 -24M6 -27Q8 -21 12 -24" fill="none" />
        <path d="M-17 -28L-13 -28" stroke="#ff9986" strokeWidth="3" />
        <ellipse cx="15" cy="-6" rx="8" ry="5" fill="#fff1d8" />
      </g>
      <g transform={reworkRound ? 'translate(17 28) scale(.59)' : 'translate(47 28) scale(.59)'}>
        <Crate label={label} />
        {reworkRound && (
          <g transform="translate(-4 -25) rotate(-8)">
            <rect x="-16" y="-11" width="32" height="22" rx="6" fill="#ffbb34" strokeWidth="2.5" />
            <text y="6" textAnchor="middle" fill="var(--ink)" fontSize="16" fontWeight="800" stroke="none">R{reworkRound}</text>
          </g>
        )}
      </g>
    </g>
  );
}

function Builder() {
  return (
    <>
      <g className="wf-gear" stroke="none"><GearSix x="2" y="6" size={18} color="var(--text-info)" weight="fill" /></g>
      <g transform="translate(-168 -4) scale(.43)" strokeWidth="3.5">
        <path d="M492 99Q503 48 524 60Q543 80 505 106Z" fill="#936049" />
        <path d="M506 73L520 86M515 66L526 76M508 89L525 67" stroke="#603f35" />
        {[441, 491].map(x => <circle key={x} cx={x} cy="43" r="10" fill="#b7764b" />)}
        <path d="M436 61C437 22 494 20 497 60Q516 98 468 104Q417 101 436 61Z" fill="#c78955" />
        <path d="M433 49Q439 19 466 21Q493 21 497 49Z" fill="#ffbf49" />
        <path d="M460 40V23Q467 18 472 23V40" fill="#ffe489" />
        <rect x="427" y="44" width="73" height="8" rx="4" fill="#ffdb72" />
        {[450, 479].map(x => <ellipse key={x} cx={x} cy="65" rx="3" ry="4" fill="var(--ink)" />)}
        <rect x="456" y="81" width="16" height="14" rx="3" fill="#fff" />
        <path d="M464 84V95" />
        <path d="M464 71C439 61 438 91 464 83C489 91 490 61 464 71" fill="#ffe4bd" />
        <ellipse cx="464" cy="71" rx="7" ry="4" fill="var(--ink)" />
      </g>
      <rect x="4" y="37" width="56" height="6" rx="2" fill="#98d7cc" />
      <g className="wf-hammer">
        <path d="M24 35L10 25" strokeWidth="3" />
        <path d="M3 29L12 18L18 23L9 34Z" fill="#98b6da" />
        <ellipse cx="24" cy="35" rx="4" ry="3" fill="#b8764b" />
      </g>
      <text className="wf-spark" x="48" y="19" fontSize="12" fontWeight="800" fill="var(--text-success)" stroke="none">{'<>'}</text>
    </>
  );
}

function Inspector() {
  return (
    <>
      <g fill="#dc9862">
        {[12, 35].map(x => <circle key={x} cx={x} cy="11" r="6" />)}
        <path d="M6 22C6 1 41 1 41 22Q46 42 23 42Q1 42 6 22Z" />
      </g>
      <ellipse cx="23" cy="28" rx="14" ry="10" fill="#ffedcf" stroke="none" />
      <path d="M15 19v2M30 19v2" strokeWidth="3.5" />
      <path d="M20 24h6l-3 3Z" fill="var(--ink)" />
      <path d="M23 27q-2 5-5 2m5-2q2 5 5 2" />
      <rect x="31" y="16" width="29" height="24" rx="3" fill="#233553" />
      <path d="M26 41H61" strokeWidth="3" stroke="#7193bb" />
      <g strokeWidth="2">
        <path d="M35 22h4m-2-2v4m6-2h6" stroke="#6bffc2" />
        <path d="M35 28h4m4 0h9" stroke="#ff9b94" />
        <path className="wf-tests" d="M36 35h18" stroke="#71cdff" strokeWidth="3" />
      </g>
      <circle className="wf-light" cx="56" cy="17" r="4" fill="#64ffc1" />
    </>
  );
}

function Verdict({ scene, label }: { scene: Scene; label: string }) {
  if (scene.reworkRound) return <Courier label={label} reworkRound={scene.reworkRound} />;
  if (scene.verdict) {
    return (
      <>
        <path d="M12 39L23 8Q27 3 31 8L42 39Z" fill="#ff973e" />
        <path d="M21 16H33L35 22H19ZM17 28H37L39 34H15Z" fill="#fff" stroke="none" />
        <rect x="8" y="38" width="38" height="5" rx="2" fill="#ff973e" />
        <circle cx="46" cy="16" r="11" fill="#ffd18a" />
        <Pause x="39" y="9" size={14} color="var(--ink)" weight="fill" stroke="none" />
      </>
    );
  }
  return (
    <>
      <g transform="translate(30 27) scale(.8)"><Crate label={label} /></g>
      <circle cx="46" cy="14" r="10" fill="#09835b" stroke="white" />
      <Check x="39" y="7" size={14} color="white" weight="bold" stroke="none" />
      <g stroke="none" color="#e9a323">
        <Sparkle className="wf-spark" x="2" y="7" size={12} weight="fill" />
        <Sparkle className="wf-spark" x="50" y="29" size={11} weight="fill" />
      </g>
    </>
  );
}

export function WorkflowStage({ mission, activeTask, inspectedStep, onSelectStep }: Props) {
  const scene = describeScene(mission, activeTask);
  const subagents = activeTask?.rounds.at(-1)?.codexRun.subagents ?? [];
  const activeSubagents = subagents.some((agent) => agent.status === 'running' || agent.status === 'spawning');
  const label = activeTask ? `#${activeTask.index + 1}` : '#1';
  const delivered = mission?.tasks.filter(task => task.status === 'approved').length;
  const paused = scene.verdict && !scene.reworkRound;
  const reset = paused && formatLimitResetTime(activeTask?.rounds.at(-1)?.codexRun.limitedUntil);
  const stages = [
    { name: '规划拆解', art: <Owl /> },
    { name: '派单交接', art: <Courier label={label} /> },
    { name: 'Codex 制作', art: <Builder /> },
    { name: '独立采证', art: <Inspector /> },
    { name: '主脑审查', art: <Owl reviewLabel={label} /> },
    { name: scene.verdict ?? '验收交付', art: <Verdict scene={scene} label={label} /> },
  ].map((stage, index) => {
    const step = index + 1;
    if (!mission) return { ...stage, state: 'standby', progress: scene.progress };
    if (step === scene.step) return { ...stage, state: 'current', progress: scene.progress };
    if (step === 5 && (scene.reworkRound || activeTask?.status === 'blocked_max_rounds')) {
      return { ...stage, state: 'warn', progress: '未通过' };
    }
    if (step === 6 && paused) return { ...stage, state: 'warn', progress: '已暂停' };
    if (step < scene.step) return { ...stage, state: 'done', progress: '已完成' };
    return { ...stage, state: 'pending', progress: '待进行' };
  });
  const completed = scene.tone === 'success' ? stages.length : stages.filter(stage => stage.state === 'done').length;

  return (
    <section className="workflow-stage" aria-label="实时协作流" data-tone={scene.tone} data-paused={paused || undefined}>
      <div className="wf-header">
        <strong>{activeTask && `任务 ${label} `}实时协作流</strong>
        <span>已完成 {completed}/{stages.length} 步</span>
        {!!delivered && <span>已交付 {delivered} 箱</span>}
      </div>
      <ol className="wf-track" aria-label="协作阶段">
        {stages.map(({ name, art, state, progress }, index) => (
          <li key={index} data-state={state}>
            {index > 0 && <span className="wf-link" aria-hidden="true"><i /></span>}
            <button type="button" className="wf-stop" disabled={!mission}
              aria-current={state === 'current' ? 'step' : undefined}
              data-inspected={inspectedStep === index + 1 || (!inspectedStep && state === 'current') || (!inspectedStep && scene.step === 6 && index === 5) ? 'true' : undefined}
              onClick={() => onSelectStep?.(index + 1)}>
              <svg className="wf-art" viewBox="0 0 64 46" aria-hidden="true" fill="none"
                stroke="var(--ink)" strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round">
                {art}
              </svg>
              <strong>{index + 1}. {name}</strong>
              {index === 2 && subagents.length > 0 && <span className={`wf-helper-badge${activeSubagents ? ' active' : ''}`}>+{subagents.length} 帮手</span>}
              <span className="wf-tag">
                {state === 'done' && <CheckCircle size={12} weight="fill" aria-hidden="true" />}
                {progress}
              </span>
            </button>
          </li>
        ))}
      </ol>
      <div className="wf-caption" role="status" data-rework={!!scene.reworkRound}>
        {scene.reworkRound && <ArrowCounterClockwise size={14} weight="bold" aria-hidden="true" />}
        {scene.caption}{reset && `，额度预计 ${reset} 恢复`}
      </div>
    </section>
  );
}
