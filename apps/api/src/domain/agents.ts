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

