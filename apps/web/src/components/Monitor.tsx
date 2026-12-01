import { useEffect, useMemo, useState } from 'react';
import {
  ApiError, apiFetch, AGENT_STATUS_LABEL, agentStateLabel, errorText, fmtClock, fmtMs, fmtPct, fmtTime, ms,
  SECTION_LABELS, STATUS_LABEL,
  type Agent, type Call, type Integrity, type LoggedEvent, type Metrics,
} from '../api';
import { formatIntegrityMessage, isActiveCallStatus } from '../monitorSync';
import type { CallTotals } from '../useMonitor';

import { PAGE_SIZE, type useCallsPage } from '../useCallsPage';

type HangupRowState =
  | { status: 'ending' }
  | { status: 'verifying' }
  | { status: 'pending'; message: string }
  | { status: 'error'; message: string };

/** Recorrido en vivo: cuántas llamadas hay en cada tramo, en el orden en que las recorre una llamada. */
function Pipeline({ m }: { m: Metrics | null }) {
  const c = m?.calls;
  const stages = [
    { key: 'incoming', label: 'Entrantes', value: c?.incoming, tone: 'neutral' },
    { key: 'queued', label: 'En cola', value: c?.queued, tone: 'queued' },
    { key: 'ringing', label: 'Sonando', value: c?.ringing, tone: 'ringing' },
    { key: 'assigned', label: 'Asignadas', value: c?.assigned, tone: 'live' },
    { key: 'inProgress', label: 'En curso ahora', value: c?.inProgress, tone: 'live' },
    { key: 'completed', label: 'Completadas', value: c?.completed, tone: 'done' },
  ];
  const exits = [
    { label: 'Sin respuesta', value: c?.unanswered, hint: c ? `${c.noAgents} sin agentes` : '' },
    { label: 'Abandonadas', value: c?.abandoned, hint: 'el prospecto colgó' },
    { label: 'Fallidas', value: c?.failed, hint: 'el proveedor no conectó' },
  ];
  return (
    <section className="pipeline" aria-label="Recorrido de las llamadas">
      <ol className="pipeline-track">
        {stages.map((s) => (
          <li key={s.key} className={`stage stage-${s.tone}`}>
            <span className="stage-value">{s.value ?? '—'}</span>
            <span className="stage-label">{s.label}</span>
          </li>
        ))}
      </ol>
      <ul className="pipeline-exits">
        {exits.map((e) => (
          <li key={e.label}>
            <span className="exit-value">{e.value ?? '—'}</span>
            <span className="exit-label">{e.label}</span>
            <span className="exit-hint">{e.hint}</span>
          </li>
        ))}
      </ul>
      <p className="window-note">Última hora. Las cifras se actualizan solas.</p>
    </section>
  );
}

function Indicators({ m, integrity }: { m: Metrics | null; integrity: Integrity | null }) {
  const t = m?.timings;
  const items: Array<{ label: string; value: string; title: string; warn?: boolean }> = [
    { label: 'Agentes disponibles', value: m ? `${m.agents.available}` : '—', title: 'Disponibles y conectados ahora' },
    { label: 'Agentes ocupados', value: m ? `${m.agents.busy}` : '—', title: 'En una llamada' },
    { label: 'Hasta asignación (prom.)', value: fmtMs(t?.avgAssignMs), title: 'Desde que entra la llamada hasta que un agente la gana' },
    { label: 'Hasta asignación (p95)', value: fmtMs(t?.p95AssignMs), title: 'El 95% de las llamadas se asigna en este tiempo o menos' },
    { label: 'Timbre promedio', value: fmtMs(t?.avgRingMs), title: 'Cuánto suena una llamada antes de asignarse o cerrarse' },
    { label: 'Conexión del proveedor', value: fmtMs(t?.avgProviderConnectMs), title: 'Desde la asignación hasta que el proveedor conecta la voz (simulado)' },
    { label: 'Entrega de la oferta (p95)', value: fmtMs(t?.p95DeliveryMs), title: 'Cuánto tarda la notificación en llegar al navegador del agente' },
    { label: 'Espera más larga en cola', value: fmtMs(t?.oldestQueuedMs), title: 'La llamada que lleva más tiempo esperando agente', warn: (t?.oldestQueuedMs ?? 0) > 30_000 },
    { label: 'Tasa de respuesta', value: fmtPct(m?.health.answerRate), title: 'Asignadas sobre asignadas + sin respuesta + abandonadas antes de asignarse' },
    { label: 'Carreras perdidas', value: m ? `${m.health.lostRaces}` : '—', title: 'Reclamos rechazados porque otro agente ganó primero' },
  ];
  const integrityView = formatIntegrityMessage(integrity);
  return (
    <section className="indicators" aria-label="Indicadores">
      <dl>
        {items.map((i) => (
          <div key={i.label} className={i.warn ? 'warn' : undefined} title={i.title}>
            <dt>{i.label}</dt>
            <dd>{i.value}</dd>
          </div>
        ))}
      </dl>
      <p
        className={`integrity ${integrityView.ok === false ? 'integrity-bad' : ''}`}
        role={integrityView.ok === false ? 'alert' : 'status'}
      >
        {integrityView.text}
      </p>
    </section>
  );
}

