import { useEffect, useRef, useState } from 'react';
import {
  apiFetch, AUTH_CHANGED, monitorSocket, type Agent, type Call, type Integrity, type LoggedEvent, type Metrics,
} from './api';

/**
 * Estado del panel de monitoreo: carga inicial por REST y actualizaciones en tiempo real por WebSocket.
 * Las llamadas y agentes llegan como filas completas; las estadísticas por agente se refrescan por REST
 * de forma agrupada (como máximo una vez por segundo), porque dependen de agregaciones.
 */
export function useMonitor(access: { monitor: boolean; agents: boolean }) {
  const [calls, setCalls] = useState<Map<string, Call>>(new Map());
  const [agents, setAgents] = useState<Map<string, Agent>>(new Map());
  const [metrics, setMetrics] = useState<Metrics | null>(null);
  const [events, setEvents] = useState<LoggedEvent[]>([]);
  const [integrity, setIntegrity] = useState<Integrity | null>(null);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refreshTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    let alive = true;
    if (!access.monitor && !access.agents) return;

    const loadAgents = async () => {
      const list = await apiFetch<Agent[]>('/api/agents');
      if (alive) setAgents(new Map(list.map((a) => [a.id, a])));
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
      try {
        const [c, m, e, i] = await Promise.all([
          apiFetch<Call[]>('/api/calls?limit=200'),
          apiFetch<Metrics>('/api/metrics'),
          apiFetch<LoggedEvent[]>('/api/events'),
          apiFetch<Integrity>('/api/integrity'),
        ]);
        await loadAgents();
        if (!alive) return;
        setCalls(new Map(c.map((x) => [x.id, x])));
        setMetrics(m);
        setEvents(e);
        setIntegrity(i);
        setError(null);
      } catch (err) {
        if (alive) setError(`No se pudo cargar el panel: ${(err as Error).message}. ¿Está corriendo el backend en el puerto 3000?`);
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
      void loadAll(); // tras una reconexión, se resincroniza todo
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
      setCalls((prev) => {
        const next = new Map(prev);
        next.set(call.id, { ...prev.get(call.id), ...call });
        return next;
      });
      scheduleAgents();
    });
    socket.on('agent.updated', (agent: Agent) => {
      setAgents((prev) => new Map(prev).set(agent.id, { ...prev.get(agent.id), ...agent }));
      scheduleAgents();
    });
    socket.on('metrics', (m: Metrics) => setMetrics(m));
    socket.on('event', (e: LoggedEvent) => setEvents((prev) => [e, ...prev].slice(0, 200)));

    const integrityTimer = window.setInterval(() => {
      void apiFetch<Integrity>('/api/integrity').then((i) => alive && setIntegrity(i)).catch(() => undefined);
    }, 5000);
    // Los minutos que lleva sonando o en cola cambian aunque no haya eventos.
    const tick = window.setInterval(() => setCalls((prev) => new Map(prev)), 1000);

    return () => {
      alive = false;
      socket.disconnect();
      window.clearInterval(integrityTimer);
      window.clearInterval(tick);
      if (refreshTimer.current) window.clearTimeout(refreshTimer.current);
    };
  }, [access.monitor, access.agents]);

  return { calls, agents, metrics, events, integrity, connected, error };
}
