import { createHash, randomBytes } from 'node:crypto';
import type { Db } from '../db/pool.js';
import type { Bus } from './bus.js';
import type { AgentRow } from './types.js';

/** Columnas públicas del agente (todas menos token_hash). */
export const AGENT_COLUMNS = 'id, name, status, campaigns, products, created_at, status_changed_at';

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function newToken(): string {
  return 'agt_' + randomBytes(24).toString('base64url');
}

/** Alta y edición de agentes. Los cambios de estado pasan por el motor (Engine.setAgentStatus). */
export class AgentService {
  constructor(private db: Db, private bus: Bus) {}

  async create(input: { name: string; campaigns: string[]; products: string[] }): Promise<{ agent: AgentRow; token: string }> {
    const token = newToken();
    const { rows } = await this.db.query<AgentRow>(
      `INSERT INTO agents (name, campaigns, products, token_hash) VALUES ($1, $2, $3, $4) RETURNING ${AGENT_COLUMNS}`,
      [input.name, dedupe(input.campaigns), dedupe(input.products), hashToken(token)],
    );
    this.bus.emit('agent.updated', { agent: rows[0]! });
    return { agent: rows[0]!, token };
  }

  /** Un reintento del mismo ejemplo conserva el agente, incluso si la primera respuesta se perdió. */
  async createSample(owner: string, key: string, input: { name: string; campaigns: string[]; products: string[] }) {
    const campaigns = dedupe(input.campaigns);
    const products = dedupe(input.products);
    const payload = JSON.stringify({ name: input.name, campaigns, products });
    const { rows } = await this.db.query<AgentRow>(
      `INSERT INTO agents (name, campaigns, products, token_hash, sample_owner, sample_key, sample_payload)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (sample_owner, sample_key) DO NOTHING RETURNING ${AGENT_COLUMNS}`,
      [input.name, campaigns, products, hashToken(newToken()), owner, key, payload],
    );
    const agent = rows[0];
    if (agent) {
      this.bus.emit('agent.updated', { agent });
      return { id: agent.id, created: true };
    }
    const existing = await this.db.query<{ id: string }>(
      'SELECT id FROM agents WHERE sample_owner = $1 AND sample_key = $2 AND sample_payload = $3::jsonb',
      [owner, key, payload],
    );
    return existing.rows[0] ? { id: existing.rows[0].id, created: false } : null;
  }

  async update(id: string, input: { name?: string; campaigns?: string[]; products?: string[] }): Promise<AgentRow | null> {
    const { rows } = await this.db.query<AgentRow>(
      `UPDATE agents SET name = COALESCE($2, name), campaigns = COALESCE($3, campaigns), products = COALESCE($4, products)
        WHERE id = $1 RETURNING ${AGENT_COLUMNS}`,
      [id, input.name ?? null, input.campaigns ? dedupe(input.campaigns) : null, input.products ? dedupe(input.products) : null],
    );
    if (rows[0]) this.bus.emit('agent.updated', { agent: rows[0] });
    return rows[0] ?? null;
  }

  /** Emite un token nuevo e invalida el anterior. Solo se guarda el hash. */
  async rotateToken(id: string): Promise<string | null> {
    const token = newToken();
    const { rowCount } = await this.db.query('UPDATE agents SET token_hash = $2 WHERE id = $1', [id, hashToken(token)]);
    if (!rowCount) return null;
    // Los sockets abiertos con el token anterior se cierran: el token nuevo es el único válido.
    this.bus.emit('agent.token_rotated', { agentId: id });
    return token;
  }

  async findByToken(token: string): Promise<AgentRow | null> {
    const { rows } = await this.db.query<AgentRow>(`SELECT ${AGENT_COLUMNS} FROM agents WHERE token_hash = $1`, [hashToken(token)]);
    return rows[0] ?? null;
  }

  async get(id: string): Promise<AgentRow | null> {
    const { rows } = await this.db.query<AgentRow>(`SELECT ${AGENT_COLUMNS} FROM agents WHERE id = $1`, [id]);
    return rows[0] ?? null;
  }
}

function dedupe(values: string[]): string[] {
  return [...new Set(values.map((v) => v.trim()).filter(Boolean))];
}

