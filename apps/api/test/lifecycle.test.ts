/** Ciclo de vida completo y cierres: timbre vencido, prospecto que cuelga, rechazos, fallo del puente. */
import { afterEach, describe, expect, it } from 'vitest';
import {
  callStatus, createAgent, getAgentStatus, getCall, getOffers, incomingCall, startApp, stopApp, waitForOffer, waitUntil,
  type TestContext,
} from './helpers.js';

describe('ciclo de vida de la llamada', () => {
  let ctx: TestContext | undefined;
  afterEach(async () => {
    await stopApp(ctx);
    ctx = undefined;
  });

  it('flujo completo: suena, se asigna, el proveedor conecta, el agente cuelga y vuelve a estar disponible', async () => {
    ctx = await startApp();
    const ana = await createAgent(ctx, 'Ana');
    const { callId } = await incomingCall(ctx);
    expect(await callStatus(ctx, callId)).toBe('ringing');
    await waitForOffer(ana, callId);
    await waitUntil(async () => (await getOffers(ctx!, callId))[0]?.delivered_at, 2_000, 'delivery ack');

    const claim = await ana.claim(callId);
    expect(claim.ok).toBe(true);
    // La consola recibe cuándo se asignó, para mostrar cuánto lleva en llamada.
    expect(new Date(claim.call.assignedAt).getTime()).toBeGreaterThan(0);
    expect(await getAgentStatus(ctx, ana.id)).toBe('busy');

    // El proveedor simulado confirma el puente por webhook unos milisegundos después.
    await waitUntil(async () => (await callStatus(ctx!, callId)) === 'connected', 3_000, 'connected');
    expect((await ana.hangup(callId)).ok).toBe(true);

    const call = await getCall(ctx, callId);
    expect(call.status).toBe('completed');
    expect(call.end_reason).toBe('agent_hangup');
    expect(await getAgentStatus(ctx, ana.id)).toBe('available');

    // Las marcas de tiempo existen y avanzan en orden.
    const order = [call.received_at, call.ringing_at, call.assigned_at, call.connected_at, call.ended_at].map((d: Date) => d.getTime());
    expect(order).toEqual([...order].sort((a, b) => a - b));

    // Cada paso queda registrado como evento con marca de tiempo.
    const { rows } = await ctx.app.db.query('SELECT type, at FROM call_events WHERE call_id = $1 ORDER BY id', [callId]);
    expect(rows.map((r) => r.type)).toEqual([
      'call.received', 'call.ringing', 'offer.sent', 'offer.delivered', 'claim.won', 'call.assigned', 'call.connected', 'call.completed',
    ]);
    const times = rows.map((r) => (r.at as Date).getTime());
    expect(times).toEqual([...times].sort((a, b) => a - b));
  });

  it('si nadie contesta en RING_TIMEOUT_MS la llamada queda como no contestada y las ofertas expiran', async () => {
    ctx = await startApp({ RING_TIMEOUT_MS: 200 });
    const ana = await createAgent(ctx, 'Ana');
    const { callId } = await incomingCall(ctx);
    await waitForOffer(ana, callId);

    await new Promise((r) => setTimeout(r, 250));
    expect(await ctx.app.engine.sweep()).toBe(1);

    const call = await getCall(ctx, callId);
    expect(call.status).toBe('no_answer');
    expect(call.end_reason).toBe('ring_timeout');
    expect((await getOffers(ctx, callId))[0]!.status).toBe('expired');
    await waitUntil(() => ana.withdrawn.some((w) => w.callId === callId && w.reason === 'expired'), 2_000, 'expired notice');
    expect((await ana.claim(callId)).reason).toBe('call_not_ringing');
  });

  it('si el prospecto cuelga mientras suena, la llamada queda abandonada y nadie puede tomarla', async () => {
    ctx = await startApp();
    const [ana, beto] = await Promise.all([createAgent(ctx, 'Ana'), createAgent(ctx, 'Beto')]);
    const { callId, event } = await incomingCall(ctx);
    await Promise.all([waitForOffer(ana, callId), waitForOffer(beto, callId)]);

    await ctx.app.engine.ingest({ type: 'call.hangup', provider: 'simulator', eventId: 'hangup-1', providerCallId: event.providerCallId });

    const call = await getCall(ctx, callId);
    expect(call.status).toBe('abandoned');
    expect(call.end_reason).toBe('prospect_hangup');
    expect((await getOffers(ctx, callId)).every((o) => o.status === 'cancelled')).toBe(true);
    for (const a of [ana, beto]) {
      await waitUntil(() => a.withdrawn.some((w) => w.callId === callId && w.reason === 'cancelled'), 2_000, 'cancel notice');
    }
    const late = await ana.claim(callId);
    expect(late.ok).toBe(false);
    expect(late.reason).toBe('call_not_ringing');
  });

  it('el prospecto colgando y un agente aceptando al mismo tiempo nunca dejan un estado imposible', async () => {
    ctx = await startApp();
    const ana = await createAgent(ctx, 'Ana');
    for (let i = 0; i < 20; i++) {
      const { callId, event } = await incomingCall(ctx);
      await waitForOffer(ana, callId);
      const [claim] = await Promise.all([
        ana.claim(callId),
        ctx.app.engine.ingest({ type: 'call.hangup', provider: 'simulator', eventId: `h-${i}`, providerCallId: event.providerCallId }),
      ]);
      const call = await getCall(ctx, callId);
      if (claim.ok) {
        // Ganó el agente y luego colgó el prospecto: el agente debe quedar libre.
        expect(['assigned', 'connected', 'completed', 'abandoned']).toContain(call.status);
      } else {
        expect(call.status).toBe('abandoned');
        expect(call.winner_agent_id).toBeNull();
      }
      await waitUntil(async () => !['assigned', 'connected'].includes(await callStatus(ctx!, callId))
        || (await ana.hangup(callId)).ok, 2_000, 'call closed');
      await waitUntil(async () => (await getAgentStatus(ctx!, ana.id)) === 'available', 2_000, 'agent free');
    }
  });

  it('si todos rechazan, vuelve a la cola: la toma otro agente o se cierra al vencer la espera', async () => {
    ctx = await startApp({ QUEUE_TIMEOUT_MS: 300 });
    const [ana, beto] = await Promise.all([createAgent(ctx, 'Ana'), createAgent(ctx, 'Beto')]);
    const { callId } = await incomingCall(ctx);
    await Promise.all([waitForOffer(ana, callId), waitForOffer(beto, callId)]);

    expect((await ana.reject(callId)).ok).toBe(true);
    expect(await callStatus(ctx, callId)).toBe('ringing');
    expect((await beto.reject(callId)).ok).toBe(true);

    // El prospecto sigue en línea: no se descarta, vuelve a la cola.
    await waitUntil(async () => (await callStatus(ctx!, callId)) === 'queued', 2_000, 'queued');
    // A quienes la rechazaron no se les vuelve a ofrecer, pero a un agente nuevo sí.
    const carla = await createAgent(ctx, 'Carla');
    await waitForOffer(carla, callId);
    expect(ana.received.filter((e) => e.event === 'call.offer' && e.payload.callId === callId)).toHaveLength(1);
    expect((await carla.reject(callId)).ok).toBe(true);

    await new Promise((r) => setTimeout(r, 350));
    await ctx.app.engine.sweep();
    const call = await getCall(ctx, callId);
    expect(call.status).toBe('no_agents');
    expect(call.end_reason).toBe('queue_timeout');
  });

  it('las llamadas que esperan mientras todos los agentes están ocupados no se pierden', async () => {
    ctx = await startApp();
    const ana = await createAgent(ctx, 'Ana');
    const first = await incomingCall(ctx);
    const second = await incomingCall(ctx);
    await waitForOffer(ana, first.callId);
    expect(await callStatus(ctx, second.callId)).toBe('queued');

    // Ana toma la primera; la segunda sigue esperando en cola.
    expect((await ana.claim(first.callId)).ok).toBe(true);
    expect(await callStatus(ctx, second.callId)).toBe('queued');

    // Al colgar la primera, Ana recibe la segunda.
    expect((await ana.hangup(first.callId)).ok).toBe(true);
    await waitForOffer(ana, second.callId);
    expect((await ana.claim(second.callId)).ok).toBe(true);
  });

  it('si el proveedor no logra conectar al ganador, la llamada falla y el agente queda libre', async () => {
    ctx = await startApp({ SIM_BRIDGE_FAILURE_RATE: 1 });
    const ana = await createAgent(ctx, 'Ana');
    const { callId } = await incomingCall(ctx);
    await waitForOffer(ana, callId);
    expect((await ana.claim(callId)).ok).toBe(true);

    await waitUntil(async () => (await callStatus(ctx!, callId)) === 'failed', 3_000, 'failed');
    expect(await getAgentStatus(ctx, ana.id)).toBe('available');
  });

  it('recupera una llamada guardada que no alcanzó a despacharse (por ejemplo, tras un reinicio)', async () => {
    ctx = await startApp();
    const ana = await createAgent(ctx, 'Ana');
    // Simula el caso: el webhook se guardó, pero el proceso murió antes de despachar.
    const { rows } = await ctx.app.db.query(
      `INSERT INTO calls (provider, provider_call_id, from_number, campaign, product, status, received_at)
       VALUES ('simulator', 'SIM-orphan', '+13055550199', 'vida', 'seguro-vida', 'received', clock_timestamp() - interval '3 seconds')
       RETURNING id`);
    const callId = rows[0].id;
    await ctx.app.engine.sweep();
    await waitForOffer(ana, callId);
    expect(await callStatus(ctx, callId)).toBe('ringing');
  });

  it('el prospecto que cuelga una llamada conectada la deja completada', async () => {
    ctx = await startApp();
    const ana = await createAgent(ctx, 'Ana');
    const { callId, event } = await incomingCall(ctx);
    await waitForOffer(ana, callId);
    await ana.claim(callId);
    await waitUntil(async () => (await callStatus(ctx!, callId)) === 'connected', 3_000, 'connected');

    await ctx.app.engine.ingest({ type: 'call.hangup', provider: 'simulator', eventId: 'bye', providerCallId: event.providerCallId });
    const call = await getCall(ctx, callId);
    expect(call.status).toBe('completed');
    expect(call.end_reason).toBe('prospect_hangup');
    expect(await getAgentStatus(ctx, ana.id)).toBe('available');
  });
});
