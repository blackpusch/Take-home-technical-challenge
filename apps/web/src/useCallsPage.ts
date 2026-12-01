import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, apiFetch, normalizeCallsResponse, type Call, type CallsPage } from './api';
import { isActiveCallStatus, pickNewerCall } from './monitorSync';

export const PAGE_SIZE = 50;
const MAX_BACKOFF_MS = 60_000;
const BASE_BACKOFF_MS = 1_000;

export type CallFilter = 'active' | 'ended' | 'all';
function mergeVisibleCall(row: Call, update: Call | undefined, filter: CallFilter) {
  if (!update) return row;
  // Un cambio de grupo se publica junto con los nuevos totales y las filas de reemplazo.
  if (filter !== 'all' && isActiveCallStatus(row.status) !== isActiveCallStatus(update.status)) return row;
  return pickNewerCall(row, update);
}

type Position = { filter: CallFilter; page: number };
const firstPage: Position = { filter: 'active', page: 1 };

export function useCallsPage(enabled: boolean) {
  const [view, setView] = useState({
    ...firstPage, total: 0, calls: new Map<string, Call>(), totals: null as Record<CallFilter, number> | null,
  });
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState<Position | null>(null);
  const current = useRef(firstPage);
  const sequence = useRef(0);
  const pending = useRef(false);
  /** Versión monotónica de actualizaciones pendientes: solo avanza syncedVersion al recibir una instantánea válida. */
  const dirtyVersion = useRef(0);
  const syncedVersion = useRef(0);
  const consecutiveFailures = useRef(0);
  const nextRetryAt = useRef(0);
  const updates = useRef(new Map<string, Call>());

  const request = useCallback(async (filter: CallFilter, page: number, background = false) => {
    if (!enabled) return;
    const id = ++sequence.current;
    const targetVersion = dirtyVersion.current;
    pending.current = true;
    updates.current.clear();
    if (!background) {
      setLoading(true);
      setFailed(null);
    }
    try {
      const raw = await apiFetch<Call[] | (CallsPage & { totals: Record<CallFilter, number> })>(
        `/api/calls?status=${filter}&limit=${PAGE_SIZE}&offset=${(page - 1) * PAGE_SIZE}&includeTotal=1&includeTotals=1`,
      );
      if (id !== sequence.current) return;
      const result = normalizeCallsResponse(raw);
      const position = { filter, page: Math.floor((result.offset ?? (page - 1) * PAGE_SIZE) / PAGE_SIZE) + 1 };
      const calls = new Map(result.items.map(call => {
        const live = updates.current.get(call.id);
        return [call.id, mergeVisibleCall(call, live, filter)];
      }));
      const totals = Array.isArray(raw) ? null : raw.totals ?? null;
      current.current = position;
      syncedVersion.current = Math.max(syncedVersion.current, targetVersion);
      consecutiveFailures.current = 0;
      nextRetryAt.current = 0;
      setView({ ...position, calls, totals, total: result.total });
      setFailed(previous => previous?.filter === filter && previous.page === page ? null : previous);
    } catch (err) {
      if (id === sequence.current) {
        consecutiveFailures.current += 1;
        const backoffMs = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * (2 ** (consecutiveFailures.current - 1)));
        const retryAfterMs = err instanceof ApiError && typeof err.retryAfterMs === 'number' ? err.retryAfterMs : 0;
        nextRetryAt.current = Date.now() + Math.max(backoffMs, retryAfterMs);
        setFailed(previous => background && previous ? previous : { filter, page });
      }
    } finally {
      if (id === sequence.current) {
        pending.current = false;
        updates.current.clear();
        setLoading(false);
      }
    }
  }, [enabled]);

  const invalidate = useCallback((call?: Call) => {
    dirtyVersion.current++;
    if (!call) return;
    if (pending.current) updates.current.set(call.id, pickNewerCall(updates.current.get(call.id), call));
    setView(prev => {
      const existing = prev.calls.get(call.id);
      if (!existing) return prev;
      return { ...prev, calls: new Map(prev.calls).set(call.id, mergeVisibleCall(existing, call, prev.filter)) };
    });
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void request(current.current.filter, current.current.page);
    const timer = window.setInterval(() => {
      if (dirtyVersion.current > syncedVersion.current && !pending.current && Date.now() >= nextRetryAt.current) {
        void request(current.current.filter, current.current.page, true);
      }
    }, 500);
    return () => {
      window.clearInterval(timer);
      sequence.current++;
      pending.current = false;
    };
  }, [enabled, request]);

  return { view, request, loading, failed, invalidate };
}
