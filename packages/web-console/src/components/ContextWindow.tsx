const kinds = {messages: '消息与摘要', skills: 'Skills', memory: '记忆', systemTools: '系统工具定义', system: '系统提示', tools: '其他工具返回', unclassified: '未分类'};
const unavailableDetails = {
  'not-started': '该会话还没有 Router 运行记录。',
  'task-not-started': '任务会话还未开始。',
  'task-not-loaded': '暂无已保存的上下文记录。',
  'task-history-unavailable': '暂时无法读取已保存的上下文。',
  'not-loaded': '当前进程尚未加载此 Router；加载完成后会自动更新。',
  'awaiting-model-usage': '上下文刚压缩，等待下一次有效的模型响应。',
};
export type ContextWindowSnapshot = {status: string; basis?: string; windowBasis?: string; reason?: keyof typeof unavailableDetails; tokens?: number; contextWindow?: number; modelWindow?: number; sdkWindow?: number; configuredSdkWindow?: number; sdkCompactThreshold?: number; lastAutoCompact?: {at: string; beforeTokens: number; afterTokens?: number}; requestAt?: string; providerCount?: {tokens: number; at: string}; providerInput?: {tokens: number; at: string; sameRequest: boolean}; overflow?: {tokens: number; limit: number}; lastOverflow?: {tokens: number; limit: number; estimatedInputTokens: number; at: string}; categories?: {key: string; tokens: number}[]};
const compact = (n: number) => n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${+(n / 1000).toFixed(1)}k` : String(n);

export function ContextWindow({snapshot, loading, task = false}: {snapshot?: ContextWindowSnapshot; loading: boolean; task?: boolean}) {
  const total = snapshot?.tokens, window = snapshot?.contextWindow;
  const request = snapshot?.basis === 'router-request-estimate' || snapshot?.basis === 'work-request-estimate';
  const provider = snapshot?.providerInput;
  const sdk = snapshot?.basis === "last-provider-input" || snapshot?.basis === 'sdk-session-estimate';
  const lastCompact = snapshot?.lastAutoCompact;
  const sdkWindow = snapshot?.configuredSdkWindow ?? snapshot?.sdkWindow;
  const clock = (iso: string) => new Date(iso).toLocaleTimeString('zh-CN', {timeZone: 'Asia/Shanghai', hour12: false});
  const committed = task && snapshot?.basis === 'pi-committed-context-estimate';
  const hasWindow = !sdk && Number.isSafeInteger(window) && window! > 0;
  const ready = snapshot?.status === 'ready' && Number.isSafeInteger(total) && total! > 0 && (hasWindow || committed || sdk);
  const categories = ready ? snapshot.categories ?? [] : [];
  const sum = categories.reduce((n,row) => n + row.tokens, 0);
  const valid = ready && categories.every(row => Object.hasOwn(kinds, row.key) && Number.isSafeInteger(row.tokens) && row.tokens > 0) && sum <= total! && new Set(categories.map(row => row.key)).size === categories.length;
  const rows = valid ? categories.map(row => ({...row})) : [];
  if (valid && sum < total!) {
    const unknown = rows.find(row => row.key === 'unclassified');
    if (unknown) unknown.tokens += total! - sum;
    else rows.push({key:'unclassified',tokens:total! - sum});
  }
  // Never fabricate free space when usage is unknown, or let an overflow grow
  // the chart beyond its frame. Text retains the actual over-window estimate.
  const available = valid && hasWindow ? Math.max(0, window! - total!) : 0;
  const exact = valid ? [
    `${snapshot.providerCount ? '本次供应商预检' : request ? '最近请求估算' : '当前会话'} ${total!.toLocaleString('zh-CN')} tokens`,
    hasWindow && `窗口上限 ${window!.toLocaleString('zh-CN')} tokens`,
    hasWindow && snapshot.modelWindow && snapshot.modelWindow > window! && `模型窗口 ${snapshot.modelWindow.toLocaleString('zh-CN')} tokens`,
  ].filter(Boolean).join('；') : undefined;
  const percent = (n: number) => `${(n / window! * 100).toFixed(1)}%`;
  return <section className={task ? "detail-section context-window task-context-window" : "rail-section context-window"} aria-label="上下文窗口">
    <div className="context-window-heading">
      <h3>上下文窗口</h3><span className="context-window-summary" title={exact}>{valid ? `${compact(total!)}${hasWindow ? ` / ${compact(window!)} (${+(total! / window! * 100).toFixed(1)}%)` : ' tokens'}` : '—'}</span>
    </div>
    {valid && !task && !request && !sdk && <small className="context-window-estimate">会话估算 · 等待请求统计</small>}
    {valid && (request || sdk) && <div className="context-window-measurements">
      {snapshot.requestAt && <small className="context-window-estimate">{snapshot.providerCount ? '本次供应商预检' : snapshot.basis === 'last-provider-input' ? '最近一次供应商实际输入' : sdk ? '当前用量估算' : '本次发送估算'} · {clock(snapshot.providerCount?.at ?? snapshot.requestAt)}</small>}
      {provider && <small className="context-window-estimate" title={`${provider.tokens.toLocaleString('zh-CN')} tokens`}>{provider.sameRequest ? '本次供应商实际输入' : '上一成功请求实际输入'}：{compact(provider.tokens)} · {clock(provider.at)}</small>}
      {!snapshot.overflow && snapshot.lastOverflow && <small className="context-window-estimate" title={`${snapshot.lastOverflow.estimatedInputTokens.toLocaleString('zh-CN')} / ${snapshot.lastOverflow.tokens.toLocaleString('zh-CN')} / ${snapshot.lastOverflow.limit.toLocaleString('zh-CN')} tokens`}>上次供应商拒绝：当次估算 {compact(snapshot.lastOverflow.estimatedInputTokens)}，实报 {compact(snapshot.lastOverflow.tokens)} / {compact(snapshot.lastOverflow.limit)} · {clock(snapshot.lastOverflow.at)}</small>}
      {snapshot.overflow && <small className="context-window-estimate" title={`${snapshot.overflow.tokens.toLocaleString('zh-CN')} / ${snapshot.overflow.limit.toLocaleString('zh-CN')} tokens`}>供应商拒绝：{compact(snapshot.overflow.tokens)} / {compact(snapshot.overflow.limit)}</small>}
    </div>}
    {valid && committed && <p className="rail-empty">已保存上下文估算{snapshot.windowBasis === 'current-model-config' ? ' · 上限按当前模型配置' : ' · 未知窗口上限'}</p>}
    {(sdkWindow || lastCompact) && <div className="context-window-measurements">
      {lastCompact && <small className="context-window-estimate" title={`压缩前 ${lastCompact.beforeTokens.toLocaleString('zh-CN')} tokens`}>最近自动压缩：{compact(lastCompact.beforeTokens)}{lastCompact.afterTokens ? ` → ${compact(lastCompact.afterTokens)}` : ''} · {clock(lastCompact.at)}</small>}
      {sdkWindow && <small className="context-window-estimate">SDK 配置窗口：{compact(sdkWindow)}{snapshot?.sdkCompactThreshold ? ` · 本地压缩水位 ${compact(snapshot.sdkCompactThreshold)}` : ''}（不是供应商上限）</small>}
    </div>}
    {valid && (hasWindow || sdk && rows.length > 0) && <div className="context-window-bar" role="img" aria-label={hasWindow ? `上下文占用 ${percent(total!)}，可用 ${percent(available)}` : "已用上下文构成"}>
          {rows.map((row,index) => <i key={`${row.key}-${index}`} className={`context-color-${row.key}`} style={{width:`${row.tokens / Math.max(hasWindow ? window! : total!, total!) * 100}%`}}/>)}
        </div>}
    <div>
      {valid ? <div className="context-window-legend">
        {!sdk && rows.some(row => row.key !== 'unclassified') && <small className="context-window-estimate">分项为估算</small>}
        {rows.map((row,index) => <div className="context-window-row" key={`${row.key}-${index}`}><i className={`context-color-${row.key}`}/><span>{kinds[row.key as keyof typeof kinds]}</span><span className="context-window-tokens">{compact(row.tokens)}</span><span className="context-window-percent">{hasWindow ? percent(row.tokens) : ''}</span></div>)}
        {hasWindow && <div className="context-window-row"><i className="context-color-available"/><span>可用空间</span><span className="context-window-tokens">{compact(available)}</span><span className="context-window-percent">{percent(available)}</span></div>}
      </div> : <p className="rail-empty">{loading ? '读取中…' : '暂无可靠的上下文计数'}{!loading && snapshot?.status === 'unavailable' && snapshot.reason && Object.hasOwn(unavailableDetails, snapshot.reason) && <><br/>{unavailableDetails[snapshot.reason]}</>}</p>}
    </div>
  </section>;
}
