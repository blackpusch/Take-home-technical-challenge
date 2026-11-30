import type { Server as HttpServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { Server, type Socket } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import type { Redis } from 'ioredis';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { Db } from '../db/pool.js';
import type { AgentService } from '../domain/agents.js';
import type { Bus } from '../domain/bus.js';
import type { Engine } from '../domain/engine.js';
import type { Queries } from '../domain/queries.js';
import type { Presence } from '../infra/redis.js';
import { AGENT_STATUSES, type CallRow } from '../domain/types.js';

const callIdSchema = z.object({ callId: z.string().uuid() });
const statusSchema = z.object({ status: z.enum(AGENT_STATUSES) });

interface Deps {
  config: Config;
  db: Db;
  bus: Bus;
  engine: Engine;
  agents: AgentService;
  queries: Queries;
  presence: Presence;
  redis: Redis;
  log: FastifyBaseLogger;
}

type Ack = (res: unknown) => void;

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Vista pública de la llamada que recibe un agente. No expone datos internos. */
function offerView(call: CallRow) {
  return {
    callId: call.id,
    from: call.from_number,
    campaign: call.campaign,
    product: call.product,
    status: call.status,
    ringingAt: call.ringing_at,
    ringDeadline: call.ring_deadline,
  };
}

/**
 * Comunicación en tiempo real con Socket.IO.
 * - Salas: `agent:<id>` para cada agente y `monitor` para el panel.
 * - Con el adaptador de Redis, un evento emitido en cualquier instancia llega
 *   al socket correcto aunque esté conectado a otra instancia.
 */
export class Gateway {
  io: Server;
  private graceTimers = new Map<string, NodeJS.Timeout>();
  private heartbeat?: NodeJS.Timeout;
  private metricsTimer?: NodeJS.Timeout;
  private unsubscribe: Array<() => void> = [];
  private subClient?: Redis;
  private pubClient?: Redis;
  /** Trabajo asíncrono de los sockets en curso: close() lo espera antes de soltar Redis y PostgreSQL. */
  private pending = new Set<Promise<unknown>>();
  private closing = false;

  constructor(httpServer: HttpServer, private d: Deps) {
    this.io = new Server(httpServer, {
      cors: { origin: d.config.CORS_ORIGIN.split(',') },
      pingInterval: 5_000,
      pingTimeout: 5_000,
    });
    this.pubClient = d.redis.duplicate();
    this.subClient = d.redis.duplicate();
    this.io.adapter(createAdapter(this.pubClient, this.subClient));
    this.io.use((socket, next) => this.authenticate(socket).then(() => next(), (err) => next(err)));
    this.io.on('connection', (socket) =>
      this.track(this.onConnection(socket).catch((err) => this.d.log.error({ err }, 'connection handler failed'))));
    this.subscribeToBus();
    this.heartbeat = setInterval(() => void this.beat(), Math.max(1_000, Math.floor(d.config.PRESENCE_TTL_MS / 3)));
  }

  /** Registra trabajo de un socket para que el apagado lo espere. */
  private track(work: Promise<unknown>) {
    const p = work.finally(() => this.pending.delete(p));
    this.pending.add(p);
  }

  private async authenticate(socket: Socket) {
    const auth = socket.handshake.auth as { role?: string; apiKey?: string; token?: string };
    if (auth.role === 'monitor') {
      if (!auth.apiKey || !safeEqual(auth.apiKey, this.d.config.ADMIN_API_KEY)) throw new Error('unauthorized');
      socket.data.role = 'monitor';
      return;
    }
    if (auth.role === 'agent' && auth.token) {
      const agent = await this.d.agents.findByToken(auth.token);
      if (!agent) throw new Error('unauthorized');
      socket.data.role = 'agent';
      socket.data.agentId = agent.id;
      return;
    }
    throw new Error('unauthorized');
  }

  private async onConnection(socket: Socket) {
    if (socket.data.role === 'monitor') {
      await socket.join('monitor');
      return;
    }
    const agentId: string = socket.data.agentId;
    // Los manejadores se registran antes de cualquier await: si no, un evento que el cliente
    // envía apenas se conecta podría llegar antes de que exista el listener y perderse.
    this.registerAgentHandlers(socket, agentId);

    await socket.join(`agent:${agentId}`);
    const timer = this.graceTimers.get(agentId);
    if (timer) {
      clearTimeout(timer);
      this.graceTimers.delete(agentId);
    }
    await this.d.presence.add(agentId, socket.id);
    await this.d.engine.agentConnected(agentId).catch((err) => this.d.log.error({ err }, 'agentConnected failed'));
    // El cliente espera agent.sync como señal de "listo": se envía al final.
    socket.emit('agent.sync', await this.agentSnapshot(agentId));
  }

  private registerAgentHandlers(socket: Socket, agentId: string) {
    socket.on('offer.delivered', async (payload: unknown) => {
      const parsed = callIdSchema.safeParse(payload);
      if (parsed.success) this.track(this.d.engine.markDelivered(parsed.data.callId, agentId).catch(() => undefined));
    });
    socket.on('call.claim', (payload: unknown, ack: Ack) => this.handle(payload, ack, callIdSchema, async ({ callId }) => {
      const res = await this.d.engine.claim(callId, agentId);
      return res.ok ? { ok: true, call: offerView(res.call) } : res;
    }));
    socket.on('call.reject', (payload: unknown, ack: Ack) => this.handle(payload, ack, callIdSchema, async ({ callId }) =>
      ({ ok: await this.d.engine.reject(callId, agentId) })));
    socket.on('call.hangup', (payload: unknown, ack: Ack) => this.handle(payload, ack, callIdSchema, async ({ callId }) =>
      ({ ok: await this.d.engine.agentHangup(callId, agentId) })));
    socket.on('agent.status', (payload: unknown, ack: Ack) => this.handle(payload, ack, statusSchema, async ({ status }) =>
      this.d.engine.setAgentStatus(agentId, status)));

    socket.on('disconnect', () => this.track(this.onDisconnect(agentId, socket.id)));
  }

  private async onDisconnect(agentId: string, socketId: string) {
    const remaining = await this.d.presence.remove(agentId, socketId).catch(() => 0);
    if (remaining > 0) return;
    await this.d.engine.agentConnectionLost(agentId).catch((err) => this.d.log.error({ err }, 'connection lost handler failed'));
    // Durante el apagado no se programa el período de gracia: dispararía con el pool ya cerrado.
    if (this.closing) return;
    const t = setTimeout(() => {
      this.graceTimers.delete(agentId);
      void this.d.engine.agentGraceExpired(agentId).catch((err) => this.d.log.error({ err }, 'grace handler failed'));
    }, this.d.config.AGENT_GRACE_MS);
    this.graceTimers.set(agentId, t);
  }

  private async handle<S extends z.ZodTypeAny>(payload: unknown, ack: Ack, schema: S, fn: (data: z.infer<S>) => Promise<unknown>) {
    const reply = typeof ack === 'function' ? ack : () => undefined;
    const parsed = schema.safeParse(payload);
    if (!parsed.success) return reply({ ok: false, reason: 'invalid_payload' });
    const work = fn(parsed.data);
    this.track(work.catch(() => undefined));
    try {
      reply(await work);
    } catch (err) {
      this.d.log.error({ err }, 'socket handler failed');
      reply({ ok: false, reason: 'internal_error' });
    }
  }

  /** Estado completo para un agente que se conecta o reconecta (ofertas pendientes y llamada activa). */
  private async agentSnapshot(agentId: string) {
    const agent = await this.d.agents.get(agentId);
    const offers = await this.d.db.query<CallRow>(
      `SELECT c.* FROM call_offers o JOIN calls c ON c.id = o.call_id
        WHERE o.agent_id = $1 AND o.status = 'offered' AND c.status = 'ringing'`,
      [agentId],
    );
    const active = await this.d.db.query<CallRow>(
      `SELECT * FROM calls WHERE winner_agent_id = $1 AND status IN ('assigned', 'connected') LIMIT 1`,
      [agentId],
    );
    return {
      agent,
      offers: offers.rows.map(offerView),
      activeCall: active.rows[0] ? offerView(active.rows[0]) : null,
    };
  }

  private subscribeToBus() {
    const { bus } = this.d;
    this.unsubscribe.push(
      bus.on('offer.created', ({ call, agentIds }) => {
        for (const id of agentIds) this.io.to(`agent:${id}`).emit('call.offer', offerView(call));
      }),
      bus.on('offer.withdrawn', ({ callId, agentIds, reason }) => {
        for (const id of agentIds) this.io.to(`agent:${id}`).emit('call.withdrawn', { callId, reason });
      }),
      bus.on('call.updated', ({ call }) => {
        this.io.to('monitor').emit('call.updated', call);
        if (call.winner_agent_id) this.io.to(`agent:${call.winner_agent_id}`).emit('call.updated', offerView(call));
        this.scheduleMetrics();
      }),
      bus.on('agent.updated', ({ agent }) => {
        this.io.to('monitor').emit('agent.updated', agent);
        this.io.to(`agent:${agent.id}`).emit('agent.updated', agent);
        this.scheduleMetrics();
      }),
      bus.on('agent.token_rotated', ({ agentId }) => {
        // Con el adaptador de Redis también cierra los sockets conectados a otras instancias.
        this.io.in(`agent:${agentId}`).disconnectSockets(true);
      }),
      bus.on('event.logged', (event) => {
        this.io.to('monitor').emit('event', event);
      }),
    );
  }

  /** Recalcula y publica métricas como máximo dos veces por segundo, aunque haya cientos de cambios. */
  private scheduleMetrics() {
    if (this.metricsTimer || this.closing) return;
    this.metricsTimer = setTimeout(() => {
      this.metricsTimer = undefined;
      // Se registra para el apagado: si close() empieza mientras se calculan las métricas,
      // espera a que terminen y no se publica en el Redis del adaptador ya cerrado.
      this.track((async () => {
        try {
          const metrics = await this.d.queries.metrics();
          if (!this.closing) this.io.to('monitor').emit('metrics', metrics);
        } catch (err) {
          this.d.log.warn({ err }, 'metrics broadcast failed');
        }
      })());
    }, 500);
  }

  /** Renueva en Redis el latido de los sockets de agentes conectados a esta instancia. */
  private async beat() {
    const entries: Array<{ agentId: string; socketId: string }> = [];
    for (const socket of this.io.of('/').sockets.values()) {
      if (socket.data.role === 'agent') entries.push({ agentId: socket.data.agentId, socketId: socket.id });
    }
    await this.d.presence.heartbeat(entries).catch((err) => this.d.log.warn({ err }, 'heartbeat failed'));
  }

  async close() {
    this.closing = true;
    for (const off of this.unsubscribe) off();
    for (const t of this.graceTimers.values()) clearTimeout(t);
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.metricsTimer) clearTimeout(this.metricsTimer);
    await new Promise<void>((resolve) => this.io.close(() => resolve()));
    // io.close() desconecta los sockets pero no espera a sus manejadores: se esperan aquí.
    while (this.pending.size) await Promise.allSettled([...this.pending]);
    this.pubClient?.disconnect();
    this.subClient?.disconnect();
  }
}
