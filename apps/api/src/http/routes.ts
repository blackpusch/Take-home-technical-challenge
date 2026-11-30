import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { AgentService } from '../domain/agents.js';
import type { Engine } from '../domain/engine.js';
import type { Queries } from '../domain/queries.js';
import { AGENT_STATUSES, type AgentRow, type ProviderEvent } from '../domain/types.js';
import { safeEqual } from '../security.js';
import type { TelephonyProvider } from '../telephony/provider.js';

interface Deps {
  config: Config;
  engine: Engine;
  agents: AgentService;
  queries: Queries;
  providers: Record<string, TelephonyProvider>;
  health: () => Promise<{ db: boolean; redis: boolean }>;
}

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: string;
    agent?: AgentRow;
  }
}

const tags = z.array(z.string().trim().min(1).max(100)).max(50);
const createAgentSchema = z.object({
  name: z.string().trim().min(1).max(100),
  campaigns: tags.min(1),
  products: tags.min(1),
  status: z.enum(AGENT_STATUSES).optional(),
});
const updateAgentSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  campaigns: tags.optional(),
  products: tags.optional(),
  status: z.enum(AGENT_STATUSES).optional(),
});
const idParams = z.object({ id: z.string().uuid() });
const simulateSchema = z.object({
  campaign: z.string().trim().min(1).max(100),
  product: z.string().trim().min(1).max(100),
  from: z.string().trim().min(3).max(32).optional(),
  count: z.number().int().min(1).max(500).default(1),
  /** Envía el mismo webhook dos veces a la vez, para demostrar la idempotencia (escenario 5). */
  duplicate: z.boolean().default(false),
});

function parse<T extends z.ZodTypeAny>(schema: T, value: unknown, reply: FastifyReply): z.infer<T> | undefined {
  const result = schema.safeParse(value);
  if (!result.success) {
    void reply.code(400).send({ error: 'invalid_request', details: result.error.issues });
    return undefined;
  }
  return result.data;
}

function randomPhone() {
  return '+1' + String(2000000000 + Math.floor(Math.random() * 7999999999)).slice(0, 10);
}

