import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import type { Socket } from 'socket.io-client';
import {
  apiFetch, agentSocket, AGENT_STATUS_LABEL, AUTH_CHANGED, errorText, fmtClock, fmtMs, ownAgentSocket, REASON_LABEL, STATUS_LABEL,
  type Agent, type AgentStatus, type Offer,
} from '../api';

export interface ConsoleHandle {
  /** Acepta la oferta que esté sonando. Lo usa "Aceptar en todas a la vez". */
  acceptCurrent: () => Promise<void>;
}

interface ClaimFeedback {
  ok: boolean;
  text: string;
}

/**
 * Consola de un agente: muestra la oferta que está sonando y la llamada activa.
 * - Consola demo (`agent`): el panel pide un token para ese agente; varias consolas en la misma
 *   pantalla simulan varios agentes.
 * - Consola propia (`own`): el agente que inició sesión, identificado por su sesión.
 */
const AgentConsole = forwardRef<ConsoleHandle, { agent?: Agent; own?: boolean; onClose?: () => void }>(({ agent, own, onClose }, ref) => {
  const socketRef = useRef<Socket | null>(null);
  const [info, setInfo] = useState<Agent | undefined>(agent);
  const [state, setState] = useState<'connecting' | 'online' | 'offline'>('connecting');
  const [status, setStatus] = useState<AgentStatus>(agent?.status ?? 'offline');
  const [statusSince, setStatusSince] = useState<string | undefined>(agent?.status_changed_at);
  const [offers, setOffers] = useState<Offer[]>([]);
  const [active, setActive] = useState<Offer | null>(null);
  const [feedback, setFeedback] = useState<ClaimFeedback | null>(null);
  const [now, setNow] = useState(Date.now());
  const offersRef = useRef<Offer[]>([]);
  offersRef.current = offers;

  useEffect(() => {
    let socket: Socket | null = null;
    let cancelled = false;
    const attach = (s: Socket) => {
        socket = s;
        socketRef.current = socket;
        socket.on('connect', () => setState('online'));
        socket.on('disconnect', (reason) => {
          setState('offline');
          // En la consola propia, si el servidor cortó (permisos o sesión), se verifica la sesión y se reconecta.
          if (own && reason === 'io server disconnect' && !cancelled) {
            window.dispatchEvent(new Event(AUTH_CHANGED)); // los permisos pueden haber cambiado
            void apiFetch('/api/auth/me').then(() => !cancelled && s.connect(), () => undefined);
          }
        });
        socket.on('connect_error', () => setState('offline'));
        socket.on('agent.sync', (sync: { agent: Agent; offers: Offer[]; activeCall: Offer | null }) => {
          setInfo(sync.agent);
          setStatus(sync.agent.status);
          setStatusSince(sync.agent.status_changed_at);
          setOffers(sync.offers);
          setActive(sync.activeCall);
        });
        socket.on('agent.updated', (a: Agent) => {
          setStatus(a.status);
          setStatusSince(a.status_changed_at);
        });
        socket.on('call.offer', (offer: Offer) => {
          socket?.emit('offer.delivered', { callId: offer.callId });
          setOffers((prev) => [...prev.filter((o) => o.callId !== offer.callId), offer]);
          setFeedback(null);
        });
        socket.on('call.withdrawn', ({ callId, reason }: { callId: string; reason: string }) => {
          setOffers((prev) => prev.filter((o) => o.callId !== callId));
          if (reason === 'taken') setFeedback({ ok: false, text: 'Otro agente tomó la llamada.' });
          if (reason === 'cancelled') setFeedback({ ok: false, text: 'La llamada se retiró antes de que la tomaras.' });
          if (reason === 'expired') setFeedback({ ok: false, text: 'La llamada dejó de sonar sin respuesta.' });
        });
        socket.on('call.updated', (call: Offer) => {
          if (['assigned', 'connected'].includes(call.status)) setActive(call);
          else setActive((prev) => (prev?.callId === call.callId ? null : prev));
        });
    };
    if (own) attach(ownAgentSocket());
    else if (agent) {
      // Cada consola demo pide un token nuevo para el agente (invalida el anterior).
      apiFetch<{ token: string }>(`/api/agents/${agent.id}/token`, { method: 'POST' })
        .then(({ token }) => {
          if (!cancelled) attach(agentSocket(token));
        })
        .catch((err) => {
          setState('offline');
          if (!cancelled) setFeedback({ ok: false, text: errorText(err) });
        });
    }
    const tick = window.setInterval(() => setNow(Date.now()), 250);
    return () => {
      cancelled = true;
      window.clearInterval(tick);
      socket?.disconnect();
    };
  }, [agent?.id, own]);

  const emit = async (event: string, payload: unknown) => {
    const socket = socketRef.current;
    if (!socket) return { ok: false, reason: 'internal_error' };
    return socket.timeout(10_000).emitWithAck(event, payload).catch(() => ({ ok: false, reason: 'internal_error' }));
  };

  const accept = async (callId: string) => {
    const res = await emit('call.claim', { callId });
    setOffers((prev) => prev.filter((o) => o.callId !== callId));
    setFeedback(res.ok ? { ok: true, text: 'Ganaste la llamada.' } : { ok: false, text: REASON_LABEL[res.reason] ?? res.reason });
  };

  useImperativeHandle(ref, () => ({
    acceptCurrent: async () => {
      const current = offersRef.current[0];
      if (current) await accept(current.callId);
    },
  }));

  const reject = async (callId: string) => {
    await emit('call.reject', { callId });
    setOffers((prev) => prev.filter((o) => o.callId !== callId));
  };

  const changeStatus = async (next: AgentStatus) => {
    const res = await emit('agent.status', { status: next });
    if (!res.ok) setFeedback({ ok: false, text: REASON_LABEL[res.reason] ?? res.reason });
  };

  const hangup = async () => {
    if (active) await emit('call.hangup', { callId: active.callId });
  };

  const offer = offers[0];
  const remaining = offer?.ringDeadline ? Math.max(0, new Date(offer.ringDeadline).getTime() - now) : null;
  const elapsed = (since?: string | null) => (since ? now - new Date(since).getTime() : null);
  const onCallFor = elapsed(active?.assignedAt);
  const waitingFor = status === 'available' ? elapsed(statusSince) : null;

  return (
    <article className={`console console-${status}`} aria-label={`Consola de ${info?.name ?? 'agente'}`}>
      <header className="console-head">
        <div>
          <h3>{info?.name ?? 'Mi consola'}</h3>
          {info && <p className="sub">{info.campaigns.join(', ')}<br />{info.products.join(', ')}</p>}
        </div>
        <span className={`conn conn-${state}`}>{{ connecting: 'Conectando', online: 'En línea', offline: 'Sin conexión' }[state]}</span>
        {onClose && <button className="icon" onClick={onClose} aria-label={`Cerrar consola de ${info?.name ?? 'agente'}`}>×</button>}
      </header>

      <div className="segmented full" role="group" aria-label="Estado del agente">
        {(['available', 'busy', 'offline'] as const).map((s) => (
          <button key={s} aria-pressed={status === s} onClick={() => void changeStatus(s)} disabled={!!active}>
            {AGENT_STATUS_LABEL[s]}
          </button>
        ))}
      </div>

      {active ? (
        <div className="call-card call-active">
          <p className="call-state">{STATUS_LABEL[active.status]}</p>
          <p className="call-from">{active.from}</p>
          <p className="sub">{active.campaign}, {active.product}</p>
          {onCallFor !== null && <p className="timer">En llamada {fmtClock(onCallFor)}</p>}
          <button className="danger" onClick={() => void hangup()}>Colgar</button>
        </div>
      ) : offer ? (
        <div className="call-card call-ringing" role="alert">
          <p className="call-state">Llamada entrante</p>
          <p className="call-from">{offer.from}</p>
          <p className="sub">{offer.campaign}, {offer.product}</p>
          {remaining !== null && <p className="countdown">Deja de sonar en {fmtMs(remaining)}</p>}
          <div className="actions">
            <button className="primary" onClick={() => void accept(offer.callId)}>Aceptar</button>
            <button onClick={() => void reject(offer.callId)}>Rechazar</button>
          </div>
        </div>
      ) : (
        <div className="call-card call-idle">
          <p>{status === 'available' ? 'Esperando llamadas.' : 'Ponte disponible para recibir llamadas.'}</p>
          {waitingFor !== null && <p className="timer">En espera {fmtClock(waitingFor)}</p>}
        </div>
      )}

      {feedback && <p className={`feedback ${feedback.ok ? 'feedback-ok' : 'feedback-bad'}`} role="status">{feedback.text}</p>}
    </article>
  );
});

