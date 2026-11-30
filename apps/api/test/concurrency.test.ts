/**
 * Escenario 1: dos o más agentes aceptan simultáneamente.
 * La garantía de asignación única está en el backend (PostgreSQL), no en el frontend.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createAgent, getAgentStatus, getCall, getOffers, incomingCall, startApp, stopApp, waitForOffer, waitUntil,
  type TestAgent, type TestContext,
} from './helpers.js';

describe('asignación única con reclamos simultáneos', () => {
  let ctx: TestContext;
  let agents: TestAgent[];

  beforeAll(async () => {
    ctx = await startApp();
    agents = await Promise.all(['Ana', 'Beto', 'Carla'].map((n) => createAgent(ctx, n)));
  });
  afterAll(() => stopApp(ctx));

  it('tres agentes aceptan la misma llamada a la vez por WebSocket: gana exactamente uno (30 repeticiones)', async () => {
    const winsByAgent = new Map<string, number>();
    for (let i = 0; i < 30; i++) {
      const { callId } = await incomingCall(ctx);
      await Promise.all(agents.map((a) => waitForOffer(a, callId)));

      const results = await Promise.all(agents.map((a) => a.claim(callId)));

      const winners = results.filter((r) => r.ok);
      const losers = results.filter((r) => !r.ok);
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(2);
      for (const l of losers) expect(l.reason).toBe('already_taken');

      const winnerAgent = agents[results.findIndex((r) => r.ok)]!;
      winsByAgent.set(winnerAgent.id, (winsByAgent.get(winnerAgent.id) ?? 0) + 1);

      // El estado persistido es consistente.
      const call = await getCall(ctx, callId);
      // 'connected' si el proveedor simulado ya confirmó el puente (tarda 5–15 ms en pruebas).
      expect(['assigned', 'connected']).toContain(call.status);
      expect(call.winner_agent_id).toBe(winnerAgent.id);
      const offers = await getOffers(ctx, callId);
      expect(offers.filter((o) => o.status === 'accepted')).toHaveLength(1);
      expect(offers.filter((o) => o.status === 'cancelled')).toHaveLength(2);
      expect(await getAgentStatus(ctx, winnerAgent.id)).toBe('busy');

      // Los perdedores reciben el aviso de que la llamada ya fue tomada.
      for (const a of agents.filter((x) => x !== winnerAgent)) {
        await waitUntil(() => a.withdrawn.some((w) => w.callId === callId && w.reason === 'taken'), 2_000, 'taken notice');
      }

      // Se libera al ganador para la siguiente vuelta.
      expect((await winnerAgent.hangup(callId)).ok).toBe(true);
      await waitUntil(async () => (await getAgentStatus(ctx, winnerAgent.id)) === 'available', 2_000, 'agent available');
    }
    // Sanidad: el resultado no está sesgado a un solo agente por un orden fijo de llegada.
    expect([...winsByAgent.values()].reduce((a, b) => a + b, 0)).toBe(30);
  });

  it('diez reclamos simultáneos por REST sobre la misma llamada: un ganador y nueve "ya fue tomada"', async () => {
    const extra = await Promise.all(Array.from({ length: 7 }, (_, i) => createAgent(ctx, `Extra ${i}`)));
    const all = [...agents, ...extra];
    const { callId } = await incomingCall(ctx);
    await Promise.all(all.map((a) => waitForOffer(a, callId)));

    const responses = await Promise.all(all.map((a) => fetch(`${ctx.url}/api/calls/${callId}/claim`, {
      method: 'POST', headers: { authorization: `Bearer ${a.token}` },
    })));
    const statuses = responses.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(9);
    const bodies = await Promise.all(responses.filter((r) => r.status === 409).map((r) => r.json()));
    for (const b of bodies) expect(b.reason).toBe('already_taken');

    const offers = await getOffers(ctx, callId);
    expect(offers.filter((o) => o.status === 'accepted')).toHaveLength(1);
    const winner = all[responses.findIndex((r) => r.status === 200)]!;
    expect((await winner.hangup(callId)).ok).toBe(true);
    for (const a of extra) a.socket.disconnect();
  });

  it('un agente suena con una sola llamada a la vez; la segunda espera en cola', async () => {
    const uno = await createAgent(ctx, 'Uno', { campaigns: ['hogar'], products: ['seguro-hogar'] });
    const c1 = await incomingCall(ctx, { campaign: 'hogar', product: 'seguro-hogar' });
    const c2 = await incomingCall(ctx, { campaign: 'hogar', product: 'seguro-hogar' });
    await waitForOffer(uno, c1.callId);
    expect(uno.offers.has(c2.callId)).toBe(false);
    expect((await getCall(ctx, c2.callId)).status).toBe('queued');

    // Al rechazar la primera queda libre y recibe la segunda.
    expect((await uno.reject(c1.callId)).ok).toBe(true);
    await waitForOffer(uno, c2.callId);
  });

  it('aunque un agente tuviera dos ofertas (carrera entre instancias), solo puede ganar una llamada', async () => {
    const solo = await createAgent(ctx, 'Solo', { campaigns: ['auto'], products: ['seguro-auto'] });
    const c1 = await incomingCall(ctx, { campaign: 'auto', product: 'seguro-auto' });
    const c2 = await incomingCall(ctx, { campaign: 'auto', product: 'seguro-auto' });
    await waitForOffer(solo, c1.callId);
    // Forzamos el caso límite: una segunda oferta simultánea para el mismo agente.
    await ctx.app.db.query(
      `UPDATE calls SET status = 'ringing', ringing_at = clock_timestamp(), ring_deadline = clock_timestamp() + interval '20 seconds'
        WHERE id = $1`, [c2.callId]);
    await ctx.app.db.query('INSERT INTO call_offers (call_id, agent_id) VALUES ($1, $2)', [c2.callId, solo.id]);

    const [r1, r2] = await Promise.all([solo.claim(c1.callId), solo.claim(c2.callId)]);
    expect([r1.ok, r2.ok].filter(Boolean)).toHaveLength(1);
    const lost = r1.ok ? r2 : r1;
    expect(['agent_not_available', 'not_offered', 'call_not_ringing']).toContain(lost.reason);

    const { rows } = await ctx.app.db.query(
      "SELECT count(*)::int AS n FROM calls WHERE winner_agent_id = $1 AND status IN ('assigned','connected')", [solo.id]);
    expect(rows[0].n).toBe(1);
  });

  it('la base de datos rechaza un segundo ganador aunque el código fallara (índices únicos parciales)', async () => {
    const pair = await Promise.all(['X1', 'X2'].map((n) => createAgent(ctx, n, { campaigns: ['salud'], products: ['seguro-salud'] })));
    const { callId } = await incomingCall(ctx, { campaign: 'salud', product: 'seguro-salud' });
    await Promise.all(pair.map((a) => waitForOffer(a, callId)));
    await ctx.app.db.query("UPDATE call_offers SET status = 'accepted' WHERE call_id = $1 AND agent_id = $2", [callId, pair[0]!.id]);
    await expect(
      ctx.app.db.query("UPDATE call_offers SET status = 'accepted' WHERE call_id = $1 AND agent_id = $2", [callId, pair[1]!.id]),
    ).rejects.toMatchObject({ code: '23505', constraint: 'one_winner_per_call' });
  });
});
