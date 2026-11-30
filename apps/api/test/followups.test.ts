/** La redistribución que sigue a un reclamo o rechazo corre en segundo plano y no retrasa la respuesta. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  callStatus, createAgent, getAgentStatus, incomingCall, startApp, stopApp, waitForOffer, type TestContext,
} from './helpers.js';

const SLOW_MS = 1_500;

describe('tareas posteriores al COMMIT', () => {
  let ctx: TestContext | undefined;
  afterEach(async () => {
    vi.restoreAllMocks();
    await stopApp(ctx);
    ctx = undefined;
  });

  it('el ganador recibe su confirmación sin esperar a que se drenen los agentes que perdieron', async () => {
    ctx = await startApp();
    const ana = await createAgent(ctx, 'Ana');
    const beto = await createAgent(ctx, 'Beto');
    const carla = await createAgent(ctx, 'Carla');
    const { callId } = await incomingCall(ctx);
    await Promise.all([ana, beto, carla].map((a) => waitForOffer(a, callId)));

    const engine = ctx.app.engine;
    const original = engine.drainForAgent.bind(engine);
    const drain = vi.spyOn(engine, 'drainForAgent').mockImplementation(async (id) => {
      await new Promise((r) => setTimeout(r, SLOW_MS));
      return original(id);
    });

    const started = Date.now();
    const claim = await ana.claim(callId);
    const elapsed = Date.now() - started;

    expect(claim.ok).toBe(true);
    expect(elapsed).toBeLessThan(SLOW_MS);
    expect(await getAgentStatus(ctx, ana.id)).toBe('busy');
    // El drenado de los perdedores sí ocurre, solo que después de responder.
    await engine.idle();
    expect(drain.mock.calls.map(([id]) => id).sort()).toEqual([beto.id, carla.id].sort());
  });

  it('el rechazo responde sin esperar al nuevo despacho', async () => {
    ctx = await startApp();
    const ana = await createAgent(ctx, 'Ana');
    const { callId } = await incomingCall(ctx);
    await waitForOffer(ana, callId);

    const engine = ctx.app.engine;
    const original = engine.dispatch.bind(engine);
    const dispatch = vi.spyOn(engine, 'dispatch').mockImplementation(async (id) => {
      await new Promise((r) => setTimeout(r, SLOW_MS));
      return original(id);
    });

    const started = Date.now();
    expect((await ana.reject(callId)).ok).toBe(true);
    expect(Date.now() - started).toBeLessThan(SLOW_MS);
    // El nuevo despacho sí ocurre después: sin otros agentes, la llamada vuelve a la cola.
    await engine.idle();
    expect(dispatch.mock.calls.map(([id]) => id)).toContain(callId);
    expect(await callStatus(ctx, callId)).toBe('queued');
  });

  it('la redistribución pasa delante de las llamadas nuevas y nunca se supera DISPATCH_CONCURRENCY', async () => {
    ctx = await startApp({ DISPATCH_CONCURRENCY: 2 });
    const engine = ctx.app.engine as unknown as {
      background: (work: () => Promise<unknown>, label: string, priority?: 'urgent' | 'normal') => void;
      idle: () => Promise<void>;
    };
    const order: string[] = [];
    let running = 0;
    let peak = 0;
    const task = (name: string, ms = 30) => async () => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, ms));
      order.push(name);
      running--;
    };
    // Dos tareas ocupan los turnos; luego entran tres llamadas nuevas y después una redistribución.
    engine.background(task('a'), 'a', 'normal');
    engine.background(task('b'), 'b', 'normal');
    for (const n of ['n1', 'n2', 'n3']) engine.background(task(n), n, 'normal');
    engine.background(task('drain'), 'drain', 'urgent');
    await engine.idle();

    expect(peak).toBe(2);
    expect(order.indexOf('drain')).toBeLessThan(order.indexOf('n1'));
    expect(order).toHaveLength(6);
  });
});
