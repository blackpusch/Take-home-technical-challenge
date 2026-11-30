/** API de administración: métricas y gestión de tokens de agentes. */
import { afterEach, describe, expect, it } from 'vitest';
import { createAgent, startApp, stopApp, waitUntil, type TestContext } from './helpers.js';

describe('administración', () => {
  let ctx: TestContext | undefined;
  afterEach(async () => {
    await stopApp(ctx);
    ctx = undefined;
  });

  const admin = (c: TestContext, path: string, init: RequestInit = {}) =>
    fetch(`${c.url}${path}`, { ...init, headers: { 'x-api-key': c.config.ADMIN_API_KEY, ...(init.headers ?? {}) } });

  it('una ventana de métricas no numérica usa 60 minutos en vez de fallar', async () => {
    ctx = await startApp();
    const res = await admin(ctx, '/api/metrics?window=abc');
    expect(res.status).toBe(200);
    expect((await res.json()).windowMinutes).toBe(60);
    // Un número fuera de rango se acota, no cae en el valor por defecto.
    expect((await (await admin(ctx, '/api/metrics?window=0')).json()).windowMinutes).toBe(1);
    expect((await (await admin(ctx, '/api/metrics?window=99999')).json()).windowMinutes).toBe(1440);
  });

  it('la tasa de respuesta no cuenta dos veces una llamada asignada que luego se abandonó', async () => {
    ctx = await startApp();
    const insert = (status: string, assigned: boolean, n: number) => ctx!.app.db.query(
      `INSERT INTO calls (provider, provider_call_id, from_number, campaign, product, status, assigned_at)
       VALUES ('simulator', $1, '+13055550100', 'vida', 'seguro-vida', $2, CASE WHEN $3 THEN clock_timestamp() END)`,
      [`SIM-rate-${n}`, status, assigned]);
    await insert('completed', true, 1);
    await insert('abandoned', true, 2); // el prospecto colgó después de asignarse
    await insert('abandoned', false, 3); // colgó mientras sonaba
    await insert('no_answer', false, 4);

    const { health, calls } = await (await admin(ctx, '/api/metrics')).json();
    expect(calls.assigned).toBe(2);
    expect(calls.abandoned).toBe(2);
    // Base: 2 asignadas + 1 sin respuesta + 1 abandonada antes de asignarse = 4.
    expect(health.answerRate).toBe(0.5);
    expect(health.abandonRate).toBe(0.25);
  });

  it('rotar el token de un agente cierra los sockets abiertos con el token anterior', async () => {
    ctx = await startApp();
    const ana = await createAgent(ctx, 'Ana');
    expect(ana.socket.connected).toBe(true);

    const res = await admin(ctx, `/api/agents/${ana.id}/token`, { method: 'POST' });
    expect(res.status).toBe(200);
    await waitUntil(() => !ana.socket.connected, 3_000, 'socket disconnected');
  });
});