function CallsTable({
  calls,
  callTotals,
  agents,
  canSimulate,
  callsPage,
  onCallSynced,
}: {
  calls: Call[];
  callTotals?: CallTotals | null;
  agents: Map<string, Agent>;
  canSimulate: boolean;
  callsPage?: ReturnType<typeof useCallsPage>;
  onCallSynced?: (call: Call) => void;
}) {
  const [localFilter, setFilter] = useState<'active' | 'all' | 'ended'>('active');
  const [localPage, setPage] = useState(1);
  const filter = callsPage?.view.filter ?? localFilter;
  const page = callsPage?.view.page ?? localPage;
  const loadingPage = callsPage?.loading ?? false;
  const failedPage = callsPage?.failed;
  const [hangupStates, setHangupStates] = useState<Record<string, HangupRowState>>({});

  const filtered = useMemo(
    () => calls.filter((c) => filter === 'all' || (filter === 'active') === isActiveCallStatus(c.status)),
    [calls, filter],
  );
  const total = callsPage?.view.total ?? Math.max(filtered.length, callTotals?.[filter] ?? 0);
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const startIndex = (safePage - 1) * PAGE_SIZE;
  const shown = callsPage ? calls : filtered.slice(startIndex, startIndex + PAGE_SIZE);
  const now = new Date().toISOString();

  useEffect(() => {
    if (!callsPage && page > totalPages) setPage(totalPages);
  }, [page, totalPages, callsPage]);

  const setRowState = (id: string, next: HangupRowState | null) => {
    setHangupStates((prev) => {
      const copy = { ...prev };
      if (next === null) delete copy[id];
      else copy[id] = next;
      return copy;
    });
  };

  const verifyCallStatus = async (id: string, fromError = false) => {
    setRowState(id, { status: 'verifying' });
    try {
      const detail = await apiFetch<{ call: Call }>(`/api/calls/${id}`);
      onCallSynced?.(detail.call);
      if (!isActiveCallStatus(detail.call.status)) {
        setRowState(id, null);
      } else {
        setRowState(id, {
          status: 'error',
          message: fromError
            ? 'No se pudo colgar la llamada. Sigue activa; puedes reintentar.'
            : 'La llamada sigue activa en el servidor.',
        });
      }
    } catch {
      setRowState(id, {
        status: 'pending',
        message: 'Resultado pendiente: no se pudo confirmar si la llamada terminó. Verifica el estado antes de repetir.',
      });
    }
  };

  const hangup = async (id: string) => {
    const current = hangupStates[id];
    if (current?.status === 'ending' || current?.status === 'verifying') return;
    setRowState(id, { status: 'ending' });
    try {
      await apiFetch(`/api/simulator/calls/${id}/hangup`, { method: 'POST' });
      setRowState(id, null);
    } catch (err) {
      if (err instanceof ApiError && err.status >= 400 && err.status < 500) {
        setRowState(id, { status: 'error', message: `No se pudo colgar: ${errorText(err)}` });
        return;
      }
      // Error de red o 5xx: consultamos el estado real en el servidor antes de ofrecer reintentar.
      await verifyCallStatus(id, true);
    }
  };

  const goToPage = (nextPage: number, nextFilter = filter) => {
    if (callsPage) return callsPage.request(nextFilter, nextPage);
    setFilter(nextFilter);
    setPage(nextPage);
  };

  const emptyMessage = (() => {
    if (filter === 'active') {
      return canSimulate
        ? `No hay llamadas activas. Simula una entrada desde la pestaña ${SECTION_LABELS.simulator}.`
        : 'No hay llamadas activas en este momento.';
    }
    if (filter === 'ended') return 'Todavía no hay llamadas terminadas.';
    return canSimulate
      ? `Todavía no hay llamadas. Simula una entrada desde la pestaña ${SECTION_LABELS.simulator}.`
      : 'Todavía no hay llamadas.';
  })();

  const filterLabel = { active: 'activas', ended: 'terminadas', all: 'en total' }[filter];
  const rangeStart = total === 0 ? 0 : startIndex + 1;
  const rangeEnd = total === 0 ? 0 : Math.min(startIndex + shown.length, total);

  return (
    <section className="panel calls" aria-labelledby="calls-title">
      <header className="panel-head">
        <div>
          <h2 id="calls-title">Llamadas</h2>
          {shown.length > 0 && (
            <p className="sub">
              Mostrando {rangeStart}–{rangeEnd} de {total} {filterLabel}
            </p>
          )}
        </div>
        <div className="segmented" role="group" aria-label="Filtrar llamadas">
          {(['active', 'ended', 'all'] as const).map((f) => (
            <button
              key={f}
              aria-pressed={filter === f}
              onClick={() => {
                void goToPage(1, f);
              }}
            >
              {{ active: 'Activas', ended: 'Terminadas', all: 'Todas' }[f]}
              {callTotals ? ` (${callTotals[f]})` : ''}
            </button>
          ))}
        </div>
      </header>
      {failedPage && (
        <p className="feedback feedback-bad" role="alert">
          No se pudo cargar la página {failedPage.page} de llamadas.
          {' '}<button onClick={() => void goToPage(failedPage.page, failedPage.filter)}>Reintentar</button>
        </p>
      )}
      {shown.length === 0 ? (
        <p className="empty">{loadingPage ? 'Cargando llamadas…' : callsPage?.failed ? 'Página no disponible.' : emptyMessage}</p>
      ) : (
        <>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Llamada</th>
                  <th>Campaña y producto</th>
                  <th>Entró</th>
                  <th>Estado</th>
                  <th>Agente</th>
                  <th className="num" title="Tiempo con el agente: desde que el proveedor conectó la voz (o desde la asignación, si aún no conecta) hasta que colgaron">
                    Duración
                  </th>
                  <th className="num">Hasta asignación</th>
                  <th className="num">Timbró</th>
                  <th className="num">Conexión proveedor</th>
                  <th><span className="sr-only">Acciones</span></th>
                </tr>
              </thead>
              <tbody>
                {shown.map((c) => {
                  const ringEnd = c.assigned_at ?? c.ended_at ?? (c.status === 'ringing' ? now : null);
                  const live = c.status === 'assigned' || c.status === 'connected';
                  const talkStart = c.connected_at ?? c.assigned_at;
                  const talkEnd = c.ended_at ?? (live ? now : null);
                  const rowHangup = hangupStates[c.id];
                  const activeCall = isActiveCallStatus(c.status);
                  return (
                    <tr key={c.id}>
                      <td>
                        <code title={c.id}>{c.id.slice(0, 8)}</code>
                        <span className="sub">{c.from_number}</span>
                      </td>
                      <td>{c.campaign}<span className="sub">{c.product}</span></td>
                      <td className="num">{fmtTime(c.received_at)}</td>
                      <td>
                        <span className={`badge badge-${c.status}`}>{STATUS_LABEL[c.status]}</span>
                        {c.end_reason && <span className="sub">{c.end_reason.replaceAll('_', ' ')}</span>}
                      </td>
                      <td>{c.winner_agent_id ? agents.get(c.winner_agent_id)?.name ?? c.winner_agent_id.slice(0, 8) : '—'}</td>
                      <td className={`num ${live ? 'live-timer' : ''}`}>{talkStart ? fmtClock(ms(talkStart, talkEnd)) : '—'}</td>
                      <td className="num">{fmtMs(ms(c.received_at, c.assigned_at))}</td>
                      <td className="num">{fmtMs(ms(c.ringing_at, ringEnd))}</td>
                      <td className="num">{fmtMs(ms(c.assigned_at, c.connected_at))}</td>
                      <td>
                        {canSimulate && activeCall && (
                          <div className="row-action">
                            {rowHangup?.status === 'pending' ? (
                              <button className="link" onClick={() => void verifyCallStatus(c.id)}>
                                Verificar estado
                              </button>
                            ) : (
                              <button
                                className="link"
                                disabled={rowHangup?.status === 'ending' || rowHangup?.status === 'verifying'}
                                onClick={() => void hangup(c.id)}
                              >
                                {rowHangup?.status === 'ending'
                                  ? 'Finalizando…'
                                  : rowHangup?.status === 'verifying'
                                    ? 'Verificando…'
                                    : 'Colgar como prospecto'}
                              </button>
                            )}
                            {(rowHangup?.status === 'error' || rowHangup?.status === 'pending') && (
                              <span className="row-feedback" role="alert">{rowHangup.message}</span>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {totalPages > 1 && (
            <nav className="pagination" aria-label="Paginación de llamadas">
              <button
                type="button"
                disabled={safePage <= 1 || loadingPage}
                onClick={() => void goToPage(safePage - 1)}
              >
                Anterior
              </button>
              <span className="pagination-info">
                Página {safePage} de {totalPages} · {total} {filterLabel}
              </span>
              <button
                type="button"
                disabled={safePage >= totalPages || loadingPage}
                onClick={() => void goToPage(safePage + 1)}
              >
                Siguiente
              </button>
            </nav>
          )}
        </>
      )}
    </section>
  );
}

function AgentsTable({ agents, canCreateAgents }: { agents: Agent[]; canCreateAgents: boolean }) {
  // El panel se vuelve a dibujar cada segundo (useMonitor), así que el contador avanza solo.
  const now = Date.now();
  return (
    <section className="panel agents" aria-labelledby="agents-title">
      <header className="panel-head">
        <h2 id="agents-title">Agentes</h2>
      </header>
      {agents.length === 0 ? (
        <p className="empty">
          {canCreateAgents
            ? `No hay agentes. Créalos en la pestaña ${SECTION_LABELS.simulator}.`
            : 'No hay agentes registrados.'}
        </p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Agente</th>
                <th>Estado</th>
                <th className="num" title="Cuánto lleva en el estado actual: en llamada desde que la tomó, en espera desde que quedó disponible">
                  Tiempo en el estado
                </th>
                <th className="num" title="Ofertas que le llegaron">Recibidas</th>
                <th className="num">Aceptadas</th>
                <th className="num" title="Rechazadas por el agente, más perdidas por desconexión o por vencer el timbre">
                  No tomadas
                </th>
                <th className="num" title="Tiempo promedio desde que le llega la oferta hasta que la acepta">Para aceptar</th>
              </tr>
            </thead>
            <tbody>
              {agents.map((a) => (
                <tr key={a.id}>
                  <td>
                    {a.name}
                    <span className="sub">{[...a.campaigns, ...a.products].join(', ')}</span>
                  </td>
                  <td className="nowrap">
                    <span className={`dot ${a.online ? 'dot-on' : 'dot-off'}`} aria-hidden="true" />
                    {AGENT_STATUS_LABEL[a.status]}
                    {!a.online && a.status !== 'offline' && <span className="sub">sin conexión</span>}
                  </td>
                  <td className="num nowrap">
                    {a.status === 'offline' || !a.status_changed_at ? '—' : (
                      <>
                        {fmtClock(now - new Date(a.status_changed_at).getTime())}
                        <span className="sub">{agentStateLabel(a.status, !!a.active_call_id)}</span>
                      </>
                    )}
                  </td>
                  <td className="num">{a.offers_received ?? 0}</td>
                  <td className="num">{a.accepted ?? 0}</td>
                  <td className="num">{(a.rejected ?? 0) + (a.missed ?? 0)}</td>
                  <td className="num">{fmtMs(a.avg_accept_ms)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

const EVENT_LABEL: Record<string, string> = {
  'call.received': 'Llamada recibida',
  'call.queued': 'Llamada en cola',
  'call.ringing': 'Empezó a sonar',
  'offer.sent': 'Oferta enviada',
  'offer.delivered': 'Oferta recibida por el agente',
  'offer.rejected': 'Oferta rechazada',
  'offer.lost': 'Oferta perdida por desconexión',
  'offer.cancelled': 'Oferta retirada',
  'claim.won': 'Ganó la llamada',
  'claim.lost': 'Reclamo rechazado',
  'call.assigned': 'Llamada asignada',
  'call.connected': 'El proveedor conectó la voz',
  'call.completed': 'Llamada completada',
  'call.abandoned': 'El prospecto colgó',
  'call.no_answer': 'Nadie contestó',
  'call.no_agents': 'Sin agentes disponibles',
  'call.failed': 'Falló la conexión',
  'agent.status': 'Cambio de estado',
  'agent.connected': 'Agente conectado',
  'agent.disconnected': 'Agente desconectado',
  'agent.offline': 'Agente pasó a desconectado',
  'webhook.duplicate_call': 'Webhook duplicado ignorado',
};

function EventLog({ events, agents }: { events: LoggedEvent[]; agents: Map<string, Agent> }) {
  return (
    <section className="panel events" aria-labelledby="events-title">
      <header className="panel-head">
        <h2 id="events-title">Registro de eventos</h2>
      </header>
      <ol className="event-list">
        {events.slice(0, 80).map((e, i) => {
          const callId = e.callId ?? e.call_id;
          const agentId = e.agentId ?? e.agent_id;
          const agentName = e.agent_name ?? (agentId ? agents.get(agentId)?.name : null);
          const detail = Object.entries(e.payload ?? {})
            .map(([k, v]) => `${k}: ${typeof v === 'number' ? Math.round(v) : String(v)}`)
            .join(', ');
          return (
            <li key={e.id !== undefined ? `ev-${e.id}` : `${e.at}-${i}`} className={`ev ev-${e.type.split('.')[0]}`}>
              <time>{fmtTime(e.at)}</time>
              <span className="ev-type">{EVENT_LABEL[e.type] ?? e.type}</span>
              <span className="ev-meta">
                {agentName && <>{agentName} </>}
                {callId && <code>{callId.slice(0, 8)}</code>}
                {detail && <span className="sub-inline"> {detail}</span>}
              </span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

export function Monitor(props: {
  calls: Map<string, Call>;
  callTotals?: CallTotals | null;
  agents: Map<string, Agent>;
  metrics: Metrics | null;
  events: LoggedEvent[];
  integrity: Integrity | null;
  canSimulate?: boolean;
  canManageAgents?: boolean;
  callsPage?: ReturnType<typeof useCallsPage>;
  upsertCall?: (call: Call) => void;
}) {
  const serverOrdered = Boolean(props.callsPage);
  const calls = useMemo(
    () => {
      const rows = [...props.calls.values()];
      return serverOrdered ? rows : rows.sort((a, b) => b.received_at.localeCompare(a.received_at));
    },
    [props.calls, serverOrdered],
  );
  const agents = useMemo(() => [...props.agents.values()].sort((a, b) => a.name.localeCompare(b.name)), [props.agents]);
  return (
    <div className="monitor">
      <Pipeline m={props.metrics} />
      <Indicators m={props.metrics} integrity={props.integrity} />
      <div className="monitor-grid">
        <CallsTable
          calls={calls}
          callTotals={props.callTotals}
          agents={props.agents}
          canSimulate={!!props.canSimulate}
          callsPage={props.callsPage}
          onCallSynced={props.upsertCall}
        />
        <AgentsTable agents={agents} canCreateAgents={!!props.canSimulate && !!props.canManageAgents} />
        <EventLog events={props.events} agents={props.agents} />
      </div>
    </div>
  );
}
