import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { io, type Socket } from 'socket.io-client';
import { Redis } from 'ioredis';
import { buildApp, type App } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import type { ProviderEvent } from '../src/domain/types.js';
import { SIGNATURE_HEADER, signPayload } from '../src/telephony/simulated-provider.js';

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://ecomfy:ecomfy@localhost:5432/ecomfy_test';
export const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/15';

export interface TestContext {
  app: App;
  config: Config;
  url: string;
  sockets: Socket[];
}

/** Levanta la app completa (HTTP + WebSocket) sobre una base de datos de prueba vacía. */
export async function startApp(overrides: Partial<Record<keyof Config, unknown>> = {}): Promise<TestContext> {
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: TEST_DATABASE_URL,
    REDIS_URL: TEST_REDIS_URL,
    DATABASE_POOL_SIZE: 30,
    RING_TIMEOUT_MS: 20_000,
    QUEUE_TIMEOUT_MS: 60_000,
    AGENT_GRACE_MS: 200,
    SIM_BRIDGE_MIN_MS: 5,
    SIM_BRIDGE_MAX_MS: 15,
    ...overrides,
  });
  await resetState(config);
  const app = await buildApp(config, { disableSweeper: true, logger: false });
  await app.http.listen({ port: 0, host: '127.0.0.1' });
  const { port } = app.http.server.address() as AddressInfo;
  return { app, config, url: `http://127.0.0.1:${port}`, sockets: [] };
}

export async function stopApp(ctx: TestContext | undefined) {
  if (!ctx) return;
  for (const s of ctx.sockets) s.disconnect();
  await ctx.app.close();
}

async function resetState(config: Config) {
  const { createPool, migrate } = await import('../src/db/pool.js');
  const db = createPool(config.DATABASE_URL, 2);
  await migrate(db);
  await db.query('TRUNCATE call_events, call_offers, calls, agents, webhook_events RESTART IDENTITY CASCADE');
  await db.end();
  const redis = new Redis(config.REDIS_URL);
  await redis.flushdb();
  redis.disconnect();
}

export async function waitUntil<T>(fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, timeoutMs = 5_000, label = 'condition'): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value as T;
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export interface TestAgent {
  id: string;
  token: string;
  socket: Socket;
  offers: Map<string, unknown>;
  withdrawn: Array<{ callId: string; reason: string }>;
  received: Array<{ event: string; payload: any }>;
  claim: (callId: string) => Promise<any>;
  reject: (callId: string) => Promise<any>;
  hangup: (callId: string) => Promise<any>;
  setStatus: (status: string) => Promise<any>;
}

interface AgentOptions {
  campaigns?: string[];
  products?: string[];
  available?: boolean;
  /** Retraso artificial antes de confirmar la recepción de una oferta (simula red lenta). */
  deliveryDelayMs?: number;
}

export async function createAgent(ctx: TestContext, name: string, opts: AgentOptions = {}): Promise<TestAgent> {
  const { agent, token } = await ctx.app.agents.create({
    name,
    campaigns: opts.campaigns ?? ['vida'],
    products: opts.products ?? ['seguro-vida'],
  });
  const socket = await connectSocket(ctx, token, opts.deliveryDelayMs ?? 0);
  const state = (socket as any).__state as Pick<TestAgent, 'offers' | 'withdrawn' | 'received'>;
  const ack = (event: string, payload: unknown) => socket.timeout(5_000).emitWithAck(event, payload);
  const testAgent: TestAgent = {
    id: agent.id,
    token,
    socket,
    ...state,
    claim: (callId) => ack('call.claim', { callId }),
    reject: (callId) => ack('call.reject', { callId }),
    hangup: (callId) => ack('call.hangup', { callId }),
    setStatus: (status) => ack('agent.status', { status }),
  };
  if (opts.available !== false) {
    const res = await testAgent.setStatus('available');
    if (!res.ok) throw new Error(`could not set available: ${res.reason}`);
  }
  return testAgent;
}

