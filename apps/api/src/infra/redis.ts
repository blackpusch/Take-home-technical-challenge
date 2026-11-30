import { Redis } from 'ioredis';

export function createRedis(url: string): Redis {
  return new Redis(url, { maxRetriesPerRequest: 3, lazyConnect: false });
}

/**
 * Presencia de agentes en Redis.
 * Cada agente tiene un sorted set: miembro = id del socket, score = último latido (ms).
 * Un agente está en línea si tiene al menos un socket con latido dentro del TTL.
 * Si una instancia del backend muere, sus sockets dejan de latir y expiran solos:
 * no hace falta limpiar a mano.
 */
export class Presence {
  constructor(private redis: Redis, private ttlMs: number, private prefix = 'presence:agent:') {}

  private key(agentId: string) {
    return `${this.prefix}${agentId}`;
  }

  async add(agentId: string, socketId: string): Promise<void> {
    await this.redis.zadd(this.key(agentId), Date.now(), socketId);
    await this.redis.pexpire(this.key(agentId), this.ttlMs * 2);
  }

  /** Quita el socket y devuelve cuántos sockets vivos le quedan al agente. */
  async remove(agentId: string, socketId: string): Promise<number> {
    await this.redis.zrem(this.key(agentId), socketId);
    return this.count(agentId);
  }

  async count(agentId: string): Promise<number> {
    return this.redis.zcount(this.key(agentId), Date.now() - this.ttlMs, '+inf');
  }

  async heartbeat(entries: Array<{ agentId: string; socketId: string }>): Promise<void> {
    if (!entries.length) return;
    const now = Date.now();
    const pipe = this.redis.pipeline();
    for (const { agentId, socketId } of entries) {
      pipe.zadd(this.key(agentId), now, socketId);
      pipe.pexpire(this.key(agentId), this.ttlMs * 2);
    }
    await pipe.exec();
  }

  /** Devuelve el subconjunto de agentes que están en línea. */
  async filterOnline(agentIds: string[]): Promise<string[]> {
    if (!agentIds.length) return [];
    const min = Date.now() - this.ttlMs;
    const pipe = this.redis.pipeline();
    for (const id of agentIds) pipe.zcount(this.key(id), min, '+inf');
    const results = (await pipe.exec()) ?? [];
    return agentIds.filter((_, i) => Number(results[i]?.[1] ?? 0) > 0);
  }
}

/**
 * Primera capa de idempotencia de webhooks: SET NX con expiración.
 * Responde en microsegundos y corta los reintentos del proveedor antes de tocar PostgreSQL.
 * La garantía definitiva es la clave primaria de webhook_events (segunda capa).
 */
export class WebhookDedup {
  constructor(private redis: Redis, private ttlSeconds = 86_400) {}

  private key(provider: string, eventId: string) {
    return `webhook:${provider}:${eventId}`;
  }

  /** true si es la primera vez que vemos el evento. */
  async claim(provider: string, eventId: string): Promise<boolean> {
    const res = await this.redis.set(this.key(provider, eventId), '1', 'EX', this.ttlSeconds, 'NX');
    return res === 'OK';
  }

  /** Libera la marca si el procesamiento falló, para que el reintento del proveedor sí se procese. */
  async release(provider: string, eventId: string): Promise<void> {
    await this.redis.del(this.key(provider, eventId));
  }
}
