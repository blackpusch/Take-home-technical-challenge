import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import type { Config } from './config.js';
import { createPool, migrate, type Db } from './db/pool.js';
import { AgentService } from './domain/agents.js';
import { Bus } from './domain/bus.js';
import { Engine } from './domain/engine.js';
import { Queries } from './domain/queries.js';
import { createRedis, Presence, WebhookDedup } from './infra/redis.js';
import { registerRoutes } from './http/routes.js';
import { Gateway } from './realtime/gateway.js';
import { SimulatedProvider } from './telephony/simulated-provider.js';
import type { TelephonyProvider } from './telephony/provider.js';

export interface App {
  http: FastifyInstance;
  db: Db;
  engine: Engine;
  agents: AgentService;
  queries: Queries;
  bus: Bus;
  gateway: Gateway;
  provider: TelephonyProvider;
  close: () => Promise<void>;
}

export interface BuildOptions {
  /** Desactiva el barrido periódico (las pruebas lo llaman a mano para ser deterministas). */
  disableSweeper?: boolean;
  logger?: boolean;
}

export async function buildApp(config: Config, opts: BuildOptions = {}): Promise<App> {
  const http = Fastify({
    logger: opts.logger === false ? false : {
      level: config.NODE_ENV === 'production' ? 'info' : 'debug',
      transport: config.NODE_ENV === 'development' ? { target: 'pino-pretty' } : undefined,
    },
    bodyLimit: 64 * 1024,
  });
  const db = createPool(config.DATABASE_URL, config.DATABASE_POOL_SIZE);
  await migrate(db);
  const redis = createRedis(config.REDIS_URL);
  const presence = new Presence(redis, config.PRESENCE_TTL_MS);
  const dedup = new WebhookDedup(redis);
  const bus = new Bus();

  let provider!: TelephonyProvider;
  const engine = new Engine({ db, bus, presence, dedup, config, log: http.log, provider: () => provider });
  provider = new SimulatedProvider({
    secret: config.WEBHOOK_SECRET,
    bridgeMinMs: config.SIM_BRIDGE_MIN_MS,
    bridgeMaxMs: config.SIM_BRIDGE_MAX_MS,
    bridgeFailureRate: config.SIM_BRIDGE_FAILURE_RATE,
    deliver: (event) => engine.ingest(event),
  });

  const agents = new AgentService(db, bus);
  const queries = new Queries(db, presence, () => ({ txRetries: engine.txRetries }));

  await http.register(helmet);
  await http.register(cors, { origin: config.CORS_ORIGIN.split(','), credentials: false });
  // Los webhooks quedan fuera del límite: todos llegan desde las IP del proveedor, y una ráfaga
  // legítima recibiría 429. Ya están protegidos por la firma HMAC.
  await http.register(rateLimit, { max: 6000, timeWindow: '1 minute', allowList: (req) => req.url.startsWith('/webhooks/') });
  await registerRoutes(http, {
    config, engine, agents, queries,
    providers: { [provider.name]: provider },
    health: async () => ({
      db: await db.query('SELECT 1').then(() => true, () => false),
      redis: await redis.ping().then((r) => r === 'PONG', () => false),
    }),
  });

  const gateway = new Gateway(http.server, { config, db, bus, engine, agents, queries, presence, redis, log: http.log });

  let sweeper: NodeJS.Timeout | undefined;
  let sweeping: Promise<unknown> | undefined; // pasada en curso: close() la espera
  if (!opts.disableSweeper && config.SWEEP_INTERVAL_MS > 0) {
    sweeper = setInterval(() => {
      if (sweeping) return;
      sweeping = engine.sweep().catch((err) => http.log.error({ err }, 'sweep failed')).finally(() => (sweeping = undefined));
    }, config.SWEEP_INTERVAL_MS);
  }

  return {
    http, db, engine, agents, queries, bus, gateway, provider,
    close: async () => {
      if (sweeper) clearInterval(sweeper);
      await sweeping;
      provider.stop();
      // Primero el gateway: espera a los manejadores de los sockets que se cierran,
      // que pueden lanzar despachos. Después, el trabajo en segundo plano del motor.
      await gateway.close();
      await engine.idle(); // termina los despachos en curso antes de cerrar el pool
      await http.close();
      await db.end();
      redis.disconnect();
    },
  };
}
