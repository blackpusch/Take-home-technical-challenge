import type { Agent, Call, CallStatus, Integrity, LoggedEvent } from './api';

export const ACTIVE_CALL_STATUSES: readonly CallStatus[] = [
  'received',
  'queued',
  'ringing',
  'assigned',
  'connected',
];

const ACTIVE_SET = new Set<CallStatus>(ACTIVE_CALL_STATUSES);

export function isActiveCallStatus(status: CallStatus): boolean {
  return ACTIVE_SET.has(status);
}

const STAGE_RANK: Record<CallStatus, number> = {
  received: 0,
  queued: 1,
  ringing: 2,
  assigned: 3,
  connected: 4,
  completed: 5,
  no_answer: 5,
  no_agents: 5,
  abandoned: 5,
  failed: 5,
};

function callProgressScore(call: Call): number {
  let score = STAGE_RANK[call.status] * 10;
  if (call.ringing_at) score += 1;
  if (call.assigned_at) score += 2;
  if (call.connected_at) score += 3;
  if (call.ended_at) score += 4;
  return score;
}

/**
 * Combina una llamada existente con una recibida por REST o WebSocket sin permitir retrocesos
 * cuando ya llegó una actualización posterior a la petición de instantánea.
 */
export function pickNewerCall(existing: Call | undefined, incoming: Call): Call {
  if (!existing) return incoming;
  if (existing.ended_at && !incoming.ended_at) return existing;
  if (!existing.ended_at && incoming.ended_at) return { ...existing, ...incoming };

  const existingScore = callProgressScore(existing);
  const incomingScore = callProgressScore(incoming);

  if (existingScore > incomingScore) return existing;
  return { ...existing, ...incoming };
}

export function mergeAgentsSnapshot(
  prev: Map<string, Agent>,
  incoming: Agent[],
  touchedAt: Map<string, number>,
  snapClock: number,
): Map<string, Agent> {
  const next = new Map<string, Agent>();
  for (const [id, agent] of prev) {
    if ((touchedAt.get(id) ?? 0) > snapClock) next.set(id, agent);
  }
  for (const agent of incoming) {
    const existing = prev.get(agent.id);
    const touchedAfter = (touchedAt.get(agent.id) ?? 0) > snapClock;
    if (existing && touchedAfter) {
      // Mantiene el estado más reciente recibido por WebSocket, pero conserva métricas agregadas de REST.
      next.set(agent.id, {
        ...agent,
        status: existing.status,
        status_changed_at: existing.status_changed_at ?? agent.status_changed_at,
      });
    } else {
      next.set(agent.id, { ...existing, ...agent });
    }
  }
  return next;
}

function eventKey(e: LoggedEvent): string {
  if (e.id !== undefined && e.id !== null) return `id:${e.id}`;
  return `k:${e.type}|${e.callId ?? e.call_id ?? ''}|${e.agentId ?? e.agent_id ?? ''}|${e.at}`;
}

export function mergeEventsSnapshot(
  prev: LoggedEvent[],
  incoming: LoggedEvent[],
  maxEvents = 200,
): LoggedEvent[] {
  const byKey = new Map<string, LoggedEvent>();
  for (const e of incoming) byKey.set(eventKey(e), e);
  for (const e of prev) {
    const k = eventKey(e);
    if (!byKey.has(k)) byKey.set(k, e);
  }
  return [...byKey.values()]
    .sort((a, b) => {
      if (a.id !== undefined && b.id !== undefined && a.id !== b.id) return b.id - a.id;
      return b.at.localeCompare(a.at);
    })
    .slice(0, maxEvents);
}

/** Describe las cuatro invariantes de integridad para que el operador identifique la causa exacta. */
export function formatIntegrityMessage(integrity: Integrity | null): { text: string; ok: boolean | null } {
  if (integrity === null) {
    return { text: 'Verificando la asignación única…', ok: null };
  }
  if (integrity.ok) {
    return {
      text: 'Asignación única verificada: ninguna llamada tiene más de un ganador, ningún agente tiene dos llamadas activas y todas las asignaciones tienen oferta aceptada.',
      ok: true,
    };
  }
  const issues: string[] = [];
  if (integrity.calls_with_multiple_winners > 0) {
    const n = integrity.calls_with_multiple_winners;
    issues.push(`${n} ${n === 1 ? 'llamada con más de un ganador' : 'llamadas con más de un ganador'}`);
  }
  if (integrity.agents_with_multiple_active_calls > 0) {
    const n = integrity.agents_with_multiple_active_calls;
    issues.push(`${n} ${n === 1 ? 'agente con más de una llamada activa' : 'agentes con más de una llamada activa'}`);
  }
  if (integrity.winners_without_accepted_offer > 0) {
    const n = integrity.winners_without_accepted_offer;
    issues.push(`${n} ${n === 1 ? 'ganador sin oferta aceptada' : 'ganadores sin oferta aceptada'}`);
  }
  if (integrity.assigned_calls_without_winner > 0) {
    const n = integrity.assigned_calls_without_winner;
    issues.push(`${n} ${n === 1 ? 'llamada asignada sin agente ganador' : 'llamadas asignadas sin agente ganador'}`);
  }
  if (issues.length === 0) {
    return {
      text: 'Falla de integridad: se detectó una inconsistencia sin clasificar en la asignación.',
      ok: false,
    };
  }
  return {
    text: `Falla de integridad: ${issues.join(', ')}.`,
    ok: false,
  };
}
