import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { Monitor } from '../src/components/Monitor';
import { mergeOpenConsoles, MAX_CONSOLES } from '../src/components/Consoles';
import { Simulator, validateOriginNumber } from '../src/components/Simulator';
import {
  formatIntegrityMessage,
  mergeAgentsSnapshot,
  pickNewerCall,
  mergeEventsSnapshot,
} from '../src/monitorSync';
import type { Agent, Call, Integrity, LoggedEvent } from '../src/api';
import { fmtDateTime, isValidMe, parseRetryAfterMs } from '../src/api';

function makeCall(id: string, overrides: Partial<Call> = {}): Call {
  return {
    id,
    provider_call_id: `SIM-${id}`,
    from_number: '+13055550100',
    campaign: 'vida',
    product: 'seguro-vida',
    status: 'ringing',
    end_reason: null,
    winner_agent_id: null,
    received_at: '2026-11-30T12:00:00.000Z',
    ringing_at: '2026-11-30T12:00:01.000Z',
    assigned_at: null,
    connected_at: null,
    ended_at: null,
    ...overrides,
  };
}

describe('Auditoría UI y UX (verificación unitaria y SSR)', () => {
  it('Hallazgo 3: Monitor muestra total real y paginación con 101 llamadas activas', () => {
    const calls = new Map<string, Call>();
    for (let i = 1; i <= 101; i++) {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      calls.set(id, makeCall(id, { received_at: new Date(Date.UTC(2026, 10, 30, 12, 0, i)).toISOString() }));
    }
    const html = renderToStaticMarkup(
      createElement(Monitor, {
        calls,
        agents: new Map(),
        metrics: null,
        events: [],
        integrity: null,
        canSimulate: false,
      }),
    );
    expect(html).toContain('Mostrando 1–50 de 101 activas');
    expect(html).toContain('Página 1 de 3 · 101 activas');
    expect(html).toContain('Siguiente');
  });

  it('mantiene la página remota y sus controles al fallar la navegación a la siguiente', () => {
    const calls = new Map(Array.from({ length: 50 }, (_, index) => {
      const call = makeCall('ended-' + (151 + index), { status: 'completed' });
      return [call.id, call] as const;
    }));
    const totals = { active: 100, ended: 300, all: 400 };
    const html = renderToStaticMarkup(createElement(Monitor, {
      calls, agents: new Map(), metrics: null, events: [], integrity: null, callTotals: totals,
      callsPage: {
        view: { calls, totals, total: 300, page: 4, filter: 'ended' },
        failed: { page: 5, filter: 'ended' }, loading: false, request: async () => {}, invalidate: () => {},
      },
    }));
    expect(html).toContain('Mostrando 151–200 de 300 terminadas');
    expect(html).toContain('ended-151');
    expect(html).toContain('Anterior');
    expect(html).toContain('Reintentar');
    expect(html).not.toContain('Todavía no hay llamadas terminadas');
  });

  it('Hallazgo 4: alerta de integridad detalla cada una de las cuatro condiciones y combinaciones', () => {
    const base: Integrity = {
      ok: false,
      calls_with_multiple_winners: 0,
      agents_with_multiple_active_calls: 0,
      winners_without_accepted_offer: 0,
      assigned_calls_without_winner: 0,
    };

    expect(formatIntegrityMessage({ ...base, calls_with_multiple_winners: 2 }).text)
      .toBe('Falla de integridad: 2 llamadas con más de un ganador.');
    expect(formatIntegrityMessage({ ...base, agents_with_multiple_active_calls: 1 }).text)
      .toBe('Falla de integridad: 1 agente con más de una llamada activa.');
    expect(formatIntegrityMessage({ ...base, winners_without_accepted_offer: 3 }).text)
      .toBe('Falla de integridad: 3 ganadores sin oferta aceptada.');
    expect(formatIntegrityMessage({ ...base, assigned_calls_without_winner: 1 }).text)
      .toBe('Falla de integridad: 1 llamada asignada sin agente ganador.');
    expect(formatIntegrityMessage({
      ...base,
      winners_without_accepted_offer: 1,
      assigned_calls_without_winner: 2,
    }).text).toBe('Falla de integridad: 1 ganador sin oferta aceptada, 2 llamadas asignadas sin agente ganador.');

    const html = renderToStaticMarkup(
      createElement(Monitor, {
        calls: new Map(),
        agents: new Map(),
        metrics: null,
        events: [],
        integrity: { ...base, assigned_calls_without_winner: 1 },
        canSimulate: false,
      }),
    );
    expect(html).toMatch(/1\s+llamada[^.]*sin (?:agente |un )?ganador/i);
  });

  it('Hallazgo 5: Abrir todas conserva la consola 9 ya abierta y añade solo las que caben', () => {
    const ids = Array.from({ length: 9 }, (_, i) => `agent-${i + 1}`);
    const result = mergeOpenConsoles(['agent-9'], ids, MAX_CONSOLES);
    expect(result).toHaveLength(8);
    expect(result[0]).toBe('agent-9');
    expect(result).toContain('agent-1');
    expect(result).toContain('agent-7');
    expect(result).not.toContain('agent-8');
  });

  it('Hallazgo 7: una instantánea REST retrasada no revierte actualizaciones posteriores por WebSocket', () => {
    const snapClock = 1;
    const callId = 'c-1';
    const wsUpdated = makeCall(callId, {
      status: 'completed',
      assigned_at: '2026-11-30T12:00:02.000Z',
      connected_at: '2026-11-30T12:00:03.000Z',
      ended_at: '2026-11-30T12:00:20.000Z',
    });
    const staleRest = makeCall(callId, { status: 'ringing' });
    expect(pickNewerCall(wsUpdated, staleRest).status).toBe('completed');
    expect(pickNewerCall(staleRest, wsUpdated).status).toBe('completed');

    const agentPrev = new Map<string, Agent>([[
      'a-1',
      { id: 'a-1', name: 'Ana', status: 'busy', campaigns: ['vida'], products: ['seguro-vida'] },
    ]]);
    const mergedAgents = mergeAgentsSnapshot(
      agentPrev,
      [{ id: 'a-1', name: 'Ana', status: 'available', campaigns: ['vida'], products: ['seguro-vida'], accepted: 4 }],
      new Map([['a-1', 2]]),
      snapClock,
    );
    expect(mergedAgents.get('a-1')?.status).toBe('busy');
    expect(mergedAgents.get('a-1')?.accepted).toBe(4);

    const wsEvent: LoggedEvent = { id: 10, type: 'call.completed', callId, payload: {}, at: '2026-11-30T12:00:20.000Z' };
    const restEvent: LoggedEvent = { id: 9, type: 'call.assigned', callId, payload: {}, at: '2026-11-30T12:00:02.000Z' };
    const mergedEvents = mergeEventsSnapshot([wsEvent], [restEvent]);
    expect(mergedEvents.map((e) => e.id)).toEqual([10, 9]);
  });

  it('Hallazgo 9: valida número de origen opcional (vacío, 2, 3, 32 y 33 caracteres)', () => {
    expect(validateOriginNumber('')).toBeNull();
    expect(validateOriginNumber('   ')).toBeNull();
    expect(validateOriginNumber('12')).not.toBeNull();
    expect(validateOriginNumber('123')).toBeNull();
    expect(validateOriginNumber('1'.repeat(32))).toBeNull();
    expect(validateOriginNumber('1'.repeat(33))).not.toBeNull();
  });

  it('Hallazgo 13: estado vacío de Monitor oculta la sugerencia del Simulador sin permiso', () => {
    const withoutPerm = renderToStaticMarkup(
      createElement(Monitor, {
        calls: new Map(),
        agents: new Map(),
        metrics: null,
        events: [],
        integrity: null,
        canSimulate: false,
        canManageAgents: false,
      }),
    );
    expect(withoutPerm).toContain('No hay llamadas activas');
    expect(withoutPerm).not.toMatch(/simulador/i);

    const withPerm = renderToStaticMarkup(
      createElement(Monitor, {
        calls: new Map(),
        agents: new Map(),
        metrics: null,
        events: [],
        integrity: null,
        canSimulate: true,
        canManageAgents: true,
      }),
    );
    expect(withPerm).toContain('Simulador');
  });

  it('Hallazgo 14: Simulator renderiza controles accesibles sin referencias a pestaña inexistente', () => {
    const html = renderToStaticMarkup(
      createElement(Simulator, { canManageAgents: true, canOpenConsoles: false, canViewMonitor: false }),
    );
    expect(html).toContain('id="sim-from"');
    expect(html).not.toContain('pestaña Agentes');
  });

  it('Revisión 22:12 · Hallazgo 5: fmtDateTime distingue días distintos a la misma hora', () => {
    const day29 = fmtDateTime('2026-11-29T18:15:00.000Z');
    const day30 = fmtDateTime('2026-11-30T18:15:00.000Z');
    expect(day29).not.toBe(day30);
    expect(day29).toContain('29');
    expect(day30).toContain('30');
    expect(fmtDateTime(null)).toBe('—');
  });

  it('Revisión 22:31 · valida identidad (isValidMe) y cabecera Retry-After (parseRetryAfterMs)', () => {
    expect(isValidMe(null)).toBe(false);
    expect(isValidMe({})).toBe(false);
    expect(isValidMe({ user: {}, permissions: [] })).toBe(false);
    expect(isValidMe({
      user: { id: 'u1', email: 'a@b.com', name: 'Ana', role: 'admin', roleLabel: 'Admin', agentId: null },
      permissions: ['monitor:view'],
    })).toBe(true);

    expect(parseRetryAfterMs('60')).toBe(60_000);
    expect(parseRetryAfterMs('0')).toBe(0);
    expect(parseRetryAfterMs(null)).toBeUndefined();
    const now = Date.UTC(2026, 10, 30, 22, 30, 0);
    expect(parseRetryAfterMs('Mon, 30 Nov 2026 22:31:00 GMT', now)).toBe(60_000);
  });
});
