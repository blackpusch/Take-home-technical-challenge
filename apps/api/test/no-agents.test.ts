/** Escenario 6: entra una llamada y no hay agentes elegibles disponibles. */
import { afterEach, describe, expect, it } from 'vitest';
import {
  callStatus, connectSocket, createAgent, getCall, incomingCall, startApp, stopApp, waitForOffer, waitUntil, type TestContext,
} from './helpers.js';

describe('sin agentes elegibles', () => {
  let ctx: TestContext | undefined;
  afterEach(async () => {
    await stopApp(ctx);
    ctx = undefined;
  });

  it('la llamada entra en cola y suena apenas un agente elegible queda disponible', async () => {
    ctx = await startApp();
    // Un agente de otra campaña no es elegible.
    const other = await createAgent(ctx, 'Otro', { campaigns: ['auto'], products: ['seguro-auto'] });
    const { callId } = await incomingCall(ctx);
    expect(await callStatus(ctx, callId)).toBe('queued');
    expect(other.offers.has(callId)).toBe(false);

    const ana = await createAgent(ctx, 'Ana', { available: false });
    expect(await callStatus(ctx, callId)).toBe('queued');
    await ana.setStatus('available');

    await waitForOffer(ana, callId);
    expect(await callStatus(ctx, callId)).toBe('ringing');
    expect((await ana.claim(callId)).ok).toBe(true);
  });

  it('las llamadas en cola se atienden en orden de llegada, también frente a llamadas nuevas', async () => {
    ctx = await startApp();
    const first = await incomingCall(ctx);
    await new Promise((r) => setTimeout(r, 5));
    const second = await incomingCall(ctx);
    const ana = await createAgent(ctx, 'Ana', { available: false });
    await ana.setStatus('available');

    await waitForOffer(ana, first.callId);
    expect(ana.offers.has(second.callId)).toBe(false);

    // Una llamada nueva no adelanta a la que ya esperaba.
    const third = await incomingCall(ctx);
    expect(await callStatus(ctx, third.callId)).toBe('queued');

    expect((await ana.claim(first.callId)).ok).toBe(true);
    await waitUntil(async () => (await callStatus(ctx!, first.callId)) === 'connected', 3_000, 'connected');
    expect((await ana.hangup(first.callId)).ok).toBe(true);
    await waitForOffer(ana, second.callId);
    expect(ana.offers.has(third.callId)).toBe(false);
  });

  it('con más llamadas que agentes, los agentes libres se reparten entre las llamadas (fan-out adaptativo)', async () => {
    ctx = await startApp();
    const calls = [await incomingCall(ctx), await incomingCall(ctx), await incomingCall(ctx)];
    const agents = [];
    for (const n of ['A1', 'A2', 'A3', 'A4', 'A5', 'A6']) agents.push(await createAgent(ctx, n));
    await waitUntil(async () => {
      const { rows } = await ctx!.app.db.query("SELECT count(*)::int AS n FROM calls WHERE status = 'ringing'");
      return rows[0].n === 3;
    }, 3_000, 'three calls ringing');
    // Ningún agente tiene más de una oferta pendiente y todas las llamadas suenan en alguien.
    const { rows } = await ctx.app.db.query(
      "SELECT agent_id, count(*)::int AS n FROM call_offers WHERE status = 'offered' GROUP BY agent_id");
    expect(rows.every((r) => r.n === 1)).toBe(true);
    for (const { callId } of calls) {
      const offers = await ctx.app.db.query("SELECT 1 FROM call_offers WHERE call_id = $1 AND status = 'offered'", [callId]);
      expect(offers.rowCount).toBeGreaterThan(0);
    }
  });

  it('si nadie aparece en QUEUE_TIMEOUT_MS, la llamada termina como sin agentes', async () => {
    ctx = await startApp({ QUEUE_TIMEOUT_MS: 150 });
    const { callId } = await incomingCall(ctx);
    expect(await callStatus(ctx, callId)).toBe('queued');
    await new Promise((r) => setTimeout(r, 200));
    await ctx.app.engine.sweep();
    const call = await getCall(ctx, callId);
    expect(call.status).toBe('no_agents');
    expect(call.end_reason).toBe('queue_timeout');
  });

  it('un agente marcado como disponible pero sin conexión no es elegible', async () => {
    // Gracia holgada: la prueba reconecta dentro del período de gracia y no debe depender de que
    // desconexión, webhook y reconexión quepan en los 200 ms por defecto de las pruebas (con la
    // máquina cargada no caben y el agente pasa a offline). La expiración se prueba en disconnect.test.ts.
    ctx = await startApp({ AGENT_GRACE_MS: 10_000 });
    const ana = await createAgent(ctx, 'Ana');
    ana.socket.disconnect();
    await waitUntil(async () => (await ctx!.app.db.query(
      "SELECT 1 FROM call_events WHERE agent_id = $1 AND type = 'agent.disconnected'", [ana.id])).rowCount, 2_000, 'disconnect');

    const { callId } = await incomingCall(ctx);
    expect(await callStatus(ctx, callId)).toBe('queued');

    // Al reconectarse (estado sigue "available" dentro del período de gracia), recibe la llamada en cola.
    const socket = await connectSocket(ctx, ana.token);
    await waitUntil(() => (socket as any).__state.offers.has(callId), 2_000, 'offer after reconnect');
  });
});
