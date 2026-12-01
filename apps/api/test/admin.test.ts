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

  it('pagina Todas por fecha y conserva el total al terminar una activa fuera de la página', async () => {
    ctx = await startApp();
    await ctx.app.db.query(`
      INSERT INTO calls (provider, provider_call_id, from_number, campaign, product, status, received_at)
      SELECT 'sim', 'page-' || n, 'demo', 'vida', 'demo',
             CASE WHEN n <= 501 THEN 'queued' ELSE 'completed' END,
             timestamptz '2026-01-01' + n * interval '1 second'
        FROM generate_series(1, 801) AS n`);
    const read = async (filter: string, offset: number) => {
      const response = await admin(ctx!, `/api/calls?status=${filter}&offset=${offset}&limit=50&includeTotals=1`);
      expect(response.status).toBe(200);
      return response.json();
    };
    const page = await read('all', 200);
    expect(page.items.map((c: { provider_call_id: string }) => c.provider_call_id))
      .toEqual(Array.from({ length: 50 }, (_, i) => 'page-' + (601 - i)));
    expect(page.totals).toEqual({ all: 801, active: 501, ended: 300 });
    await ctx.app.db.query("UPDATE calls SET status = 'abandoned' WHERE provider_call_id = 'page-1'");
    const last = await read('active', 500);
    expect(last.offset).toBe(450);
    expect(last.items).toHaveLength(50);
    expect(last.totals).toEqual({ all: 801, active: 500, ended: 301 });
  });

  it('reutiliza el agente de ejemplo al repetir la petición, incluso en paralelo', async () => {
    ctx = await startApp();
    const url = '/api/agents/samples/' + 'a'.repeat(32);
    const create = (name: string) => admin(ctx!, url, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, campaigns: ['vida'], products: ['seguro'] }),
    });
    const responses = await Promise.all([create('Ana'), create('Ana')]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 201]);
    const [first, second] = await Promise.all(responses.map(r => r.json()));
    expect(first.id).toBe(second.id);
    expect((await (await create('Ana')).json()).id).toBe(first.id);
    expect((await create('Otro nombre')).status).toBe(409);
    const agents = await ctx.app.agents.get(first.id);
    expect(agents?.name).toBe('Ana');
  });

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

  it('filtra llamadas activas en servidor con total y paginación aunque haya 200 terminadas después', async () => {
    ctx = await startApp();
    await ctx.app.db.query(
      `INSERT INTO calls (provider, provider_call_id, from_number, campaign, product, status, received_at)
       VALUES ('simulator', 'SIM-old-active', '+13055550000', 'vida', 'seguro-vida', 'ringing', clock_timestamp() - interval '10 minutes')`,
    );
    await ctx.app.db.query(
      `INSERT INTO calls (provider, provider_call_id, from_number, campaign, product, status, received_at, ended_at)
       SELECT 'simulator', 'SIM-ended-' || gs, '+13055551' || lpad(gs::text, 3, '0'), 'vida', 'seguro-vida',
              'completed', clock_timestamp() - make_interval(secs => (205 - gs)), clock_timestamp()
         FROM generate_series(1, 200) AS gs`,
    );

    const activeRes = await admin(ctx, '/api/calls?status=active&limit=50&offset=0&includeTotal=1');
    expect(activeRes.status).toBe(200);
    const activePage = await activeRes.json();
    expect(activePage.total).toBe(1);
    expect(activePage.items).toHaveLength(1);
    expect(activePage.items[0].provider_call_id).toBe('SIM-old-active');

    const endedPage1 = await (await admin(ctx, '/api/calls?status=ended&limit=50&offset=0&includeTotal=1')).json();
    const endedPage2 = await (await admin(ctx, '/api/calls?status=ended&limit=50&offset=50&includeTotal=1')).json();
    expect(endedPage1.total).toBe(200);
    expect(endedPage1.items).toHaveLength(50);
    expect(endedPage2.items).toHaveLength(50);
    expect(endedPage1.items[0].id).not.toBe(endedPage2.items[0].id);

    // Compatibilidad retroactiva: sin includeTotal devuelve el arreglo directo.
    const legacy = await (await admin(ctx, '/api/calls?limit=10')).json();
    expect(Array.isArray(legacy)).toBe(true);
    expect(legacy).toHaveLength(10);
  });

  it('valida los límites del número de origen en el simulador (vacío, 2, 3, 32 y 33 caracteres)', async () => {
    ctx = await startApp();
    const postSim = (extra: Record<string, unknown>) => admin(ctx!, '/api/simulator/calls', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ campaign: 'vida', product: 'seguro-vida', count: 1, ...extra }),
    });

    expect((await postSim({})).status).toBe(201);
    const tooShort = await postSim({ from: '12' });
    expect(tooShort.status).toBe(400);
    const shortBody = await tooShort.json();
    expect(shortBody.error).toBe('invalid_request');
    expect(shortBody.details.some((d: { path?: string[] }) => d.path?.includes('from'))).toBe(true);

    expect((await postSim({ from: '123' })).status).toBe(201);
    expect((await postSim({ from: '1'.repeat(32) })).status).toBe(201);
    expect((await postSim({ from: '1'.repeat(33) })).status).toBe(400);
  });

  it('el socket del agente expone agent.sync por ack y devuelve motivos explícitos en reject/hangup', async () => {
    ctx = await startApp();
    const ana = await createAgent(ctx, 'Ana');
    const sync = await ana.socket.timeout(3_000).emitWithAck('agent.sync', {});
    expect(sync.ok).toBe(true);
    expect(sync.agent.id).toBe(ana.id);
    expect(sync.offers).toEqual([]);
    expect(sync.activeCall).toBeNull();

    const missingId = '00000000-0000-4000-8000-000000000001';
    const rej = await ana.reject(missingId);
    expect(rej).toEqual({ ok: false, reason: 'not_offered' });
    const hup = await ana.hangup(missingId);
    expect(hup).toEqual({ ok: false, reason: 'not_your_active_call' });
  });
});
