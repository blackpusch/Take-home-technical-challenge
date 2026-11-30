/** Escenario 4: los agentes reciben la notificación en tiempos distintos. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgent, getCall, getOffers, incomingCall, startApp, stopApp, waitUntil, type TestContext } from './helpers.js';

describe('latencia de notificación', () => {
  let ctx: TestContext;
  beforeAll(async () => {
    ctx = await startApp();
  });
  afterAll(() => stopApp(ctx));

  it('mide por agente cuánto tardó en llegarle la oferta y lo expone en las métricas', async () => {
    const fast = await createAgent(ctx, 'Rápida', { deliveryDelayMs: 0 });
    const slow = await createAgent(ctx, 'Lento', { deliveryDelayMs: 300 });
    const { callId } = await incomingCall(ctx);

    await waitUntil(async () => (await getOffers(ctx, callId)).every((o) => o.delivered_at), 3_000, 'deliveries');
    const offers = await getOffers(ctx, callId);
    const latency = (id: string) => {
      const o = offers.find((x) => x.agent_id === id)!;
      return o.delivered_at!.getTime() - o.offered_at.getTime();
    };
    // Comparación relativa: un umbral absoluto para el rápido (p. ej. < 150 ms) depende de la carga
    // de la máquina que corre las pruebas. El lento recorre el mismo camino más 300 ms de retraso.
    expect(latency(slow.id)).toBeGreaterThanOrEqual(300);
    expect(latency(fast.id)).toBeLessThan(latency(slow.id));

    // El más rápido en recibir tiene ventaja real para ganar, y el backend lo registra.
    expect((await fast.claim(callId)).ok).toBe(true);
    expect((await slow.claim(callId)).reason).toBe('already_taken');

    const call = await getCall(ctx, callId);
    expect(call.received_at.getTime()).toBeLessThanOrEqual(call.ringing_at.getTime());
    expect(call.ringing_at.getTime()).toBeLessThanOrEqual(call.assigned_at.getTime());

    const metrics = await ctx.app.queries.metrics();
    expect(metrics.timings.p95DeliveryMs).toBeGreaterThanOrEqual(latency(fast.id));
    expect(metrics.timings.avgAssignMs).not.toBeNull();
    expect(metrics.health.lostRaces).toBe(1);
  });
});
