import { useCallsPage } from './useCallsPage';
import { useEffect, useRef, useState } from 'react';
import {
  apiFetch, AUTH_CHANGED, monitorSocket,
  type Agent, type Call, type Integrity, type LoggedEvent, type Metrics,
} from './api';
import {
  mergeAgentsSnapshot, mergeEventsSnapshot,
} from './monitorSync';

export interface CallTotals {
  active: number;
  ended: number;
  all: number;
}

/**
 * Estado del panel de monitoreo: carga inicial por REST y actualizaciones en tiempo real por WebSocket.
 * Las instantáneas REST llevan un reloj lógico para nunca pisar actualizaciones más recientes del socket.
 */
export function useMonitor(access: { monitor: boolean; agents: boolean }) {
  const callsPage = useCallsPage(access.monitor);
  const { invalidate } = callsPage;
  const [, redrawTimers] = useState(0);
  const [agents, setAgents] = useState<Map<string, Agent>>(new Map());
  const [metrics, setMetrics] = useState<Metrics | null>(null);
  const [events, setEvents] = useState<LoggedEvent[]>([]);
  const [integrity, setIntegrity] = useState<Integrity | null>(null);
  const [connected, setConnected] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refreshTimer = useRef<number | undefined>(undefined);
  const clockRef = useRef(0);
  const loadSeqRef = useRef(0);
  const agentsSeqRef = useRef(0);
  const agentTouchedAt = useRef(new Map<string, number>());
  const metricsTouchedAt = useRef(0);

  useEffect(() => {
    let alive = true;
    if (!access.monitor && !access.agents) return;

    const loadAgents = async () => {
      const seq = ++agentsSeqRef.current;
      const snapClock = ++clockRef.current;
      const list = await apiFetch<Agent[]>('/api/agents');
      if (!alive || seq < agentsSeqRef.current) return;
      setAgents((prev) => mergeAgentsSnapshot(prev, list, agentTouchedAt.current, snapClock));
    };

    const scheduleAgents = () => {
      if (refreshTimer.current) return;
      refreshTimer.current = window.setTimeout(() => {
        refreshTimer.current = undefined;
        void loadAgents().catch(() => undefined);
      }, 1000);
    };

    const loadAll = async () => {
      if (!access.monitor) {
        // Sin permiso de monitoreo (por ejemplo, solo consolas demo): basta la lista de agentes.
        await loadAgents().catch(() => undefined);
        return;
      }
      const seq = ++loadSeqRef.current;
      const snapClock = ++clockRef.current;
      setSyncing(true);
      try {
        const [m, e, i] = await Promise.all([
          apiFetch<Metrics>('/api/metrics'),
          apiFetch<LoggedEvent[]>('/api/events'),
          apiFetch<Integrity>('/api/integrity'),
        ]);
        await loadAgents();
        if (!alive || seq < loadSeqRef.current) return;

        if (metricsTouchedAt.current <= snapClock) setMetrics(m);
        setEvents((prev) => mergeEventsSnapshot(prev, e, 200));
        setIntegrity(i);
        setError(null);
      } catch (err) {
        if (alive && seq === loadSeqRef.current) {
          setError(`No se pudo cargar el panel: ${(err as Error).message}. ¿Está corriendo el backend en el puerto 3000?`);
        }
      } finally {
        if (alive && seq === loadSeqRef.current) setSyncing(false);
      }
    };

    void loadAll();
    if (!access.monitor) {
      const poll = window.setInterval(() => void loadAgents().catch(() => undefined), 5000);
      return () => {
        alive = false;
        window.clearInterval(poll);
      };
    }

    const socket = monitorSocket();
    socket.on('connect', () => {
      setConnected(true);
      invalidate();
      void loadAll(); // tras una reconexión, se resincroniza sin pisar eventos posteriores
    });
    socket.on('disconnect', (reason) => {
      setConnected(false);
      // El servidor cortó el socket: permisos cambiados o sesión revocada. Si la sesión sigue
      // válida se reconecta (y se vuelve a autorizar); si no, apiFetch avisa y se vuelve al login.
      if (reason === 'io server disconnect') {
        window.dispatchEvent(new Event(AUTH_CHANGED)); // los permisos pueden haber cambiado
        void apiFetch('/api/auth/me').then(() => alive && socket.connect(), () => undefined);
      }
    });
    socket.on('connect_error', () => setConnected(false));
    socket.on('call.updated', (call: Call) => {
      invalidate(call);
      scheduleAgents();
    });
    socket.on('agent.updated', (agent: Agent) => {
      const stamp = ++clockRef.current;
      agentTouchedAt.current.set(agent.id, stamp);
      setAgents((prev) => new Map(prev).set(agent.id, { ...prev.get(agent.id), ...agent }));
      scheduleAgents();
    });
    socket.on('metrics', (m: Metrics) => {
      metricsTouchedAt.current = ++clockRef.current;
      setMetrics(m);
    });
    socket.on('event', (e: LoggedEvent) => {
      setEvents((prev) => mergeEventsSnapshot(prev, [e], 200));
    });

    const integrityTimer = window.setInterval(() => {
      void apiFetch<Integrity>('/api/integrity').then((i) => alive && setIntegrity(i)).catch(() => undefined);
    }, 5000);
    // Los minutos que lleva sonando o en cola cambian aunque no haya eventos.
    const tick = window.setInterval(() => redrawTimers(t => t + 1), 1000);

    return () => {
      alive = false;
      socket.disconnect();
      window.clearInterval(integrityTimer);
      window.clearInterval(tick);
      if (refreshTimer.current) window.clearTimeout(refreshTimer.current);
    };
  }, [access.monitor, access.agents, invalidate]);

  return {
    calls: callsPage.view.calls,
    callTotals: callsPage.view.totals,
    callsPage,
    agents,
    metrics,
    events,
    integrity,
    connected,
    syncing,
    error,
    upsertCall: invalidate,
  };
}
