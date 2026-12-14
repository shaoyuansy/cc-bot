import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api';

/** 轮询只有一个在途请求；换路由取消旧读，连续失败三次后等待刷新或网络恢复。 */
export function useResource<T>(path: string | null, interval = 0, { pauseWhenHidden = false, refreshPath, timeoutMs, quiet = false, refreshKey }: { pauseWhenHidden?: boolean; refreshPath?: string; timeoutMs?: number; quiet?: boolean; refreshKey?: string } = {}) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [loading, setLoading] = useState(Boolean(path));
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [revision, setRevision] = useState(0);
  const activePath = useRef(path);
  const lastBody = useRef<string | undefined>(undefined);
  const refreshRequested = useRef(false);
  const reload = useCallback(() => setRevision(value => value + 1), []);
  const refresh = useCallback(() => { refreshRequested.current = true; reload(); }, [reload]);
  useEffect(() => {
    if (activePath.current !== path) { setData(null); setUpdatedAt(null); lastBody.current = undefined; activePath.current = path; setError(null); }
    if (!quiet) setError(null);
    let requestPath = refreshRequested.current && refreshPath ? refreshPath : path;
    refreshRequested.current = false;
    if (!path || pauseWhenHidden && document.visibilityState === 'hidden') { setLoading(false); return; }
    let disposed = false, failures = 0, timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const read = async () => {
      if (!quiet || lastBody.current === undefined) setLoading(true);
      let rejectedAccess = false;
      try {
        const target = requestPath ?? path;
        requestPath = path;
        const value = await api<T>(target, { signal: controller.signal, timeoutMs });
        if (disposed) return;
        const body = quiet ? JSON.stringify(value) : undefined;
        if (!quiet || lastBody.current !== body) {
          setData(value); setUpdatedAt(Date.now()); lastBody.current = body;
        }
        setError(null); failures = 0;
      } catch (err) {
        if (disposed) return;
        // A new GET must re-authorize a revoked snapshot; retries cannot flash its old data.
        rejectedAccess = err instanceof ApiError && [401,403,404].includes(err.status);
        if (rejectedAccess) { setData(null); lastBody.current = undefined; }
        setError(err instanceof Error ? err : new Error('REQUEST_FAILED')); failures += 1;
      } finally {
        if (!disposed) {
          setLoading(false);
          if (interval && !rejectedAccess) timer = setTimeout(read, interval * 2 ** Math.min(failures, 3));
        }
      }
    };
    void read();
    return () => { disposed = true; controller.abort(); clearTimeout(timer); };
  }, [path, interval, revision, pauseWhenHidden, refreshPath, timeoutMs, quiet, refreshKey]);
  useEffect(() => {
    const visible = () => { if ((interval || quiet && path) && (document.visibilityState === 'visible' || pauseWhenHidden)) reload(); };
    const online = () => { if (path) reload(); };
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('online', online);
    return () => { document.removeEventListener('visibilitychange', visible); window.removeEventListener('online', online); };
  }, [path, interval, reload, pauseWhenHidden, quiet]);
  // 路由切换的清理间隙不展示上一资源的数据、错误或读取状态。
  const current = activePath.current === path;
  return { data: current ? data : null, error: current ? error : null, loading: !!path && (!current || loading), updatedAt: current ? updatedAt : null, refresh };
}

export function useRoute() {
  const [hash, setHash] = useState(() => window.location.hash.slice(1) || '/chat');
  useEffect(() => {
    const update = () => setHash(window.location.hash.slice(1) || '/chat');
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, []);
  return new URL(hash.startsWith('/') ? hash : '/chat', window.location.origin);
}

export function navigate(path: string) { window.location.hash = path; }

export const dateTime = (value?: string | number, precise = false, fullDate = false) => {
  if (!value || !Number.isFinite(new Date(value).getTime())) return '未记录';
  return new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', ...(fullDate ? { year: 'numeric' as const, timeZoneName: 'short' as const } : {}), ...(precise ? { second: '2-digit' as const, fractionalSecondDigits: 3 as const } : {}), hour12: false }).format(new Date(value));
};

export function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  const row = value as Record<string, unknown>;
  for (const key of ['text', 'summary', 'result', 'message', 'detail', 'reason', 'objective', 'title']) {
    if (typeof row[key] === 'string') return row[key] as string;
  }
  return '';
}
