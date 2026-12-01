import 'dotenv/config';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(3000),
  DATABASE_URL: z.string().default('postgres://ecomfy:ecomfy@localhost:5432/ecomfy'),
  DATABASE_POOL_SIZE: z.coerce.number().int().default(20),
  /** Despachos simultáneos en segundo plano. Debe ser menor que el pool para no acaparar conexiones. */
  DISPATCH_CONCURRENCY: z.coerce.number().int().positive().default(8),
  REDIS_URL: z.string().default('redis://localhost:6379/0'),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),

  // Secretos. Los valores por defecto solo sirven para desarrollo local.
  /** Clave para integraciones y scripts (cabecera x-api-key). El panel usa login con sesión. */
  ADMIN_API_KEY: z.string().min(16).default('dev-admin-key-change-me'),
  WEBHOOK_SECRET: z.string().min(16).default('dev-webhook-secret-change-me'),

  // Autenticación. El primer administrador se crea al arrancar si la base no tiene usuarios.
  ADMIN_EMAIL: z.string().email().default('admin@ecomfy.local'),
  ADMIN_PASSWORD: z.string().min(8).default('admin-dev-1234'),
  SESSION_TTL_HOURS: z.coerce.number().positive().default(12),
  /** Marca la cookie de sesión como Secure. Actívalo cuando el panel se sirva por HTTPS. */
  COOKIE_SECURE: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  /** Permite arrancar en producción con los secretos por defecto (solo para la demo local con Docker). */
  ALLOW_DEV_DEFAULTS: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),

  // Ciclo de vida (ver docs/DESIGN.md).
  RING_TIMEOUT_MS: z.coerce.number().int().positive().default(20_000),
  QUEUE_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  BRIDGE_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  AGENT_GRACE_MS: z.coerce.number().int().nonnegative().default(15_000),
  SWEEP_INTERVAL_MS: z.coerce.number().int().nonnegative().default(250),
  PRESENCE_TTL_MS: z.coerce.number().int().positive().default(30_000),

  // Proveedor de telefonía simulado.
  PROVIDER: z.enum(['simulator']).default('simulator'),
  SIM_BRIDGE_MIN_MS: z.coerce.number().int().nonnegative().default(200),
  SIM_BRIDGE_MAX_MS: z.coerce.number().int().nonnegative().default(700),
  SIM_BRIDGE_FAILURE_RATE: z.coerce.number().min(0).max(1).default(0),
});

export type Config = z.infer<typeof schema>;

const DEV_DEFAULTS = {
  ADMIN_API_KEY: 'dev-admin-key-change-me',
  WEBHOOK_SECRET: 'dev-webhook-secret-change-me',
  ADMIN_PASSWORD: 'admin-dev-1234',
} as const;

export function loadConfig(overrides: Partial<Record<keyof Config, unknown>> = {}): Config {
  const config = schema.parse({ ...process.env, ...overrides });
  // En producción, un secreto por defecto es público (está en el repositorio): no se arranca.
  if (config.NODE_ENV === 'production' && !config.ALLOW_DEV_DEFAULTS) {
    const insecure = (Object.keys(DEV_DEFAULTS) as Array<keyof typeof DEV_DEFAULTS>).filter((k) => config[k] === DEV_DEFAULTS[k]);
    if (insecure.length) {
      throw new Error(`Refusing to start in production with default secrets: ${insecure.join(', ')}. Set them, or ALLOW_DEV_DEFAULTS=true for a local demo.`);
    }
  }
  return config;
}
