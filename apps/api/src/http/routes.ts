import { randomInt, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { clearSessionCookie, readCookie, SESSION_COOKIE, sessionCookie } from '../auth/cookies.js';
import { can, isPermission, SYSTEM, type Permission, type Principal } from '../auth/permissions.js';
import { AuthError, type AuthService } from '../auth/service.js';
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
  auth: AuthService;
  providers: Record<string, TelephonyProvider>;
  health: () => Promise<{ db: boolean; redis: boolean }>;
}

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: string;
    agent?: AgentRow;
    principal?: Principal;
  }
}

const tags = z.array(z.string().trim().min(1).max(100)).max(50);
const createAgentSchema = z.object({
  name: z.string().trim().min(1).max(100),
  campaigns: tags.min(1),
  products: tags.min(1),
  status: z.enum(AGENT_STATUSES).optional(),
});
const sampleParams = z.object({ key: z.string().regex(/^[0-9a-f]{32}$/) });
const sampleAgentSchema = createAgentSchema.omit({ status: true });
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

const email = z.string().trim().toLowerCase().email().max(200);
const password = z.string().min(8).max(200);
const loginSchema = z.object({ email, password: z.string().min(1).max(200) });
const createUserSchema = z.object({
  email,
  name: z.string().trim().min(1).max(100),
  password,
  role: z.string().min(1).max(50),
  agentId: z.string().uuid().nullable().optional(),
  newAgent: z.object({ campaigns: tags.min(1), products: tags.min(1) }).optional(),
});
const updateUserSchema = z.object({
  email: email.optional(),
  name: z.string().trim().min(1).max(100).optional(),
  password: password.optional(),
  role: z.string().min(1).max(50).optional(),
  agentId: z.string().uuid().nullable().optional(),
  active: z.boolean().optional(),
});
const changePasswordSchema = z.object({ current: z.string().min(1).max(200), next: password });
const rolePermissionsSchema = z.object({ permissions: z.array(z.string().refine(isPermission, 'unknown permission')).max(50) });

