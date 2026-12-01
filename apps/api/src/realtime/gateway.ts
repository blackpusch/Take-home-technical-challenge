import type { Server as HttpServer } from 'node:http';
import { Server, type Socket } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import type { Redis } from 'ioredis';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import { readCookie, SESSION_COOKIE } from '../auth/cookies.js';
import { can, type Principal } from '../auth/permissions.js';
import type { AuthService } from '../auth/service.js';
import type { Config } from '../config.js';
import type { Db } from '../db/pool.js';
import type { AgentService } from '../domain/agents.js';
import type { Bus } from '../domain/bus.js';
import type { Engine } from '../domain/engine.js';
import type { Queries } from '../domain/queries.js';
import type { Presence } from '../infra/redis.js';
import { AGENT_STATUSES, type CallRow } from '../domain/types.js';
import { safeEqual } from '../security.js';

const callIdSchema = z.object({ callId: z.string().uuid() });
const statusSchema = z.object({ status: z.enum(AGENT_STATUSES) });

interface Deps {
  config: Config;
  db: Db;
  bus: Bus;
  engine: Engine;
  agents: AgentService;
  queries: Queries;
  auth: AuthService;
  presence: Presence;
  redis: Redis;
  log: FastifyBaseLogger;
}

type Ack = (res: unknown) => void;