export async function registerRoutes(app: FastifyInstance, d: Deps) {
  // Guarda el cuerpo crudo: la firma HMAC del webhook se calcula sobre los bytes exactos recibidos.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    req.rawBody = body as string;
    if (!body) return done(null, {});
    try {
      done(null, JSON.parse(body as string));
    } catch (err) {
      (err as { statusCode?: number }).statusCode = 400;
      done(err as Error, undefined);
    }
  });

  const requireAdmin = async (req: FastifyRequest, reply: FastifyReply) => {
    const key = req.headers['x-api-key'];
    if (typeof key !== 'string' || !safeEqual(key, d.config.ADMIN_API_KEY)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
  };

  /** La identidad del agente sale de su token, nunca del cuerpo de la petición. */
  const requireAgent = async (req: FastifyRequest, reply: FastifyReply) => {
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    const agent = token ? await d.agents.findByToken(token) : null;
    if (!agent) return reply.code(401).send({ error: 'unauthorized' });
    req.agent = agent;
  };

  app.get('/health', async (_req, reply) => {
    const status = await d.health();
    return reply.code(status.db && status.redis ? 200 : 503).send(status);
  });

  // ------------------------------------------------------------ webhooks del proveedor
  app.post('/webhooks/:provider', async (req, reply) => {
    const provider = d.providers[(req.params as { provider: string }).provider];
    if (!provider) return reply.code(404).send({ error: 'unknown_provider' });
    if (!provider.verifySignature(req.rawBody ?? '', req.headers)) return reply.code(401).send({ error: 'invalid_signature' });
    let event: ProviderEvent;
    try {
      event = provider.parseWebhook(req.body);
    } catch {
      return reply.code(400).send({ error: 'invalid_payload' });
    }
    const result = await d.engine.ingest(event);
    // La llamada aún no existe: el evento llegó antes que call.incoming. Se responde 503 para que
    // el proveedor lo reintente (los proveedores reintentan los 5xx, no los 4xx).
    if (result.status === 'unknown_call') {
      req.log.warn({ provider: event.provider, eventId: event.eventId, providerCallId: event.providerCallId, type: event.type },
        'webhook for unknown call, asking provider to retry');
      return reply.code(503).header('retry-after', '1').send(result);
    }
    // 200 también para duplicados: así el proveedor deja de reintentar.
    return reply.send(result);
  });

  // ------------------------------------------------------------ administración (panel)
  app.register(async (admin) => {
    admin.addHook('preHandler', requireAdmin);

    admin.get('/api/agents', async () => d.queries.listAgents());

    admin.post('/api/agents', async (req, reply) => {
      const body = parse(createAgentSchema, req.body, reply);
      if (!body) return;
      const { agent, token } = await d.agents.create(body);
      if (body.status && body.status !== 'offline') await d.engine.setAgentStatus(agent.id, body.status);
      return reply.code(201).send({ agent: (await d.agents.get(agent.id)) ?? agent, token });
    });

    admin.patch('/api/agents/:id', async (req, reply) => {
      const params = parse(idParams, req.params, reply);
      const body = params && parse(updateAgentSchema, req.body, reply);
      if (!params || !body) return;
      const { status, ...profile } = body;
      let agent = await d.agents.update(params.id, profile);
      if (!agent) return reply.code(404).send({ error: 'agent_not_found' });
      if (status) {
        const res = await d.engine.setAgentStatus(params.id, status);
        if (!res.ok) return reply.code(409).send({ error: res.reason });
        agent = res.agent;
      }
      return agent;
    });

    admin.post('/api/agents/:id/token', async (req, reply) => {
      const params = parse(idParams, req.params, reply);
      if (!params) return;
      const token = await d.agents.rotateToken(params.id);
      return token ? { token } : reply.code(404).send({ error: 'agent_not_found' });
    });

    admin.get('/api/calls', async (req) => {
      const q = req.query as { limit?: string; campaign?: string };
      const limit = Math.min(1000, Math.max(1, Number(q.limit ?? 100) || 100));
      return d.queries.listCalls(limit, q.campaign?.slice(0, 100));
    });

    admin.get('/api/integrity', async () => d.queries.integrity());

    admin.get('/api/calls/:id', async (req, reply) => {
      const params = parse(idParams, req.params, reply);
      if (!params) return;
      return (await d.queries.getCall(params.id)) ?? reply.code(404).send({ error: 'call_not_found' });
    });

    admin.get('/api/events', async () => d.queries.recentEvents(200));

    admin.get('/api/metrics', async (req) => {
      // Un valor no numérico (?window=abc) cae en 60 en vez de llegar como NaN a la consulta.
      const requested = Number((req.query as { window?: string }).window ?? 60);
      const minutes = Number.isFinite(requested) ? Math.min(1440, Math.max(1, Math.floor(requested))) : 60;
      return d.queries.metrics(minutes);
    });

    // Simulador: hace las veces del webhook del proveedor (mismo pipeline, sin firma HMAC
    // porque la petición ya viene autenticada con la API key de administración).
    admin.post('/api/simulator/calls', async (req, reply) => {
      const body = parse(simulateSchema, req.body, reply);
      if (!body) return;
      const results = await Promise.all(
        Array.from({ length: body.count }, async () => {
          const providerCallId = `SIM-${randomUUID()}`;
          const event: ProviderEvent = {
            type: 'call.incoming',
            provider: 'simulator',
            eventId: `evt-${randomUUID()}`,
            providerCallId,
            from: body.from ?? randomPhone(),
            campaign: body.campaign,
            product: body.product,
            occurredAt: new Date().toISOString(),
          };
          if (!body.duplicate) return [await d.engine.ingest(event)];
          return Promise.all([d.engine.ingest(event), d.engine.ingest(event)]);
        }),
      );
      return reply.code(201).send(results.flat());
    });

    admin.post('/api/simulator/calls/:id/hangup', async (req, reply) => {
      const params = parse(idParams, req.params, reply);
      if (!params) return;
      const found = await d.queries.getCall(params.id);
      if (!found) return reply.code(404).send({ error: 'call_not_found' });
      return d.engine.ingest({
        type: 'call.hangup',
        provider: found.call.provider,
        eventId: `evt-${randomUUID()}`,
        providerCallId: found.call.provider_call_id,
        occurredAt: new Date().toISOString(),
      });
    });
  });

  // ------------------------------------------------------------ acciones del agente (REST)
  // Equivalentes a los eventos de socket, para integraciones o clientes sin WebSocket.
  app.register(async (agentApi) => {
    agentApi.addHook('preHandler', requireAgent);

    agentApi.post('/api/calls/:id/claim', async (req, reply) => {
      const params = parse(idParams, req.params, reply);
      if (!params) return;
      const res = await d.engine.claim(params.id, req.agent!.id);
      return res.ok ? res : reply.code(409).send(res);
    });

    agentApi.post('/api/calls/:id/reject', async (req, reply) => {
      const params = parse(idParams, req.params, reply);
      if (!params) return;
      const ok = await d.engine.reject(params.id, req.agent!.id);
      return ok ? { ok } : reply.code(409).send({ ok, reason: 'not_offered' });
    });

    agentApi.post('/api/calls/:id/hangup', async (req, reply) => {
      const params = parse(idParams, req.params, reply);
      if (!params) return;
      const ok = await d.engine.agentHangup(params.id, req.agent!.id);
      return ok ? { ok } : reply.code(409).send({ ok, reason: 'not_your_active_call' });
    });

    agentApi.patch('/api/me/status', async (req, reply) => {
      const body = parse(z.object({ status: z.enum(AGENT_STATUSES) }), req.body, reply);
      if (!body) return;
      const res = await d.engine.setAgentStatus(req.agent!.id, body.status);
      return res.ok ? res.agent : reply.code(409).send({ error: res.reason });
    });
  });
}
