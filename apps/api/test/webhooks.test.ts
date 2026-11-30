/**
 * Escenario 5: el proveedor envía dos veces el mismo evento.
 * En el simulador, la entrada de llamadas hace las veces de webhook del proveedor.
 */
import { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebhookDedup } from '../src/infra/redis.js';
import { incomingEvent, postWebhook, startApp, stopApp, type TestContext } from './helpers.js';

const { provider: _p, ...base } = incomingEvent();
const webhookBody = (overrides: Record<string, unknown> = {}) => {
  const { provider: _provider, ...event } = incomingEvent();
  return { ...event, ...overrides };
};

describe('webhooks del proveedor', () => {
  let ctx: TestContext;
  beforeAll(async () => {
    ctx = await startApp();
  });
  afterAll(() => stopApp(ctx));
  beforeEach(async () => {
    await ctx.app.engine.idle(); // que no quede un despacho de la prueba anterior corriendo
    await ctx.app.db.query('TRUNCATE call_events, call_offers, calls, webhook_events CASCADE');
  });

  const callCount = async () => (await ctx.app.db.query('SELECT count(*)::int AS n FROM calls')).rows[0].n as number;

  it('confirma el evento antes de marcarlo y acepta el webhook aunque falle la escritura en Redis', async () => {
    const body = webhookBody();
    let eventoConfirmado = false;
    const marca = vi.spyOn(WebhookDedup.prototype, 'markConfirmed').mockImplementationOnce(async (provider, eventId) => {
      // Una consulta desde el pool solo puede ver la fila después del COMMIT.
      const result = await ctx.app.db.query('SELECT 1 FROM webhook_events WHERE provider = $1 AND event_id = $2', [provider, eventId]);
      eventoConfirmado = result.rowCount === 1;
      throw new Error('fallo de escritura de prueba');
    });
    try {
      const respuesta = await postWebhook(ctx, body);
      expect(eventoConfirmado).toBe(true);
      expect(respuesta.status).toBe(200);
      expect((await respuesta.json()).status).toBe('processed');
      expect((await (await postWebhook(ctx, body)).json()).status).toBe('duplicate');
      expect(await callCount()).toBe(1);
    } finally {
      marca.mockRestore();
    }
  });

  it('procesa el reintento si Redis tiene una marca huérfana y crea una sola llamada', async () => {
    const body = webhookBody();
    const redis = new Redis(ctx.config.REDIS_URL);
    try {
      await redis.set(`webhook:simulator:${body.eventId}`, '1', 'EX', 86_400);
    } finally {
      redis.disconnect();
    }

    const response = await postWebhook(ctx, body);
    expect(response.status).toBe(200);
    expect((await response.json()).status).toBe('processed');
    expect(await callCount()).toBe(1);
    const evento = await ctx.app.db.query(
      'SELECT 1 FROM webhook_events WHERE provider = $1 AND event_id = $2',
      ['simulator', body.eventId],
    );
    expect(evento.rowCount).toBe(1);

    const replay = await postWebhook(ctx, body);
    expect(replay.status).toBe(200);
    expect((await replay.json()).status).toBe('duplicate');
    expect(await callCount()).toBe(1);
  });

  it('el mismo webhook enviado dos veces a la vez crea una sola llamada', async () => {
    const body = webhookBody();
    const [a, b] = await Promise.all([postWebhook(ctx, body), postWebhook(ctx, body)]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const results = [await a.json(), await b.json()].map((r) => r.status).sort();
    expect(results).toEqual(['duplicate', 'processed']);
    expect(await callCount()).toBe(1);
  });

  it('diez reintentos simultáneos del mismo evento siguen creando una sola llamada', async () => {
    const body = webhookBody();
    const responses = await Promise.all(Array.from({ length: 10 }, () => postWebhook(ctx, body)));
    const statuses = await Promise.all(responses.map((r) => r.json().then((j) => j.status)));
    expect(statuses.filter((s) => s === 'processed')).toHaveLength(1);
    expect(statuses.filter((s) => s === 'duplicate')).toHaveLength(9);
    expect(await callCount()).toBe(1);
  });

  it('un reintento con otro eventId pero la misma llamada del proveedor no la duplica', async () => {
    const first = webhookBody();
    const retry = { ...first, eventId: 'evt-retry-' + first.eventId };
    expect((await (await postWebhook(ctx, first)).json()).status).toBe('processed');
    expect((await (await postWebhook(ctx, retry)).json()).status).toBe('duplicate');
    expect(await callCount()).toBe(1);
  });

  it('si Redis pierde la marca, PostgreSQL sigue bloqueando el duplicado (segunda capa)', async () => {
    const body = webhookBody();
    await postWebhook(ctx, body);
    const redis = new Redis(ctx.config.REDIS_URL);
    await redis.flushdb();
    redis.disconnect();
    expect((await (await postWebhook(ctx, body)).json()).status).toBe('duplicate');
    expect(await callCount()).toBe(1);
  });

  it('rechaza webhooks sin firma válida (401) y payloads inválidos (400)', async () => {
    const body = webhookBody();
    expect((await postWebhook(ctx, body, { signature: 'sha256=deadbeef' })).status).toBe(401);
    expect((await postWebhook(ctx, { ...body, campaign: undefined })).status).toBe(400);
    expect(await callCount()).toBe(0);
  });

  it('el simulador con duplicate=true envía el mismo evento dos veces y crea una llamada', async () => {
    const res = await fetch(`${ctx.url}/api/simulator/calls`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': ctx.config.ADMIN_API_KEY },
      body: JSON.stringify({ campaign: base.campaign, product: base.product, duplicate: true }),
    });
    expect(res.status).toBe(201);
    const results = (await res.json()).map((r: { status: string }) => r.status).sort();
    expect(results).toEqual(['duplicate', 'processed']);
    expect(await callCount()).toBe(1);
  });

  it('un colgado que llega antes que la llamada se reintenta (503) y se aplica cuando la llamada existe', async () => {
    const incoming = webhookBody();
    const hangup = { type: 'call.hangup', eventId: `evt-hangup-${incoming.providerCallId}`, providerCallId: incoming.providerCallId };

    const early = await postWebhook(ctx, hangup);
    expect(early.status).toBe(503);
    expect(early.headers.get('retry-after')).toBe('1');
    expect((await early.json()).status).toBe('unknown_call');
    const recorded = await ctx.app.db.query('SELECT 1 FROM webhook_events WHERE event_id = $1', [hangup.eventId]);
    expect(recorded.rowCount).toBe(0);

    expect((await postWebhook(ctx, incoming)).status).toBe(200);
    // El reintento del proveedor, con el mismo eventId, ya no se toma por duplicado.
    const retry = await postWebhook(ctx, hangup);
    expect(retry.status).toBe(200);
    expect((await retry.json()).status).toBe('processed');
    await ctx.app.engine.idle();
    const { rows } = await ctx.app.db.query('SELECT status, end_reason FROM calls WHERE provider_call_id = $1', [incoming.providerCallId]);
    expect(rows[0]).toEqual({ status: 'abandoned', end_reason: 'prospect_hangup' });
  });
});
