/** Cuando el sistema cierra una llamada por su cuenta, le pide al proveedor que cuelgue al prospecto. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { callStatus, createAgent, incomingCall, startApp, stopApp, waitForOffer, waitUntil, type TestContext } from './helpers.js';

describe('colgado del prospecto en cierres del sistema', () => {
  let ctx: TestContext | undefined;
  afterEach(async () => {
    vi.restoreAllMocks();
    await stopApp(ctx);
    ctx = undefined;
  });

  const spyHangup = (c: TestContext) => vi.spyOn(c.app.provider, 'hangup');
  const hungUp = (spy: ReturnType<typeof spyHangup>) => spy.mock.calls.map(([call]) => call.id);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('timbre vencido (no_answer)', async () => {
    ctx = await startApp({ RING_TIMEOUT_MS: 200 });
    const hangup = spyHangup(ctx);
    const ana = await createAgent(ctx, 'Ana');
    const { callId } = await incomingCall(ctx);
    await waitForOffer(ana, callId);
    await sleep(250);
    await ctx.app.engine.sweep();
    await ctx.app.engine.idle();
    expect(await callStatus(ctx, callId)).toBe('no_answer');
    expect(hungUp(hangup)).toEqual([callId]);
  });

  it('cola vencida (no_agents)', async () => {
    ctx = await startApp({ QUEUE_TIMEOUT_MS: 200 });
    const hangup = spyHangup(ctx);
    const { callId } = await incomingCall(ctx);
    await sleep(250);
    await ctx.app.engine.sweep();
    await ctx.app.engine.idle();
    expect(await callStatus(ctx, callId)).toBe('no_agents');
    expect(hungUp(hangup)).toEqual([callId]);
  });

  it('puente que el proveedor nunca confirma (bridge_timeout)', async () => {
    ctx = await startApp({ BRIDGE_TIMEOUT_MS: 100, SIM_BRIDGE_MIN_MS: 60_000, SIM_BRIDGE_MAX_MS: 60_000 });
    const hangup = spyHangup(ctx);
    const ana = await createAgent(ctx, 'Ana');
    const { callId } = await incomingCall(ctx);
    await waitForOffer(ana, callId);
    expect((await ana.claim(callId)).ok).toBe(true);
    await sleep(150);
    await ctx.app.engine.sweep();
    await ctx.app.engine.idle();
    expect(await callStatus(ctx, callId)).toBe('failed');
    expect(hungUp(hangup)).toEqual([callId]);
  });

  it('puente fallido (bridge_failed)', async () => {
    ctx = await startApp({ SIM_BRIDGE_FAILURE_RATE: 1 });
    const hangup = spyHangup(ctx);
    const ana = await createAgent(ctx, 'Ana');
    const { callId } = await incomingCall(ctx);
    await waitForOffer(ana, callId);
    expect((await ana.claim(callId)).ok).toBe(true);
    await waitUntil(async () => (await callStatus(ctx!, callId)) === 'failed', 3_000, 'failed');
    await ctx.app.engine.idle();
    expect(hungUp(hangup)).toEqual([callId]);
  });

  it('si cuelga el prospecto no se le pide al proveedor que cuelgue otra vez', async () => {
    ctx = await startApp();
    const hangup = spyHangup(ctx);
    const ana = await createAgent(ctx, 'Ana');
    const { callId, event } = await incomingCall(ctx);
    await waitForOffer(ana, callId);
    await ctx.app.engine.ingest({ type: 'call.hangup', provider: 'simulator', eventId: `evt-h-${callId}`, providerCallId: event.providerCallId });
    await ctx.app.engine.idle();
    expect(await callStatus(ctx, callId)).toBe('abandoned');
    expect(hangup).not.toHaveBeenCalled();
  });

  it('un proveedor que no responde al colgar no ocupa los turnos de distribución', async () => {
    ctx = await startApp({ QUEUE_TIMEOUT_MS: 100, DISPATCH_CONCURRENCY: 1 });
    vi.spyOn(ctx.app.provider, 'hangup').mockImplementation(() => new Promise(() => undefined)); // nunca responde
    const first = await incomingCall(ctx);
    await sleep(150);
    await ctx.app.engine.sweep(); // cierra la primera por cola vencida y pide colgar (se queda colgado)
    expect(await callStatus(ctx, first.callId)).toBe('no_agents');

    // Con un solo turno, una llamada nueva igual se despacha: el colgado no lo está ocupando.
    const ana = await createAgent(ctx, 'Ana');
    const second = await incomingCall(ctx);
    await waitForOffer(ana, second.callId);
  });
});
