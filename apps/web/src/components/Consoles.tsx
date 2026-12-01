import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import type { Socket } from 'socket.io-client';
import {
  apiFetch, agentSocket, AGENT_STATUS_LABEL, AUTH_CHANGED, errorText, fmtClock, fmtMs, ownAgentSocket, REASON_LABEL, STATUS_LABEL,
  type Agent, type AgentStatus, type Offer,
} from '../api';

export const MAX_CONSOLES = 8;

/** Calcula qué consolas quedan abiertas al pulsar "Abrir todas" sin cerrar ninguna ya abierta. */
export function mergeOpenConsoles(currentOpen: string[], sortedAgentIds: string[], max = MAX_CONSOLES): string[] {
  const remainingSlots = Math.max(0, max - currentOpen.length);
  if (remainingSlots === 0) return currentOpen;
  const openSet = new Set(currentOpen);
  const toAdd = sortedAgentIds.filter((id) => !openSet.has(id)).slice(0, remainingSlots);
  return [...currentOpen, ...toAdd];
}

export interface ConsoleHandle {
  /** Acepta la oferta que esté sonando. Lo usa "Aceptar en todas a la vez". */
  acceptCurrent: () => Promise<void>;
}

interface ClaimFeedback {
  ok: boolean;
  text: string;
}

interface AgentSyncPayload {
  agent: Agent;
  offers: Offer[];
  activeCall: Offer | null;
}

type AckResult<T = { ok: boolean; reason?: string; call?: Offer }> =
  | { kind: 'ack'; data: T }
  | { kind: 'timeout' }
  | { kind: 'disconnected' };

type OfferActionState = {
  callId: string;
  mode: 'accepting' | 'rejecting' | 'verifying' | 'unverified';
};

type HangupState = 'idle' | 'ending' | 'verifying' | 'pending';