export async function connectSocket(ctx: TestContext, token: string, deliveryDelayMs = 0): Promise<Socket> {
  const socket = io(ctx.url, { auth: { role: 'agent', token }, transports: ['websocket'], reconnection: false, forceNew: true });
  const state = { offers: new Map<string, unknown>(), withdrawn: [] as Array<{ callId: string; reason: string }>, received: [] as any[] };
  (socket as any).__state = state;
  socket.onAny((event, payload) => state.received.push({ event, payload }));
  socket.on('call.offer', (offer: { callId: string }) => {
    state.offers.set(offer.callId, offer);
    setTimeout(() => socket.emit('offer.delivered', { callId: offer.callId }), deliveryDelayMs);
  });
  socket.on('call.withdrawn', (w) => state.withdrawn.push(w));
  ctx.sockets.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once('agent.sync', () => resolve());
    socket.once('connect_error', reject);
  });
  return socket;
}

export function incomingEvent(overrides: Partial<Extract<ProviderEvent, { type: 'call.incoming' }>> = {}) {
  return {
    type: 'call.incoming' as const,
    provider: 'simulator',
    eventId: `evt-${randomUUID()}`,
    providerCallId: `SIM-${randomUUID()}`,
    from: '+13055550100',
    campaign: 'vida',
    product: 'seguro-vida',
    occurredAt: new Date().toISOString(),
    ...overrides,
  };
}

/** Simula una llamada entrante por el mismo camino que un webhook del proveedor. */
export async function incomingCall(ctx: TestContext, overrides: Parameters<typeof incomingEvent>[0] = {}) {
  const event = incomingEvent(overrides);
  const res = await ctx.app.engine.ingest(event);
  if (res.status !== 'processed' || !res.callId) throw new Error(`unexpected ingest result ${JSON.stringify(res)}`);
  const callId = res.callId;
  // El despacho es asíncrono: esperamos a que la llamada salga de 'received'.
  await waitUntil(async () => (await callStatus(ctx, callId)) !== 'received', 3_000, 'dispatch');
  return { callId, event };
}

/** Envía un webhook HTTP firmado, exactamente como lo haría el proveedor. */
export async function postWebhook(ctx: TestContext, body: unknown, opts: { signature?: string } = {}) {
  const raw = JSON.stringify(body);
  return fetch(`${ctx.url}/webhooks/simulator`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [SIGNATURE_HEADER]: opts.signature ?? signPayload(ctx.config.WEBHOOK_SECRET, raw) },
    body: raw,
  });
}

export async function getCall(ctx: TestContext, callId: string) {
  const { rows } = await ctx.app.db.query('SELECT * FROM calls WHERE id = $1', [callId]);
  return rows[0];
}

export async function getOffers(ctx: TestContext, callId: string) {
  const { rows } = await ctx.app.db.query('SELECT * FROM call_offers WHERE call_id = $1', [callId]);
  return rows as Array<{ agent_id: string; status: string; offered_at: Date; delivered_at: Date | null; responded_at: Date | null }>;
}

export async function getAgentStatus(ctx: TestContext, agentId: string) {
  const { rows } = await ctx.app.db.query('SELECT status FROM agents WHERE id = $1', [agentId]);
  return rows[0]?.status as string;
}

export const callStatus = async (ctx: TestContext, callId: string) => (await getCall(ctx, callId))?.status as string;

export function waitForOffer(agent: TestAgent, callId: string, timeoutMs = 5_000) {
  return waitUntil(() => agent.offers.has(callId), timeoutMs, `offer ${callId} for agent ${agent.id}`);
}

/**
 * Espera a que una consulta que contenga `queryLike` quede bloqueada esperando un lock. Filtrar por
 * el texto evita confundirla con otra consulta bloqueada a la vez (por ejemplo, la confirmación de entrega).
 * Reemplaza los sleep fijos en las pruebas de carreras: funciona igual en una máquina lenta.
 */
export async function waitForLockWait(ctx: TestContext, queryLike: string, timeoutMs = 5_000) {
  await waitUntil(async () => {
    const { rowCount } = await ctx.app.db.query(
      `SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid() AND query ILIKE $1`,
      [`%${queryLike}%`]);
    return rowCount;
  }, timeoutMs, `a query like "${queryLike}" blocked on a lock`);
}