function randomPhone() {
  return '+1' + String(randomInt(2_000_000_000, 10_000_000_000));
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

  const sessionTtlMs = d.config.SESSION_TTL_HOURS * 3_600_000;

  /**
   * Quién hace la petición. La API key (cabecera x-api-key) es para integraciones y scripts y
   * tiene todos los permisos; el panel usa la cookie de sesión del login.
   */
  const resolvePrincipal = async (req: FastifyRequest): Promise<Principal | null> => {
    if (req.principal) return req.principal;
    const key = req.headers['x-api-key'];
    if (typeof key === 'string') return safeEqual(key, d.config.ADMIN_API_KEY) ? SYSTEM : null;
    const token = readCookie(req.headers.cookie, SESSION_COOKIE);
    return token ? d.auth.principalForToken(token) : null;
  };

  /** preHandler que exige sesión y al menos uno de los permisos indicados. */
  const guard = (...perms: Permission[]) => ({
    preHandler: async (req: FastifyRequest, reply: FastifyReply) => {
      const principal = await resolvePrincipal(req);
      if (!principal) return reply.code(401).send({ error: 'unauthorized' });
      if (perms.length && !perms.some((p) => can(principal, p))) return reply.code(403).send({ error: 'forbidden' });
      req.principal = principal;
    },
  });

  /**
   * La identidad del agente sale de su token o de la sesión del usuario vinculado a él,
   * nunca del cuerpo de la petición.
   */
  const requireAgent = async (req: FastifyRequest, reply: FastifyReply) => {
    const header = req.headers.authorization ?? '';
    if (header.startsWith('Bearer ')) {
      const agent = await d.agents.findByToken(header.slice(7));
      if (!agent) return reply.code(401).send({ error: 'unauthorized' });
      req.agent = agent;
      return;
    }
    const principal = await resolvePrincipal(req);
    if (!principal) return reply.code(401).send({ error: 'unauthorized' });
    if (principal.kind !== 'user' || !can(principal, 'console:own') || !principal.user.agentId) {
      return reply.code(403).send({ error: 'forbidden' });
    }
    const agent = await d.agents.get(principal.user.agentId);
    if (!agent) return reply.code(403).send({ error: 'forbidden' });
    req.principal = principal;
    req.agent = agent;
  };

  const sendAuthError = (reply: FastifyReply, err: unknown) => {
    if (err instanceof AuthError) return reply.code(err.status).send({ error: err.code });
    throw err;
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
    // También para quien gestiona usuarios: necesita la lista para vincular un usuario a su agente.
    admin.get('/api/agents', guard('monitor:view', 'consoles:any', 'users:manage'), async () => d.queries.listAgents());

    admin.post('/api/agents', guard('agents:manage'), async (req, reply) => {
      const body = parse(createAgentSchema, req.body, reply);
      if (!body) return;
      const { agent, token } = await d.agents.create(body);
      if (body.status && body.status !== 'offline') await d.engine.setAgentStatus(agent.id, body.status);
      return reply.code(201).send({ agent: (await d.agents.get(agent.id)) ?? agent, token });
    });

    admin.put('/api/agents/samples/:key', guard('agents:manage'), async (req, reply) => {
      const params = parse(sampleParams, req.params, reply);
      if (!params) return;
      const body = parse(sampleAgentSchema, req.body, reply);
      if (!body) return;
      const principal = req.principal!;
      const owner = principal.kind === 'user' ? principal.user.id : 'system';
      const result = await d.agents.createSample(owner, params.key, body);
      if (!result) return reply.code(409).send({ error: 'sample_request_conflict' });
      return reply.code(result.created ? 201 : 200).send({ id: result.id });
    });

    admin.patch('/api/agents/:id', guard('agents:manage'), async (req, reply) => {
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

    // Emite un token para abrir la consola de ese agente desde el panel (demo de varios agentes).
    admin.post('/api/agents/:id/token', guard('consoles:any'), async (req, reply) => {
      const params = parse(idParams, req.params, reply);
      if (!params) return;
      // Si el agente tiene usuario, lo atiende esa persona con su sesión: abrir su consola desde el
      // panel sería suplantarla.
      if (await d.auth.agentHasUser(params.id)) return reply.code(409).send({ error: 'agent_has_user' });
      const token = await d.agents.rotateToken(params.id);
      return token ? { token } : reply.code(404).send({ error: 'agent_not_found' });
    });

    admin.get('/api/calls', guard('monitor:view'), async (req) => {
      const q = req.query as { limit?: string; offset?: string; campaign?: string; status?: string; includeTotal?: string; includeTotals?: string };
      const limit = Math.min(1000, Math.max(1, Number(q.limit ?? 100) || 100));
      const offsetRaw = Number(q.offset ?? 0);
      const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.floor(offsetRaw)) : 0;
      const status = q.status === 'active' || q.status === 'ended' ? q.status : 'all';
      const campaign = q.campaign?.slice(0, 100);
      if (q.includeTotals === '1') return d.queries.callsPage(Math.floor(limit), campaign, status, offset);
      const items = await d.queries.listCalls(limit, campaign, { status, offset });
      if (q.includeTotal === '1' || q.includeTotal === 'true') {
        const total = await d.queries.countCalls(campaign, status);
        return { items, total, limit, offset };
      }
      return items;
    });

    admin.get('/api/integrity', guard('monitor:view'), async () => d.queries.integrity());

    admin.get('/api/calls/:id', guard('monitor:view'), async (req, reply) => {
      const params = parse(idParams, req.params, reply);
      if (!params) return;
      return (await d.queries.getCall(params.id)) ?? reply.code(404).send({ error: 'call_not_found' });
    });

    admin.get('/api/events', guard('monitor:view'), async () => d.queries.recentEvents(200));

    admin.get('/api/metrics', guard('monitor:view'), async (req) => {
      // Un valor no numérico (?window=abc) cae en 60 en vez de llegar como NaN a la consulta.
      const requested = Number((req.query as { window?: string }).window ?? 60);
      const minutes = Number.isFinite(requested) ? Math.min(1440, Math.max(1, Math.floor(requested))) : 60;
      return d.queries.metrics(minutes);
    });

    // Simulador: hace las veces del webhook del proveedor (mismo pipeline, sin firma HMAC
    // porque la petición ya viene autenticada y con el permiso simulator:use).
    admin.post('/api/simulator/calls', guard('simulator:use'), async (req, reply) => {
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

    admin.post('/api/simulator/calls/:id/hangup', guard('simulator:use'), async (req, reply) => {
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

  // ------------------------------------------------------------ autenticación
  app.post('/api/auth/login', {
    // Límite propio, mucho más bajo que el global: frena los intentos de adivinar contraseñas.
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const body = parse(loginSchema, req.body, reply);
    if (!body) return;
    const session = await d.auth.login(body.email, body.password);
    if (!session) return reply.code(401).send({ error: 'invalid_credentials' });
    req.log.info({ userId: session.user.id }, 'login');
    return reply.header('set-cookie', sessionCookie(session.token, sessionTtlMs, d.config.COOKIE_SECURE)).send({ user: session.user });
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const token = readCookie(req.headers.cookie, SESSION_COOKIE);
    if (token) await d.auth.logout(token);
    return reply.header('set-cookie', clearSessionCookie(d.config.COOKIE_SECURE)).send({ ok: true });
  });

  app.get('/api/auth/me', guard(), async (req) => {
    const p = req.principal!;
    return {
      user: p.kind === 'user' ? p.user : null,
      system: p.kind === 'system',
      permissions: [...p.permissions].sort((a, b) => a.localeCompare(b)),
    };
  });

  app.post('/api/auth/password', guard(), async (req, reply) => {
    const p = req.principal!;
    if (p.kind !== 'user') return reply.code(400).send({ error: 'not_a_user' });
    const body = parse(changePasswordSchema, req.body, reply);
    if (!body) return;
    try {
      await d.auth.changeOwnPassword(p.user.id, body.current, body.next);
    } catch (err) {
      return sendAuthError(reply, err);
    }
    // Cambiar la contraseña cierra todas las sesiones, también esta.
    return reply.header('set-cookie', clearSessionCookie(d.config.COOKIE_SECURE)).send({ ok: true });
  });

  // ------------------------------------------------------------ usuarios y roles
  app.register(async (users) => {
    users.get('/api/users', guard('users:manage'), async () => d.auth.listUsers());

    users.post('/api/users', guard('users:manage'), async (req, reply) => {
      const body = parse(createUserSchema, req.body, reply);
      if (!body) return;
      if (body.newAgent && !can(req.principal, 'agents:manage')) return reply.code(403).send({ error: 'forbidden' });
      try {
        return reply.code(201).send(await d.auth.createUser(req.principal!, body));
      } catch (err) {
        return sendAuthError(reply, err);
      }
    });

    users.patch('/api/users/:id', guard('users:manage'), async (req, reply) => {
      const params = parse(idParams, req.params, reply);
      const body = params && parse(updateUserSchema, req.body, reply);
      if (!params || !body) return;
      try {
        return await d.auth.updateUser(req.principal!, params.id, body);
      } catch (err) {
        return sendAuthError(reply, err);
      }
    });

    users.get('/api/roles', guard('users:manage', 'roles:manage'), async () => ({
      roles: await d.auth.listRoles(),
      permissions: d.auth.catalog(),
    }));

    users.put('/api/roles/:role/permissions', guard('roles:manage'), async (req, reply) => {
      const { role } = req.params as { role: string };
      const body = parse(rolePermissionsSchema, req.body, reply);
      if (!body) return;
      try {
        await d.auth.setRolePermissions(role, body.permissions as Permission[]);
      } catch (err) {
        return sendAuthError(reply, err);
      }
      return { ok: true };
    });
  });

  // ------------------------------------------------------------ acciones del agente (REST)
  // Equivalentes a los eventos de socket, para integraciones o clientes sin WebSocket.
  // Se autentican con el token del agente (Bearer) o con la sesión del usuario vinculado a él.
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