const DEFINITIVE_CLAIM_FAILURES = new Set([
  'already_taken',
  'call_not_ringing',
  'not_offered',
  'call_not_found',
]);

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
  const [offerAction, setOfferAction] = useState<OfferActionState | null>(null);
  const [hangupState, setHangupState] = useState<HangupState>('idle');
  const [now, setNow] = useState(Date.now());
  const offersRef = useRef<Offer[]>([]);
  offersRef.current = offers;

  const applySync = (sync: AgentSyncPayload) => {
    setInfo(sync.agent);
    setStatus(sync.agent.status);
    setStatusSince(sync.agent.status_changed_at);
    setOffers(sync.offers);
    setActive(sync.activeCall);
    setOfferAction(null);
    if (!sync.activeCall) setHangupState('idle');
  };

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
      socket.on('agent.sync', (sync: AgentSyncPayload) => {
        applySync(sync);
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
        setOfferAction((prev) => (prev?.callId === callId ? null : prev));
        if (reason === 'taken') setFeedback({ ok: false, text: 'Otro agente tomó la llamada.' });
        if (reason === 'cancelled') setFeedback({ ok: false, text: 'La llamada se retiró antes de que la tomaras.' });
        if (reason === 'expired') setFeedback({ ok: false, text: 'La llamada dejó de sonar sin respuesta.' });
      });
      socket.on('call.updated', (call: Offer) => {
        if (['assigned', 'connected'].includes(call.status)) {
          setActive(call);
          setHangupState('idle');
        } else {
          setActive((prev) => {
            if (prev?.callId === call.callId) {
              setHangupState('idle');
              return null;
            }
            return prev;
          });
        }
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

  const emit = async <T = { ok: boolean; reason?: string; call?: Offer }>(
    event: string,
    payload: unknown,
    timeoutMs = 10_000,
  ): Promise<AckResult<T>> => {
    const socket = socketRef.current;
    if (!socket || !socket.connected) return { kind: 'disconnected' };
    try {
      const data = await socket.timeout(timeoutMs).emitWithAck(event, payload);
      return { kind: 'ack', data: data as T };
    } catch {
      return { kind: 'timeout' };
    }
  };

  const syncWithServer = async (): Promise<AgentSyncPayload | null> => {
    const res = await emit<{ ok: boolean } & Partial<AgentSyncPayload>>('agent.sync', {}, 5_000);
    if (res.kind === 'ack' && res.data.ok && res.data.agent) {
      const snap: AgentSyncPayload = {
        agent: res.data.agent,
        offers: res.data.offers ?? [],
        activeCall: res.data.activeCall ?? null,
      };
      applySync(snap);
      return snap;
    }
    return null;
  };

  const verifyOffer = async (callId: string) => {
    setOfferAction({ callId, mode: 'verifying' });
    setFeedback({ ok: false, text: 'Verificando la oferta con el servidor…' });
    const snap = await syncWithServer();
    if (!snap) {
      setOfferAction({ callId, mode: 'unverified' });
      setFeedback({ ok: false, text: 'No se pudo confirmar el estado de la oferta. Verifica tu conexión.' });
      return;
    }
    if (snap.activeCall?.callId === callId) {
      setOfferAction(null);
      setFeedback({ ok: true, text: 'Ganaste la llamada.' });
    } else if (snap.offers.some((o) => o.callId === callId)) {
      setOfferAction(null);
      setFeedback({ ok: false, text: 'La oferta sigue vigente. Puedes aceptarla o rechazarla.' });
    } else {
      setOfferAction(null);
      setFeedback({ ok: false, text: 'La oferta ya no está disponible.' });
    }
  };

  const accept = async (callId: string) => {
    if (offerAction?.callId === callId && offerAction.mode !== 'unverified') return;
    setOfferAction({ callId, mode: 'accepting' });
    const res = await emit('call.claim', { callId });
    if (res.kind !== 'ack') {
      await verifyOffer(callId);
      return;
    }
    if (res.data.ok) {
      setOffers((prev) => prev.filter((o) => o.callId !== callId));
      if (res.data.call) setActive(res.data.call);
      setOfferAction(null);
      setFeedback({ ok: true, text: 'Ganaste la llamada.' });
      return;
    }
    const reason = res.data.reason ?? 'internal_error';
    if (DEFINITIVE_CLAIM_FAILURES.has(reason)) {
      setOffers((prev) => prev.filter((o) => o.callId !== callId));
      setOfferAction(null);
      setFeedback({ ok: false, text: REASON_LABEL[reason] ?? reason });
      return;
    }
    // Resultado incierto o error interno: verificamos en el servidor antes de descartar la oferta.
    await verifyOffer(callId);
  };

  useImperativeHandle(ref, () => ({
    acceptCurrent: async () => {
      const current = offersRef.current[0];
      if (current) await accept(current.callId);
    },
  }));

  const reject = async (callId: string) => {
    if (offerAction?.callId === callId && offerAction.mode !== 'unverified') return;
    setOfferAction({ callId, mode: 'rejecting' });
    const res = await emit('call.reject', { callId });
    if (res.kind !== 'ack') {
      await verifyOffer(callId);
      return;
    }
    if (res.data.ok) {
      setOffers((prev) => prev.filter((o) => o.callId !== callId));
      setOfferAction(null);
      setFeedback({ ok: true, text: 'Oferta rechazada.' });
      return;
    }
    if (res.data.reason === 'not_offered') {
      setOffers((prev) => prev.filter((o) => o.callId !== callId));
      setOfferAction(null);
      setFeedback({ ok: false, text: REASON_LABEL.not_offered });
      return;
    }
    // Fallo recuperable del servidor: mantenemos la oferta visible para no ocultarla sin confirmación.
    setOfferAction(null);
    setFeedback({ ok: false, text: 'No se pudo rechazar la oferta. Intenta de nuevo.' });
  };

  const changeStatus = async (next: AgentStatus) => {
    const res = await emit('agent.status', { status: next });
    if (res.kind !== 'ack') {
      setFeedback({ ok: false, text: 'No se pudo cambiar el estado. Verifica tu conexión.' });
      return;
    }
    if (!res.data.ok) setFeedback({ ok: false, text: REASON_LABEL[res.data.reason ?? ''] ?? res.data.reason ?? 'Error' });
  };

  const verifyHangup = async (callId: string) => {
    setHangupState('verifying');
    setFeedback({ ok: false, text: 'Verificando si la llamada terminó…' });
    const snap = await syncWithServer();
    if (!snap) {
      setHangupState('pending');
      setFeedback({ ok: false, text: 'No se pudo confirmar si la llamada terminó. Verifica el estado antes de repetir.' });
      return;
    }
    if (snap.activeCall?.callId === callId) {
      setHangupState('idle');
      setFeedback({ ok: false, text: 'La llamada sigue activa en el servidor. Puedes volver a colgar.' });
    } else {
      setHangupState('idle');
      setFeedback({ ok: true, text: 'Llamada finalizada.' });
    }
  };

  const hangup = async () => {
    if (!active || hangupState === 'ending' || hangupState === 'verifying') return;
    const callId = active.callId;
    setHangupState('ending');
    const res = await emit('call.hangup', { callId });
    if (res.kind !== 'ack') {
      await verifyHangup(callId);
      return;
    }
    if (res.data.ok) {
      setHangupState('idle');
      setFeedback({ ok: true, text: 'Llamada finalizada.' });
      return;
    }
    if (res.data.reason === 'not_your_active_call') {
      await verifyHangup(callId);
      return;
    }
    setHangupState('idle');
    setFeedback({ ok: false, text: REASON_LABEL[res.data.reason ?? ''] ?? 'No se pudo colgar la llamada. Intenta de nuevo.' });
  };

  const offer = offers[0];
  const remaining = offer?.ringDeadline ? Math.max(0, new Date(offer.ringDeadline).getTime() - now) : null;
  const elapsed = (since?: string | null) => (since ? now - new Date(since).getTime() : null);
  const onCallFor = elapsed(active?.assignedAt);
  const waitingFor = status === 'available' ? elapsed(statusSince) : null;
  const currentOfferAction = offer && offerAction?.callId === offer.callId ? offerAction.mode : null;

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
          {hangupState === 'pending' ? (
            <button type="button" onClick={() => void verifyHangup(active.callId)}>
              Verificar estado
            </button>
          ) : (
            <button
              className="danger"
              disabled={hangupState === 'ending' || hangupState === 'verifying'}
              onClick={() => void hangup()}
            >
              {hangupState === 'ending'
                ? 'Finalizando…'
                : hangupState === 'verifying'
                  ? 'Verificando…'
                  : 'Colgar'}
            </button>
          )}
        </div>
      ) : offer ? (
        <div className="call-card call-ringing" role="region" aria-label="Llamada entrante">
          {/* Solo la llegada de la oferta usa role="alert": el temporizador queda fuera para no interrumpir al lector. */}
          <div className="offer-alert" role="alert">
            <p className="call-state">Llamada entrante</p>
            <p className="call-from">{offer.from}</p>
            <p className="sub">{offer.campaign}, {offer.product}</p>
          </div>
          {remaining !== null && (
            <p className="countdown" aria-live="off">Deja de sonar en {fmtMs(remaining)}</p>
          )}
          {currentOfferAction === 'verifying' && (
            <p className="sub" role="status">Verificando la oferta…</p>
          )}
          <div className="actions">
            {currentOfferAction === 'unverified' ? (
              <button type="button" className="primary" onClick={() => void verifyOffer(offer.callId)}>
                Verificar la oferta
              </button>
            ) : (
              <>
                <button
                  className="primary"
                  disabled={currentOfferAction !== null}
                  onClick={() => void accept(offer.callId)}
                >
                  {currentOfferAction === 'accepting' ? 'Aceptando…' : 'Aceptar'}
                </button>
                <button
                  disabled={currentOfferAction !== null}
                  onClick={() => void reject(offer.callId)}
                >
                  {currentOfferAction === 'rejecting' ? 'Rechazando…' : 'Rechazar'}
                </button>
              </>
            )}
          </div>
        </div>
      ) : (
        <div className="call-card call-idle">
          <p>{status === 'available' ? 'Esperando llamadas.' : 'Ponte disponible para recibir llamadas.'}</p>
          {waitingFor !== null && <p className="timer">En espera {fmtClock(waitingFor)}</p>}
        </div>
      )}

      {feedback && (
        <p className={`feedback ${feedback.ok ? 'feedback-ok' : 'feedback-bad'}`} role={feedback.ok ? 'status' : 'alert'}>
          {feedback.text}
        </p>
      )}
    </article>
  );
});

