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
 * Redis guarda una marca tras el COMMIT. Si existe, se consulta la fila en webhook_events
 * para descartar el duplicado. Su clave primaria garantiza la idempotencia entre entregas simultáneas.
 */
export class WebhookDedup {
  constructor(private redis: Redis, private ttlSeconds = 86_400) {}

  private key(provider: string, eventId: string) {
    return `webhook:${provider}:${eventId}`;
  }

  async hasMark(provider: string, eventId: string): Promise<boolean> {
    return (await this.redis.exists(this.key(provider, eventId))) === 1;
  }

  async markConfirmed(provider: string, eventId: string): Promise<void> {
    await this.redis.set(this.key(provider, eventId), '1', 'EX', this.ttlSeconds);
  }
}
