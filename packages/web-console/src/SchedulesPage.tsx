import { createPortal } from 'react-dom';
import { useEffect, useState } from 'react';
import { RiCalendarScheduleLine, RiHistoryLine } from '@remixicon/react';
import { ApiError, type Page, type ScheduledTask, type ScheduleOccurrence, type ScheduleState } from './api';
import { dateTime, navigate, useResource } from './hooks';
import { EmptyState } from './components/BoardPrimitives';
import { SlidingFilterNav } from './components/SlidingFilterNav';
import { Loading, Notice, Pagination } from './components/Shared';
import { WorkOrigin } from './components/WorkOrigin';
import './styles/schedules.css';

const states: { value: ScheduleState; label: string; empty: string }[] = [
  { value: 'active', label: '启用', empty: '暂无启用的定时任务' },
  { value: 'inactive', label: '停用', empty: '暂无停用的定时任务' },
];
const occurrenceStatusLabel: Record<ScheduleOccurrence['status'], string> = {
  triggered: '已触发', running: '执行中', completed: '已完成', failed: '失败', skipped: '已跳过'
};
const DEFAULT_VISIBLE_OCCURRENCES = 5;
const scheduleDateTime = (value?: string | number) => dateTime(value, false, false);

export default function SchedulesPage({ route, railTarget }: { route: URL; railTarget: HTMLDivElement | null }) {
  const selected = states.find(item => item.value === route.searchParams.get('state')) || states[0];
  const requestedOffset = Number(route.searchParams.get('offset'));
  const offset = Number.isSafeInteger(requestedOffset) && requestedOffset > 0 ? Math.floor(requestedOffset / 20) * 20 : 0;
  const path = `/schedules?state=${selected.value}&offset=${offset}&limit=20`;
  const query = useResource<Page<ScheduledTask> & { offset: number }>(path, 10000, { refreshOn: ['schedules'], quiet: true });
  const forbidden = query.error instanceof ApiError && [401, 403, 404].includes(query.error.status);
  const [denied, setDenied] = useState(false);
  const [selectedSchedule, setSelectedSchedule] = useState<ScheduledTask | null>(null);
  const [visibleOccurrenceCount, setVisibleOccurrenceCount] = useState(DEFAULT_VISIBLE_OCCURRENCES);
  const occurrences = useResource<{ items: ScheduleOccurrence[] }>(selectedSchedule ? `/schedules/${encodeURIComponent(selectedSchedule.id)}/occurrences?limit=50` : null, 10000, { quiet: true });
  useEffect(() => { if (forbidden) setDenied(true); }, [forbidden]);
  useEffect(() => { if (query.data && !query.error) setDenied(false); }, [query.updatedAt]);
  useEffect(() => { setVisibleOccurrenceCount(DEFAULT_VISIBLE_OCCURRENCES); }, [selectedSchedule?.id]);
  const data = forbidden || denied ? null : query.data;
  const changePage = (next: number) => navigate(`/schedules?state=${selected.value}&offset=${next}`);
  useEffect(() => { if (data && data.offset !== offset) changePage(data.offset); }, [data?.offset, offset, selected.value]);
  const occurrenceItems = occurrences.data?.items ?? [];
  const sortedOccurrenceItems = [...occurrenceItems].sort((a, b) => new Date(b.triggeredAt).getTime() - new Date(a.triggeredAt).getTime());
  const visibleOccurrenceItems = sortedOccurrenceItems.slice(0, visibleOccurrenceCount);
  const completedCount = occurrenceItems.filter(item => item.status === 'completed').length;
  const failedCount = occurrenceItems.filter(item => item.status === 'failed').length;

  return <div className="page-content schedules-page">
    <div className="schedules-layout">
      <div className="schedule-main">
        <section className="schedule-list-card" aria-label="定时任务主卡片">
        <div className="list-toolbar"><SlidingFilterNav active={selected.value} label="定时任务状态" items={states.map(item => ({ value: item.value, label: item.label, href: `#/schedules?state=${item.value}` }))} /></div>
        {query.error && <Notice error={query.error} stale={!!data} onRetry={query.refresh} />}
        <section className="task-table-wrap schedule-results" aria-label={`${selected.label}的定时任务`} aria-busy={query.loading}>
          {!data ? query.loading ? <Loading>正在读取定时任务</Loading> : <EmptyState title="定时任务数据不可读" /> : !data.items.length ? <EmptyState title={selected.empty} /> :
            <table className="task-table schedule-table"><caption className="sr-only">定时任务执行计划</caption>
              <thead><tr><th scope="col">任务</th><th scope="col">状态</th><th scope="col">执行计划</th><th scope="col">结果回传</th><th scope="col">{selected.value === 'active' ? '下次触发' : '原计划'}</th><th scope="col" className="schedule-history-heading">执行记录</th></tr></thead>
              <tbody>{data.items.map(task => <tr className={`schedule-row${selectedSchedule?.id === task.id ? ' selected' : ''}`} key={task.id}>
                <td className="schedule-name"><div className="task-name" data-tooltip={task.title}><span className="task-glyph" aria-hidden="true"><RiCalendarScheduleLine size={19} /></span><span className="schedule-title" tabIndex={0} aria-label={task.title || 'δ������ʱ����'}>{task.title || '未命名定时任务'}</span></div></td>
                <td className="schedule-state"><span className={`schedule-badge ${task.state}`}>{states.find(item => item.value === task.state)?.label || '状态未知'}</span></td>
                <td className="schedule-plan" data-label="执行计划">{task.scheduleSummary}</td>
                <td className="schedule-delivery" data-label="结果回传">{task.delivery?.mode === 'silent' ? '仅保留结果' : task.delivery?.mode === 'router' ? '交给 Router 处理' : task.delivery?.mode === 'origin' ? (task.delivery.origin ? <WorkOrigin origin={task.delivery.origin} /> : '回原对话') : '未记录'}</td>
                <td className="schedule-time" data-label={selected.value === 'active' ? '下次触发' : '原计划'}><time dateTime={task.scheduledAt}>{scheduleDateTime(task.scheduledAt)}</time></td>
                <td className="schedule-history" data-label="执行记录"><button type="button" className="schedule-history-button" onClick={() => setSelectedSchedule(task)}><RiHistoryLine size={16} aria-hidden="true" /><span>查看</span></button></td>
              </tr>)}</tbody>
            </table>}
        </section>
        {data && <Pagination offset={data.offset} total={data.total} nextOffset={data.nextOffset} onPage={changePage} loading={query.loading} />}
        </section>
      </div>
      {selectedSchedule && railTarget && createPortal(<aside className="schedule-history-card has-selection" aria-label="schedule execution history">
        <>
          <header className="schedule-history-card-header"><div><h2 tabIndex={0} title={selectedSchedule.title} aria-label={selectedSchedule.title}>{selectedSchedule.title}</h2></div></header>
          <div className="schedule-history-card-body" aria-busy={occurrences.loading}>
            {occurrences.loading && !occurrences.data ? <Loading>正在加载执行记录</Loading> : occurrences.error && !occurrences.data ? <Notice error={occurrences.error} onRetry={occurrences.refresh} /> : !occurrences.data?.items.length ? <EmptyState title="暂无执行记录" /> : <>
              <div className="schedule-drawer-stats" aria-label="执行统计"><span><strong>{occurrenceItems.length}</strong><small>次触发</small></span><span><strong className="success">{completedCount}</strong><small>已完成</small></span><span><strong className={failedCount ? 'danger' : ''}>{failedCount}</strong><small>失败</small></span></div>
              <ol className="schedule-occurrence-list">{visibleOccurrenceItems.map(item => <li key={item.id} className="schedule-occurrence"><span className={`schedule-occurrence-dot ${item.status}`} aria-hidden="true" /><div className="schedule-occurrence-content"><div className="schedule-occurrence-head"><time dateTime={item.triggeredAt}>{scheduleDateTime(item.triggeredAt)}</time><span className={`schedule-occurrence-status ${item.status}`}>{occurrenceStatusLabel[item.status]}</span></div><div className="schedule-occurrence-facts"><div><span>计划</span><b>{scheduleDateTime(item.dueAt)}</b></div><div><span>任务</span><b>{item.taskId ? <a href={`#/tasks/${encodeURIComponent(item.taskId)}`} title={item.taskTitle || item.taskId}>{item.taskTitle || item.taskId.slice(0, 8)}</a> : '未创建'}</b></div></div>{item.detail && <p className="schedule-occurrence-detail" title={item.detail}>{item.detail}</p>}</div></li>)}</ol>{visibleOccurrenceItems.length < sortedOccurrenceItems.length && <button type="button" className="schedule-history-load-more" onClick={() => setVisibleOccurrenceCount(count => Math.min(count + DEFAULT_VISIBLE_OCCURRENCES, sortedOccurrenceItems.length))}>加载更早记录（还有 {sortedOccurrenceItems.length - visibleOccurrenceItems.length} 条）</button>}
            </>}
          </div>
        </>
      </aside>, railTarget)}
    </div>
  </div>;
}