/** Cada cuánto se revisa que las sesiones de los sockets sigan vigentes. */
const SESSION_CHECK_MS = 30_000;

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
    assignedAt: call.assigned_at,
    connectedAt: call.connected_at,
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
  private sessionCheck?: NodeJS.Timeout;
  private metricsTimer?: NodeJS.Timeout;
  private unsubscribe: Array<() => void> = [];
  private subClient?: Redis;
  private pubClient?: Redis;
  /** Trabajo asíncrono de los sockets en curso: close() lo espera antes de soltar Redis y PostgreSQL. */
  private pending = new Set<Promise<unknown>>();
  private closing = false;

  constructor(httpServer: HttpServer, private d: Deps) {
    const origins = d.config.CORS_ORIGIN.split(',').map((o) => o.trim());
    this.io = new Server(httpServer, {
      cors: { origin: origins },
      pingInterval: 5_000,
      pingTimeout: 5_000,
      // La opción cors no se aplica al transporte WebSocket: el navegador siempre envía Origin,
      // así que se valida aquí. Los clientes de servidor (pruebas, script de carga) no lo envían.
      allowRequest: (req, callback) => {
        const origin = req.headers.origin;
        callback(null, !origin || origins.includes(origin));
      },
    });
    this.pubClient = d.redis.duplicate();
    this.subClient = d.redis.duplicate();
    this.io.adapter(createAdapter(this.pubClient, this.subClient));
    this.io.use((socket, next) => this.authenticate(socket).then(() => next(), (err) => next(err)));
    this.io.on('connection', (socket) =>
      this.track(this.onConnection(socket).catch((err) => this.d.log.error({ err }, 'connection handler failed'))));
    this.subscribeToBus();
    this.heartbeat = setInterval(() => void this.beat(), Math.max(1_000, Math.floor(d.config.PRESENCE_TTL_MS / 3)));
    this.sessionCheck = setInterval(() => this.track(this.dropExpiredSessions()), SESSION_CHECK_MS);
  }

  /** Registra trabajo de un socket para que el apagado lo espere. */
  private track(work: Promise<unknown>) {
    const p = work.finally(() => this.pending.delete(p));
    this.pending.add(p);
  }

  /**
   * Autoriza el socket al conectarse. Formas de entrar:
   * - monitor: con la API key (integraciones) o con una sesión que tenga monitor:view;
   * - agent: con el token del agente (demo e integraciones) o con la sesión del usuario vinculado
   *   al agente y el permiso console:own.
   * socket.data.via guarda cómo entró, para revocar solo lo que corresponde.
   */
  private async authenticate(socket: Socket) {
    const auth = socket.handshake.auth as { role?: string; apiKey?: string; token?: string };
    const session = await this.sessionPrincipal(socket);
    if (session?.kind === 'user') {
      socket.data.userId = session.user.id;
      socket.data.userRole = session.user.role;
      socket.data.sessionId = session.sessionId;
    }
    if (auth.role === 'monitor') {
      socket.data.role = 'monitor';
      if (auth.apiKey) {
        if (!safeEqual(auth.apiKey, this.d.config.ADMIN_API_KEY)) throw new Error('unauthorized');
        socket.data.via = 'apikey';
        return;
      }
      if (!can(session ?? undefined, 'monitor:view')) throw new Error('unauthorized');
      socket.data.via = 'session';
      return;
    }
    if (auth.role === 'agent') {
      socket.data.role = 'agent';
      if (auth.token) {
        const agent = await this.d.agents.findByToken(auth.token);
        if (!agent) throw new Error('unauthorized');
        socket.data.agentId = agent.id;
        socket.data.via = 'token';
        return;
      }
      if (session?.kind !== 'user' || !can(session, 'console:own') || !session.user.agentId) throw new Error('unauthorized');
      socket.data.agentId = session.user.agentId;
      socket.data.via = 'session';
      return;
    }
    throw new Error('unauthorized');
  }

  private async sessionPrincipal(socket: Socket): Promise<Principal | null> {
    const token = readCookie(socket.handshake.headers.cookie, SESSION_COOKIE);
    return token ? this.d.auth.principalForToken(token) : null;
  }


  private async onConnection(socket: Socket) {
    // Salas para revocar de una vez, en esta y en las demás instancias (adaptador de Redis):
    // por usuario (sesiones cerradas), por rol (permisos cambiados) y por token de agente (token rotado).
    if (socket.data.userId) await socket.join(`user:${socket.data.userId}`);
    if (socket.data.sessionId) await socket.join(`session:${socket.data.sessionId}`);
    if (socket.data.via === 'session' && socket.data.userRole) await socket.join(`role:${socket.data.userRole}`);
    if (socket.data.via === 'token') await socket.join(`agent-token:${socket.data.agentId}`);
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
    socket.on('call.reject', (payload: unknown, ack: Ack) => this.handle(payload, ack, callIdSchema, async ({ callId }) => {
      const ok = await this.d.engine.reject(callId, agentId);
      return ok ? { ok: true } : { ok: false, reason: 'not_offered' };
    }));
    socket.on('call.hangup', (payload: unknown, ack: Ack) => this.handle(payload, ack, callIdSchema, async ({ callId }) => {
      const ok = await this.d.engine.agentHangup(callId, agentId);
      return ok ? { ok: true } : { ok: false, reason: 'not_your_active_call' };
    }));
    socket.on('agent.status', (payload: unknown, ack: Ack) => this.handle(payload, ack, statusSchema, async ({ status }) =>
      this.d.engine.setAgentStatus(agentId, status)));
    socket.on('agent.sync', (_payload: unknown, ack: Ack) => {
      const reply = typeof ack === 'function' ? ack : () => undefined;
      this.track(
        this.agentSnapshot(agentId).then(
          (snap) => reply({ ok: true, ...snap }),
          (err) => {
            this.d.log.error({ err }, 'agent.sync failed');
            reply({ ok: false, reason: 'internal_error' });
          },
        ),
      );
    });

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
        // Solo los sockets que entraron con el token anterior; la sesión del usuario del agente sigue.
        this.io.in(`agent-token:${agentId}`).disconnectSockets(true);
      }),
      bus.on('user.sessions_revoked', ({ userId }) => {
        this.io.in(`user:${userId}`).disconnectSockets(true);
      }),
      bus.on('session.revoked', ({ sessionId }) => {
        this.io.in(`session:${sessionId}`).disconnectSockets(true);
      }),
      bus.on('role.updated', ({ role }) => {
        // Se reconectan y se vuelven a autorizar con los permisos nuevos del rol.
        this.io.in(`role:${role}`).disconnectSockets(true);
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

  /**
   * Corta los sockets de esta instancia cuya sesión venció o ya no existe. La revocación inmediata
   * llega por el bus; esto cubre el vencimiento por tiempo y cualquier aviso perdido.
   */
  private async dropExpiredSessions() {
    if (this.closing) return;
    const bySession = new Map<string, Socket[]>();
    for (const s of this.io.of('/').sockets.values()) {
      if (s.data.via !== 'session' || !s.data.sessionId) continue;
      bySession.set(s.data.sessionId, [...(bySession.get(s.data.sessionId) ?? []), s]);
    }
    try {
      const valid = await this.d.auth.validSessions([...bySession.keys()]);
      for (const [id, sockets] of bySession) if (!valid.has(id)) for (const s of sockets) s.disconnect(true);
    } catch (err) {
      this.d.log.warn({ err }, 'session check failed');
    }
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
    if (this.sessionCheck) clearInterval(this.sessionCheck);
    if (this.metricsTimer) clearTimeout(this.metricsTimer);
    await new Promise<void>((resolve) => this.io.close(() => resolve()));
    // io.close() desconecta los sockets pero no espera a sus manejadores: se esperan aquí.
    while (this.pending.size) await Promise.allSettled([...this.pending]);
    // quit() espera las respuestas pendientes (io.close() no espera a que el adaptador termine de
    // cancelar sus suscripciones); disconnect() las rechazaba como "Connection is closed".
    await Promise.all([this.pubClient?.quit(), this.subClient?.quit()].map((p) => p?.catch(() => undefined)));
  }
}