export function Consoles({ agents }: { agents: Map<string, Agent> }) {
  const [open, setOpen] = useState<string[]>([]);
  const [pick, setPick] = useState('');
  const handles = useRef(new Map<string, ConsoleHandle>());
  const list = [...agents.values()].sort((a, b) => a.name.localeCompare(b.name));
  const closed = list.filter((a) => !open.includes(a.id));
  const atLimit = open.length >= MAX_CONSOLES;

  const acceptAll = async () => {
    // Todas las consolas reclaman a la vez su oferta actual: el backend deja ganar a una sola.
    await Promise.all([...handles.current.values()].map((h) => h.acceptCurrent()));
  };

  const openPicked = () => {
    if (!pick || atLimit) return;
    setOpen((o) => (o.includes(pick) || o.length >= MAX_CONSOLES ? o : [...o, pick]));
    setPick('');
  };

  const openAll = () => {
    setOpen((prev) => mergeOpenConsoles(prev, list.map((a) => a.id), MAX_CONSOLES));
  };

  return (
    <div className="consoles-view">
      <div className="toolbar">
        <label>
          <span>Abrir consola de</span>
          <select value={pick} onChange={(e) => setPick(e.target.value)} disabled={atLimit}>
            <option value="">Elige un agente</option>
            {closed.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </label>
        <button disabled={!pick || atLimit} onClick={openPicked}>Abrir consola</button>
        <button disabled={closed.length === 0 || atLimit} onClick={openAll}>
          Abrir todas (máx. {MAX_CONSOLES})
        </button>
        <button className="primary" disabled={open.length < 2} onClick={() => void acceptAll()}>
          Aceptar en todas a la vez
        </button>
        <span className="console-limit" role="status">
          Abiertas: {open.length} / {MAX_CONSOLES}
        </span>
      </div>
      <p className="hint">
        Cada consola es un agente conectado por WebSocket (máximo {MAX_CONSOLES} simultáneas en esta vista). Para la
        demo de concurrencia, abre varias consolas, simula una llamada y pulsa “Aceptar en todas a la vez”: solo una
        gana y las demás reciben el motivo.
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
