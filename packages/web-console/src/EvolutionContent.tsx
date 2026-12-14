import { useEffect, useRef, useState } from 'react';
import { RiArrowLeftLine, RiRefreshLine } from '@remixicon/react';
import { ApiError, type EvolutionBody, type EvolutionItem } from './api';
import { dateTime, useResource } from './hooks';
import { Button, EmptyState } from './components/BoardPrimitives';
import {EvolutionEntryMetadata} from './components/EvolutionEntryList';
import { Loading, Notice } from './components/Shared';

/** Explicit, version-bound read. Never persist content or render it as markup. */
export default function EvolutionContent({ item, onClose, onRefreshList }: {
  item: EvolutionItem; onClose: () => void; onRefreshList: () => void;
}) {
  const [view, setView] = useState<'current' | 'changes'>('current');
  const heading = useRef<HTMLHeadingElement>(null);
  const query = useResource<EvolutionBody>(`/evolution/items/${encodeURIComponent(item.id)}?revision=${encodeURIComponent(String(item.revision))}${item.kind === "contact" ? "&kind=contact" : ""}`);
  // Hide cached bodies during every revalidation, including retries after revoked access.
  const body = !query.loading && !query.error ? query.data : null;
  const rawText = body?.current.text;
  // Keep the original file available to the revision viewer, but do not repeat
  // the index description and any legacy title in the current-reading view.
  const currentText = item.kind === 'contact' ? rawText?.replace(/^# [^\r\n]+\r?\n\s*/, '') : item.kind === 'memory'
    ? rawText?.replace(/^(?:# [^\r\n]+\r?\n(?:\r?\n)*)?> [^\r\n]+\r?\n(?:\r?\n)+(?=Summary:)/, '')
    : rawText;
  const code = query.error instanceof ApiError ? query.error.code : '';
  const refreshNeeded = ['EVOLUTION_VERSION_STALE', 'EVOLUTION_ITEM_NOT_FOUND', 'SESSION_PAGE_STALE'].includes(code);
  useEffect(() => { heading.current?.focus(); }, []);
  // The API supplies the complete ordered diff, not a cropped context window.
  let oldLine = 0, newLine = 0;
  const lines = body?.comparison.lines?.map(line => ({...line,
    oldLine: line.type === 'added' ? null : ++oldLine,
    newLine: line.type === 'removed' ? null : ++newLine,
  })) ?? [];
  return <section className={`evolution-content evolution-content--${item.kind}`} aria-labelledby="evolution-content-title">
    <div className="evolution-reader-toolbar"><Button variant="ghost" icon={<RiArrowLeftLine size={16}/>} onClick={onClose}>返回列表</Button><Button variant="ghost" icon={<RiRefreshLine size={16}/>} busy={query.loading} onClick={query.refresh}>刷新内容</Button></div>
    <header className="evolution-content-heading">
      <h2 id="evolution-content-title" ref={heading} tabIndex={-1}>{item.kind === 'memory' ? item.summary || '未填写索引描述' : item.name || '未命名记录'}</h2>
    </header>
    <div className="evolution-reader-tabs"><div className="evolution-content-switch" role="group" aria-label="内容视图">
      <Button variant="ghost" aria-pressed={view === 'current'} onClick={() => setView('current')}>当前内容</Button>
      {item.kind !== "contact" && <Button variant="ghost" aria-pressed={view === 'changes'} onClick={() => setView('changes')}>最近差异</Button>}
    </div><span className="evolution-reader-updated">{body && <>更新于 <time>{dateTime(body.current.updatedAt || undefined)}</time></>}</span></div>
    <div className="evolution-content-body" aria-busy={query.loading}>
      {query.loading ? <Loading>正在读取内容…</Loading> : query.error ? <>
        <Notice read error={query.error} message={code === 'EVOLUTION_BODY_FORBIDDEN' ? '当前内容不可安全展示。请检查读取权限、敏感信息或条目是否仍有效。' : code === 'EVOLUTION_VERSION_STALE' ? '条目已经更新，请重新获取列表后查看最新内容。' : code === 'EVOLUTION_ITEM_NOT_FOUND' ? '条目已不存在或不再可见，请重新获取列表。' : undefined} onRetry={refreshNeeded ? onRefreshList : query.refresh} />

      </> : body && <>
        {body.comparison.basis === 'observed' && <p className="muted">比较范围：上次采集 → 当前</p>}
        {body.redacted && <p role="status" className="muted">敏感信息已隐藏</p>}
        {view === 'current' ? <>{currentText ? <pre className="evolution-plain-text">{currentText}</pre> : <EmptyState title="当前内容为空" />}</>
          : body.comparison.status === 'no_previous' ? <EmptyState title={body.comparison.reason === 'unsafe_previous' ? '上次内容不可安全展示' : '暂无可比较的上次内容'} />
          : <><div className="evolution-diff-summary"><span>新增 {body.comparison.added} 行</span><span>删除 {body.comparison.removed} 行</span></div><p className="evolution-content-meta">上次版本 {String(body.previous?.revision ?? '未记录')} → 最新版本 {String(body.current.revision)}</p>
            {!body.comparison.added && !body.comparison.removed && <p role="status">可展示的内容没有变化。</p>}
            <div className="evolution-diff" role="group" aria-label="最新与上次的逐行差异">{lines.map((line, index) => <div key={index} className={`evolution-diff-line evolution-diff-line--${line.type}`}><span className="evolution-diff-number" data-line="old" aria-hidden="true">{line.oldLine}</span><span className="evolution-diff-number" data-line="new" aria-hidden="true">{line.newLine}</span><span className="evolution-diff-sign" aria-hidden="true">{line.type === 'added' ? '+' : line.type === 'removed' ? '−' : ' '}</span><span><span className="board-sr-only">{line.type === 'added' ? '新增' : line.type === 'removed' ? '删除' : '未变'}：</span>{line.text || '\u00a0'}</span></div>)}</div>
          </>}
      </>}
    </div>
    {item.kind !== "contact" && <footer className="evolution-reader-footer"><EvolutionEntryMetadata item={item}/></footer>}
  </section>;
}
