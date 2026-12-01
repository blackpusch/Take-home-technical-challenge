import { useMemo, useState } from 'react';
import {
  apiFetch, AGENT_STATUS_LABEL, agentStateLabel, fmtClock, fmtMs, fmtPct, fmtTime, ms, STATUS_LABEL,
  type Agent, type Call, type CallStatus, type Integrity, type LoggedEvent, type Metrics,
} from '../api';

const ACTIVE: CallStatus[] = ['received', 'queued', 'ringing', 'assigned', 'connected'];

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
      <p className={`integrity ${integrity?.ok === false ? 'integrity-bad' : ''}`} role="status">
        {integrity === null
          ? 'Verificando la asignación única…'
          : integrity.ok
            ? 'Asignación única verificada: ninguna llamada tiene dos ganadores y ningún agente tiene dos llamadas activas.'
            : `Falla de integridad: ${integrity.calls_with_multiple_winners} llamadas con más de un ganador, ${integrity.agents_with_multiple_active_calls} agentes con dos llamadas.`}
      </p>
    </section>
  );
}

function CallsTable({ calls, agents, canSimulate }: { calls: Call[]; agents: Map<string, Agent>; canSimulate: boolean }) {
  const [filter, setFilter] = useState<'active' | 'all' | 'ended'>('active');
  const [busy, setBusy] = useState<string | null>(null);
  const shown = calls.filter((c) => filter === 'all' || (filter === 'active') === ACTIVE.includes(c.status)).slice(0, 100);
  const now = new Date().toISOString();

  const hangup = async (id: string) => {
    setBusy(id);
    try {
      await apiFetch(`/api/simulator/calls/${id}/hangup`, { method: 'POST' });
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="panel calls" aria-labelledby="calls-title">
      <header className="panel-head">
        <h2 id="calls-title">Llamadas</h2>
        <div className="segmented" role="group" aria-label="Filtrar llamadas">
          {(['active', 'ended', 'all'] as const).map((f) => (
            <button key={f} aria-pressed={filter === f} onClick={() => setFilter(f)}>
              {{ active: 'Activas', ended: 'Terminadas', all: 'Todas' }[f]}
            </button>
          ))}
        </div>
      </header>
      {shown.length === 0 ? (
        <p className="empty">
          {filter === 'active' ? 'No hay llamadas activas. Simula una entrada desde la pestaña Simulador.' : 'Todavía no hay llamadas.'}
        </p>
      ) : (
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
                      {canSimulate && ACTIVE.includes(c.status) && (
                        <button className="link" disabled={busy === c.id} onClick={() => void hangup(c.id)}>
                          Colgar como prospecto
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function AgentsTable({ agents }: { agents: Agent[] }) {
  // El panel se vuelve a dibujar cada segundo (useMonitor), así que el contador avanza solo.
  const now = Date.now();
  return (
    <section className="panel agents" aria-labelledby="agents-title">
      <header className="panel-head">
        <h2 id="agents-title">Agentes</h2>
      </header>
      {agents.length === 0 ? (
        <p className="empty">No hay agentes. Créalos en la pestaña Simulador.</p>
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
            <li key={`${e.at}-${i}`} className={`ev ev-${e.type.split('.')[0]}`}>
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
  agents: Map<string, Agent>;
  metrics: Metrics | null;
  events: LoggedEvent[];
  integrity: Integrity | null;
  canSimulate?: boolean;
}) {
  const calls = useMemo(
    () => [...props.calls.values()].sort((a, b) => b.received_at.localeCompare(a.received_at)),
    [props.calls],
  );
  const agents = useMemo(() => [...props.agents.values()].sort((a, b) => a.name.localeCompare(b.name)), [props.agents]);
  return (
    <div className="monitor">
      <Pipeline m={props.metrics} />
      <Indicators m={props.metrics} integrity={props.integrity} />
      <div className="monitor-grid">
        <CallsTable calls={calls} agents={props.agents} canSimulate={!!props.canSimulate} />
        <AgentsTable agents={agents} />
        <EventLog events={props.events} agents={props.agents} />
      </div>
    </div>
  );
}