export function Consoles({ agents }: { agents: Map<string, Agent> }) {
  const [open, setOpen] = useState<string[]>([]);
  const [pick, setPick] = useState('');
  const handles = useRef(new Map<string, ConsoleHandle>());
  const list = [...agents.values()].sort((a, b) => a.name.localeCompare(b.name));
  const closed = list.filter((a) => !open.includes(a.id));

  const acceptAll = async () => {
    // Todas las consolas reclaman a la vez su oferta actual: el backend deja ganar a una sola.
    await Promise.all([...handles.current.values()].map((h) => h.acceptCurrent()));
  };

  return (
    <div className="consoles-view">
      <div className="toolbar">
        <label>
          <span>Abrir consola de</span>
          <select value={pick} onChange={(e) => setPick(e.target.value)}>
            <option value="">Elige un agente</option>
            {closed.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </label>
        <button disabled={!pick} onClick={() => { setOpen((o) => [...o, pick]); setPick(''); }}>Abrir consola</button>
        <button disabled={closed.length === 0} onClick={() => setOpen(list.map((a) => a.id).slice(0, 8))}>Abrir todas</button>
        <button className="primary" disabled={open.length < 2} onClick={() => void acceptAll()}>
          Aceptar en todas a la vez
        </button>
      </div>
      <p className="hint">
        Cada consola es un agente conectado por WebSocket. Para la demo de concurrencia, abre varias consolas, simula
        una llamada y pulsa “Aceptar en todas a la vez”: solo una gana y las demás reciben el motivo.
      </p>
      {open.length === 0 ? (
        <p className="empty">Abre la consola de un agente para que pueda recibir llamadas. Un agente sin consola abierta no está conectado.</p>
      ) : (
        <div className="console-grid">
          {open.map((id) => {
            const agent = agents.get(id);
            if (!agent) return null;
            return (
              <AgentConsole
                key={id}
                agent={agent}
                ref={(h) => { if (h) handles.current.set(id, h); else handles.current.delete(id); }}
                onClose={() => setOpen((o) => o.filter((x) => x !== id))}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Consola del agente que inició sesión: solo la suya, identificada por la sesión. */
export function MyConsole() {
  return (
    <div className="my-console">
      <p className="hint">
        Ponte en Disponible para recibir llamadas. Mantén esta pestaña abierta: si la cierras, dejas de estar conectado.
      </p>
      <AgentConsole own />
    </div>
  );
}
