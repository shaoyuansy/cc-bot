import { RiCheckboxCircleLine, RiGroupLine, RiPulseLine, RiSendPlaneLine, RiErrorWarningLine } from '@remixicon/react';
import type { Task, TaskFollowUpPlan } from '../api';
import { Badge } from './BoardPrimitives';

function ClosedFlag({ size }: { size: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8}
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M5 21V3l14 6-14 6" />
  </svg>;
}

export const taskStates = {
  running: {label: '推进中', icon: RiPulseLine},
  review: {label: '待复核', icon: RiCheckboxCircleLine},
  'follow-up': {label: '待跟进', icon: RiCheckboxCircleLine},
  'peer-wait': {label: '内部协作', icon: RiGroupLine},
  delivered: {label: '已交付', icon: RiSendPlaneLine},
  closed: {label: '已关闭', icon: ClosedFlag},
} as const;

export type TaskState = keyof typeof taskStates;

export function isTaskState(value: string | undefined): value is TaskState {
  return value !== undefined && Object.hasOwn(taskStates, value);
}

type TaskPresentation = { state?: TaskState; detail?: string; followUp?: TaskFollowUpPlan; ledgerGap?: true };
const gapHint = '没有可确认的交付、关闭或跟进记录，需要核对任务去向。';

// Incoming run and control states remain distinct from the task lifecycle.
export function taskPresentation(task: Task): TaskPresentation {
  if (['closed', 'cancelled', 'canceled'].includes(task.state) || task.controlState === 'cancelled') return {state: 'closed'};
  if (task.state === 'delivered') return {state: 'delivered'};
  if (task.state === 'paused' || task.controlState === 'paused') return {ledgerGap: true};
  const plan = task.followUpPlan;
  if (task.pendingFollowUp === true && typeof plan?.action === 'string' && plan.action.trim()
    && typeof plan.owner === 'string' && plan.owner.trim()
    && typeof plan.expectedAt === 'string' && Number.isFinite(Date.parse(plan.expectedAt))) return {state: 'follow-up', followUp: plan};
  if (task.state === 'queued' && task.lifecycleStage === 'attention' && !task.archivedAt) return {ledgerGap: true, detail: '等前置任务，缺少跟进安排'};
  if (task.lifecycleStage === 'recovering') return {state: 'running', detail: '恢复中'};
  if (task.lifecycleStage === 'executing' || !task.lifecycleStage && task.state === 'running') return {state: 'running'};
  if (task.lifecycleStage === 'queued' || !task.lifecycleStage && task.state === 'queued') return {state: 'running', detail: '排队'};
  if (task.lifecycleStage === 'peer-wait') return {state: 'peer-wait'};
  if (task.pendingReview) return {state: 'review'};
  if (task.state === 'recovering') return {state: 'running', detail: '恢复中'};
  if (task.state === 'completed' || task.state === 'interrupted') return {ledgerGap: true};
  return {};
}

export function TaskLifecycleStatus({ presentation, showIcon = false }: { presentation: TaskPresentation; showIcon?: boolean }) {
  return <div className="task-lifecycle-status">
    {presentation.state && <TaskStateBadge state={presentation.state} showIcon={showIcon} />}
    {presentation.ledgerGap && <Badge className="task-ledger-gap" tone="warning" title={presentation.detail ?? gapHint} aria-description={presentation.detail ?? gapHint}>账本断点</Badge>}
    {presentation.detail && <span className="task-lifecycle-detail">{presentation.detail}</span>}
  </div>;
}

const stateClass = (state: TaskState) => `task-state task-state--${state}`;

export function TaskLifecycleGlyph({ presentation }: { presentation: TaskPresentation }) {
  const {state, ledgerGap} = presentation;
  if (ledgerGap) return <span className="task-glyph task-glyph--ledger-gap" aria-hidden="true"><RiErrorWarningLine size={19} /></span>;
  if (!state) return null;
  const Icon = taskStates[state].icon;
  return <span className={`task-glyph ${stateClass(state)}`} aria-hidden="true"><Icon size={19} /></span>;
}

export function TaskStateBadge({ state, showIcon = false }: { state: TaskState; showIcon?: boolean }) {
  const { label, icon: Icon } = taskStates[state];
  return <Badge className={stateClass(state)} tone={state === 'running' ? 'info' : state === 'follow-up' ? 'success' : 'neutral'}>
    {showIcon && state !== 'running' && <span className="task-state-badge-icon" aria-hidden="true"><Icon size={14} /></span>}
    {label}
  </Badge>;
}
