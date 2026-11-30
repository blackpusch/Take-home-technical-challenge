/** Escenario 3: un agente pierde conexión antes de aceptar, o justo después de aceptar. */
import { afterEach, describe, expect, it } from 'vitest';
import {
  callStatus, connectSocket, createAgent, getAgentStatus, getOffers, incomingCall, startApp, stopApp, waitForOffer, waitUntil,
  type TestContext,
} from './helpers.js';

describe('desconexión de agentes', () => {
  let ctx: TestContext | undefined;
  afterEach(async () => {
    await stopApp(ctx);
    ctx = undefined;
  });

  it('pierde conexión antes de aceptar: su oferta se pierde y otro agente puede tomar la llamada', async () => {
    ctx = await startApp();
    const [ana, beto] = await Promise.all([createAgent(ctx, 'Ana'), createAgent(ctx, 'Beto')]);
    const { callId } = await incomingCall(ctx);
    await Promise.all([waitForOffer(ana, callId), waitForOffer(beto, callId)]);

    ana.socket.disconnect();
    await waitUntil(async () => (await getOffers(ctx!, callId)).find((o) => o.agent_id === ana.id)?.status === 'lost', 2_000, 'offer lost');
    expect(await callStatus(ctx, callId)).toBe('ringing');

    // Aunque intente aceptar por REST con su token, ya no puede.
    const res = await fetch(`${ctx.url}/api/calls/${callId}/claim`, { method: 'POST', headers: { authorization: `Bearer ${ana.token}` } });
    expect(res.status).toBe(409);
    expect((await res.json()).reason).toBe('not_offered');

    expect((await beto.claim(callId)).ok).toBe(true);
  });

  it('si el único agente con la oferta se desconecta, la llamada vuelve a la cola y se le reofrece al reconectarse', async () => {
    ctx = await startApp({ AGENT_GRACE_MS: 2_000 });
    const ana = await createAgent(ctx, 'Ana');
    const { callId } = await incomingCall(ctx);
    await waitForOffer(ana, callId);
    ana.socket.disconnect();
    await waitUntil(async () => (await callStatus(ctx!, callId)) === 'queued', 2_000, 'queued');

    const socket = await connectSocket(ctx, ana.token);
    await waitUntil(() => (socket as any).__state.offers.has(callId), 2_000, 'offer again');
    const claim = await socket.timeout(5_000).emitWithAck('call.claim', { callId });
    expect(claim.ok).toBe(true);
  });

  it('si no vuelve dentro del período de gracia, el agente queda offline', async () => {
    ctx = await startApp({ AGENT_GRACE_MS: 100 });
    const ana = await createAgent(ctx, 'Ana');
    ana.socket.disconnect();
    await waitUntil(async () => (await getAgentStatus(ctx!, ana.id)) === 'offline', 2_000, 'offline');
  });

  it('si vuelve dentro del período de gracia, conserva su estado', async () => {
    ctx = await startApp({ AGENT_GRACE_MS: 400 });
    const ana = await createAgent(ctx, 'Ana');
    ana.socket.disconnect();
    await new Promise((r) => setTimeout(r, 100));
    await connectSocket(ctx, ana.token);
    await new Promise((r) => setTimeout(r, 500));
    expect(await getAgentStatus(ctx, ana.id)).toBe('available');
  });

  it('pierde conexión justo después de aceptar: la llamada sigue suya y al reconectarse la recupera', async () => {
    ctx = await startApp({ AGENT_GRACE_MS: 100 });
    const ana = await createAgent(ctx, 'Ana');
    const { callId } = await incomingCall(ctx);
    await waitForOffer(ana, callId);
    expect((await ana.claim(callId)).ok).toBe(true);
    ana.socket.disconnect();

    // La asignación vive en la base de datos; el proveedor conecta la voz igual.
    await waitUntil(async () => (await callStatus(ctx!, callId)) === 'connected', 3_000, 'connected');
    await new Promise((r) => setTimeout(r, 200)); // pasa el período de gracia
    expect(await getAgentStatus(ctx, ana.id)).toBe('busy'); // en llamada: no pasa a offline

    const socket = await connectSocket(ctx, ana.token);
    const sync = (socket as any).__state.received.find((e: any) => e.event === 'agent.sync')?.payload;
    expect(sync.activeCall.callId).toBe(callId);
    expect(sync.activeCall.status).toBe('connected');

    // Y puede colgarla desde la nueva conexión.
    const hangup = await socket.timeout(5_000).emitWithAck('call.hangup', { callId });
    expect(hangup.ok).toBe(true);
  });
});
