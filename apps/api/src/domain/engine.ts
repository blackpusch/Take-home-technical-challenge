import type { FastifyBaseLogger } from 'fastify';
import type { Config } from '../config.js';
import { withTx, type Db, type Tx } from '../db/pool.js';
import type { Presence, WebhookDedup } from '../infra/redis.js';
import type { TelephonyProvider } from '../telephony/provider.js';
import type { Bus, BusEvents } from './bus.js';
import type { AgentRow, AgentStatus, CallRow, ClaimFailure, ProviderEvent } from './types.js';

const AGENT_COLUMNS = 'id, name, status, campaigns, products, created_at, status_changed_at';

/** Contexto de una transacción: notificaciones y tareas que se ejecutan solo si la transacción confirma. */
class TxContext {
  notifications: Array<{ name: keyof BusEvents; payload: unknown }> = [];
  followUps: Array<() => Promise<unknown>> = [];
  constructor(public tx: Tx) {}

  notify<K extends keyof BusEvents>(name: K, payload: BusEvents[K]) {
    this.notifications.push({ name, payload });
  }

  then(fn: () => Promise<unknown>) {
    this.followUps.push(fn);
  }
}

class ClaimRejected extends Error {
  constructor(public reason: ClaimFailure) {
    super(reason);
  }
}

export type IngestResult =
  | { status: 'processed'; callId: string | null }
  | { status: 'duplicate'; callId: string | null }
  | { status: 'unknown_call' };

export type ClaimResult = { ok: true; call: CallRow } | { ok: false; reason: ClaimFailure };

export interface EngineDeps {
  db: Db;
  bus: Bus;
  presence: Presence;
  dedup: WebhookDedup;
  config: Config;
  log: FastifyBaseLogger;
  provider: () => TelephonyProvider;
}

/**
 * Motor de distribución. Toda transición de estado ocurre aquí, en transacciones de PostgreSQL,
 * con UPDATE condicionales sobre el estado de origen. Ver docs/DESIGN.md.
 */
export class Engine {
  constructor(private d: EngineDeps) {}

  // ---------------------------------------------------------------- utilidades

  /** Reintentos por deadlock o conflicto de serialización (contador expuesto en métricas). */
  txRetries = 0;

  /**
   * Ejecuta `fn` en una transacción. Las notificaciones y tareas de seguimiento solo corren
   * si la transacción confirma. Si PostgreSQL aborta por deadlock (40P01) o serialización (40001),
   * se reintenta: dos reclamos que se cruzan pueden bloquear filas en orden inverso.
   */
  private async run<T>(fn: (c: TxContext) => Promise<T>): Promise<T> {
    let ctx!: TxContext;
    let result!: T;
    for (let attempt = 1; ; attempt++) {
      try {
        result = await withTx(this.d.db, async (tx) => {
          ctx = new TxContext(tx);
          return fn(ctx);
        });
        break;
      } catch (err) {
        const code = (err as { code?: string }).code;
        if ((code === '40P01' || code === '40001') && attempt < 5) {
          this.txRetries++;
          await new Promise((r) => setTimeout(r, Math.random() * 10 * attempt));
          continue;
        }
        throw err;
      }
    }
    for (const n of ctx.notifications) this.d.bus.emit(n.name, n.payload as never);
    for (const f of ctx.followUps) {
      await f().catch((err) => this.d.log.error({ err }, 'follow-up failed'));
    }
    return result;
  }

  private async logEvent(c: TxContext, callId: string | null, agentId: string | null, type: string, payload: Record<string, unknown> = {}) {
    const { rows } = await c.tx.query<{ at: Date }>(
      'INSERT INTO call_events (call_id, agent_id, type, payload) VALUES ($1, $2, $3, $4) RETURNING at',
      [callId, agentId, type, payload],
    );
    c.notify('event.logged', { callId, agentId, type, payload, at: rows[0]!.at.toISOString() });
  }

  private async releaseAgent(c: TxContext, agentId: string) {
    const { rows } = await c.tx.query<AgentRow>(
      `UPDATE agents SET status = 'available', status_changed_at = clock_timestamp()
        WHERE id = $1 AND status = 'busy'
          AND NOT EXISTS (SELECT 1 FROM calls WHERE winner_agent_id = $1 AND status IN ('assigned', 'connected'))
        RETURNING ${AGENT_COLUMNS}`,
      [agentId],
    );
    if (rows[0]) {
      c.notify('agent.updated', { agent: rows[0] });
      c.then(() => this.drainForAgent(agentId));
    }
  }

  // ---------------------------------------------------------------- webhooks

  /**
   * Punto de entrada de todos los eventos del proveedor.
   * Idempotente: el mismo evento (o la misma llamada) nunca se procesa dos veces.
   */
  async ingest(event: ProviderEvent): Promise<IngestResult> {
    const fresh = await this.d.dedup.claim(event.provider, event.eventId);
    if (!fresh) return { status: 'duplicate', callId: null };
    try {
      return await this.run(async (c) => {
        const { rowCount } = await c.tx.query(
          'INSERT INTO webhook_events (provider, event_id, type) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
          [event.provider, event.eventId, event.type],
        );
        if (!rowCount) return { status: 'duplicate', callId: null } as const;

        if (event.type === 'call.incoming') return this.onIncoming(c, event);

        const { rows } = await c.tx.query<{ id: string }>(
          'SELECT id FROM calls WHERE provider = $1 AND provider_call_id = $2',
          [event.provider, event.providerCallId],
        );
        const callId = rows[0]?.id;
        if (!callId) return { status: 'unknown_call' } as const;

        if (event.type === 'call.hangup') await this.onProspectHangup(c, callId);
        else if (event.type === 'call.bridged') await this.onBridged(c, callId);
        else await this.onBridgeFailed(c, callId, event.reason ?? 'bridge_failed');
        return { status: 'processed', callId } as const;
      });
    } catch (err) {
      // Si falló el procesamiento, liberamos la marca para que el reintento del proveedor sí entre.
      await this.d.dedup.release(event.provider, event.eventId).catch(() => undefined);
      throw err;
    }
  }

  private async onIncoming(c: TxContext, e: Extract<ProviderEvent, { type: 'call.incoming' }>): Promise<IngestResult> {
    const { rows } = await c.tx.query<CallRow>(
      `INSERT INTO calls (provider, provider_call_id, from_number, campaign, product, status, provider_created_at)
       VALUES ($1, $2, $3, $4, $5, 'received', $6)
       ON CONFLICT (provider, provider_call_id) DO NOTHING
       RETURNING *`,
      [e.provider, e.providerCallId, e.from, e.campaign, e.product, e.occurredAt ?? null],
    );
    const call = rows[0];
    if (!call) {
      // Mismo providerCallId con otro eventId: el proveedor reintentó con un ID de evento nuevo.
      const existing = await c.tx.query<{ id: string }>(
        'SELECT id FROM calls WHERE provider = $1 AND provider_call_id = $2', [e.provider, e.providerCallId]);
      const callId = existing.rows[0]?.id ?? null;
      await this.logEvent(c, callId, null, 'webhook.duplicate_call', { eventId: e.eventId });
      return { status: 'duplicate', callId };
    }
    await this.logEvent(c, call.id, null, 'call.received', {
      from: call.from_number, campaign: call.campaign, product: call.product, eventId: e.eventId,
    });
    c.notify('call.updated', { call });
    c.then(() => this.dispatch(call.id));
    return { status: 'processed', callId: call.id };
  }

  private async onProspectHangup(c: TxContext, callId: string) {
    const { rows } = await c.tx.query<CallRow>(
      `UPDATE calls
          SET status = CASE WHEN status = 'connected' THEN 'completed' ELSE 'abandoned' END,
              ended_at = clock_timestamp(), end_reason = 'prospect_hangup',
              ring_deadline = NULL, queue_deadline = NULL
        WHERE id = $1 AND status IN ('received', 'queued', 'ringing', 'assigned', 'connected')
        RETURNING *`,
      [callId],
    );
    const call = rows[0];
    if (!call) return;
    await this.withdrawOffers(c, callId, 'cancelled');
    await this.logEvent(c, callId, call.winner_agent_id, call.status === 'completed' ? 'call.completed' : 'call.abandoned', {
      by: 'prospect',
    });
    c.notify('call.updated', { call });
    if (call.winner_agent_id) await this.releaseAgent(c, call.winner_agent_id);
  }

  private async onBridged(c: TxContext, callId: string) {
    const { rows } = await c.tx.query<CallRow>(
      `UPDATE calls SET status = 'connected', connected_at = clock_timestamp()
        WHERE id = $1 AND status = 'assigned' RETURNING *`,
      [callId],
    );
    const call = rows[0];
    if (!call) return;
    await this.logEvent(c, callId, call.winner_agent_id, 'call.connected', {
      providerConnectMs: call.connected_at!.getTime() - call.assigned_at!.getTime(),
    });
    c.notify('call.updated', { call });
  }

  private async onBridgeFailed(c: TxContext, callId: string, reason: string) {
    const { rows } = await c.tx.query<CallRow>(
      `UPDATE calls SET status = 'failed', ended_at = clock_timestamp(), end_reason = $2
        WHERE id = $1 AND status = 'assigned' RETURNING *`,
      [callId, reason],
    );
    const call = rows[0];
    if (!call) return;
    await this.logEvent(c, callId, call.winner_agent_id, 'call.failed', { reason });
    c.notify('call.updated', { call });
    if (call.winner_agent_id) await this.releaseAgent(c, call.winner_agent_id);
  }

  // ---------------------------------------------------------------- distribución

  /**
   * Ofrece la llamada a todos los agentes elegibles que aún no la recibieron.
   * Si no hay ninguno: la encola (si acaba de llegar) o la cierra como no contestada
   * (si estaba sonando y ya nadie tiene la oferta pendiente).
   */
  async dispatch(callId: string): Promise<void> {
    await this.run(async (c) => {
      const { rows } = await c.tx.query<CallRow>('SELECT * FROM calls WHERE id = $1 FOR UPDATE', [callId]);
      const call = rows[0];
      if (!call || !['received', 'queued', 'ringing'].includes(call.status)) return;

      const candidates = await c.tx.query<{ id: string }>(
        `SELECT a.id FROM agents a
          WHERE a.status = 'available' AND $1 = ANY(a.campaigns) AND $2 = ANY(a.products)
            AND NOT EXISTS (SELECT 1 FROM call_offers o WHERE o.call_id = $3 AND o.agent_id = a.id)`,
        [call.campaign, call.product, call.id],
      );
      const eligible = await this.d.presence.filterOnline(candidates.rows.map((r) => r.id));

      if (!eligible.length) {
        if (call.status === 'received') {
          const q = await c.tx.query<CallRow>(
            `UPDATE calls SET status = 'queued', queued_at = clock_timestamp(),
                    queue_deadline = clock_timestamp() + make_interval(secs => $2::float8 / 1000)
              WHERE id = $1 RETURNING *`,
            [call.id, this.d.config.QUEUE_TIMEOUT_MS],
          );
          await this.logEvent(c, call.id, null, 'call.queued', { reason: 'no_eligible_agents' });
          c.notify('call.updated', { call: q.rows[0]! });
        } else if (call.status === 'ringing') {
          const pending = await c.tx.query(
            "SELECT 1 FROM call_offers WHERE call_id = $1 AND status = 'offered' LIMIT 1", [call.id]);
          if (!pending.rowCount) await this.closeUnanswered(c, call.id, 'no_agents_left');
        }
        return;
      }

      let current = call;
      if (call.status !== 'ringing') {
        const r = await c.tx.query<CallRow>(
          `UPDATE calls SET status = 'ringing', ringing_at = clock_timestamp(), queue_deadline = NULL,
                  ring_deadline = clock_timestamp() + make_interval(secs => $2::float8 / 1000)
            WHERE id = $1 RETURNING *`,
          [call.id, this.d.config.RING_TIMEOUT_MS],
        );
        current = r.rows[0]!;
        await this.logEvent(c, call.id, null, 'call.ringing', { agents: eligible.length });
      }
      await c.tx.query(
        `INSERT INTO call_offers (call_id, agent_id) SELECT $1, unnest($2::uuid[]) ON CONFLICT DO NOTHING`,
        [call.id, eligible],
      );
      for (const agentId of eligible) await this.logEvent(c, call.id, agentId, 'offer.sent');
      c.notify('call.updated', { call: current });
      c.notify('offer.created', { call: current, agentIds: eligible });
    });
  }

  private async closeUnanswered(c: TxContext, callId: string, reason: string) {
    const { rows } = await c.tx.query<CallRow>(
      `UPDATE calls SET status = 'no_answer', ended_at = clock_timestamp(), end_reason = $2, ring_deadline = NULL
        WHERE id = $1 AND status = 'ringing' RETURNING *`,
      [callId, reason],
    );
    if (!rows[0]) return;
    await this.withdrawOffers(c, callId, 'expired');
    await this.logEvent(c, callId, null, 'call.no_answer', { reason });
    c.notify('call.updated', { call: rows[0] });
  }

  private async withdrawOffers(c: TxContext, callId: string, status: 'cancelled' | 'expired') {
    const { rows } = await c.tx.query<{ agent_id: string }>(
      `UPDATE call_offers SET status = $2 WHERE call_id = $1 AND status = 'offered' RETURNING agent_id`,
      [callId, status],
    );
    if (rows.length) c.notify('offer.withdrawn', { callId, agentIds: rows.map((r) => r.agent_id), reason: status });
  }

  /** Cuando un agente queda disponible: le ofrece llamadas en cola o sonando que aún no recibió. */
  async drainForAgent(agentId: string): Promise<void> {
    const { rows } = await this.d.db.query<{ id: string }>(
      `SELECT c.id FROM calls c JOIN agents a ON a.id = $1
        WHERE a.status = 'available' AND c.status IN ('queued', 'ringing')
          AND c.campaign = ANY(a.campaigns) AND c.product = ANY(a.products)
          AND NOT EXISTS (SELECT 1 FROM call_offers o WHERE o.call_id = c.id AND o.agent_id = a.id)
        ORDER BY c.received_at
        LIMIT 20`,
      [agentId],
    );
    if (!rows.length || !(await this.d.presence.count(agentId))) return;
    for (const { id } of rows) await this.dispatch(id);
  }

  // ---------------------------------------------------------------- acciones del agente

  /**
   * Reclamar una llamada. Es el corazón de la garantía de asignación única:
   * ver "Garantía de asignación única" en docs/DESIGN.md.
   */
  async claim(callId: string, agentId: string): Promise<ClaimResult> {
    try {
      const result = await this.run(async (c) => {
        const won = await c.tx.query<CallRow>(
          `UPDATE calls SET status = 'assigned', winner_agent_id = $2, assigned_at = clock_timestamp(), ring_deadline = NULL
            WHERE id = $1 AND status = 'ringing'
              AND EXISTS (SELECT 1 FROM call_offers WHERE call_id = $1 AND agent_id = $2 AND status = 'offered')
            RETURNING *`,
          [callId, agentId],
        );
        const call = won.rows[0];
        if (!call) throw new ClaimRejected(await this.claimFailureReason(c.tx, callId, agentId));

        const agentRes = await c.tx.query<AgentRow>(
          `UPDATE agents SET status = 'busy', status_changed_at = clock_timestamp()
            WHERE id = $1 AND status = 'available' RETURNING ${AGENT_COLUMNS}`,
          [agentId],
        );
        if (!agentRes.rows[0]) throw new ClaimRejected('agent_not_available');

        const offers = await c.tx.query<{ agent_id: string; status: string }>(
          `UPDATE call_offers
              SET status = CASE WHEN agent_id = $2 THEN 'accepted' ELSE 'cancelled' END,
                  responded_at = CASE WHEN agent_id = $2 THEN clock_timestamp() ELSE responded_at END
            WHERE call_id = $1 AND status = 'offered'
            RETURNING agent_id, status`,
          [callId, agentId],
        );
        const losers = offers.rows.filter((o) => o.status === 'cancelled').map((o) => o.agent_id);

        // El ganador ya no está disponible: retiramos sus otras ofertas pendientes.
        const others = await c.tx.query<{ call_id: string }>(
          `UPDATE call_offers SET status = 'cancelled'
            WHERE agent_id = $1 AND status = 'offered' AND call_id <> $2 RETURNING call_id`,
          [agentId, callId],
        );

        await this.logEvent(c, callId, agentId, 'claim.won', {
          responseMs: call.assigned_at!.getTime() - (call.ringing_at?.getTime() ?? call.assigned_at!.getTime()),
        });
        await this.logEvent(c, callId, agentId, 'call.assigned', { cancelledOffers: losers.length });

        c.notify('claim.result', { callId, agentId, ok: true });
        c.notify('call.updated', { call });
        c.notify('agent.updated', { agent: agentRes.rows[0] });
        if (losers.length) c.notify('offer.withdrawn', { callId, agentIds: losers, reason: 'taken' });
        for (const { call_id } of others.rows) {
          c.notify('offer.withdrawn', { callId: call_id, agentIds: [agentId], reason: 'agent_busy' });
          c.then(() => this.dispatch(call_id));
        }
        const agent = agentRes.rows[0];
        c.then(async () => {
          await this.d.provider().bridge(call, { id: agent.id, name: agent.name });
        });
        return { ok: true as const, call };
      });
      return result;
    } catch (err) {
      if (!(err instanceof ClaimRejected)) throw err;
      await this.run(async (c) => {
        await this.logEvent(c, callId, agentId, 'claim.lost', { reason: err.reason });
        c.notify('claim.result', { callId, agentId, ok: false, reason: err.reason });
      }).catch((e) => this.d.log.warn({ err: e }, 'could not log claim.lost'));
      return { ok: false, reason: err.reason };
    }
  }

  private async claimFailureReason(tx: Tx, callId: string, agentId: string): Promise<ClaimFailure> {
    const { rows } = await tx.query<{ status: string; winner_agent_id: string | null; offer_status: string | null }>(
      `SELECT c.status, c.winner_agent_id, o.status AS offer_status
         FROM calls c LEFT JOIN call_offers o ON o.call_id = c.id AND o.agent_id = $2
        WHERE c.id = $1`,
      [callId, agentId],
    );
    const row = rows[0];
    if (!row) return 'call_not_found';
    if (row.winner_agent_id && row.winner_agent_id !== agentId) return 'already_taken';
    if (row.status !== 'ringing') return 'call_not_ringing';
    return 'not_offered';
  }

  async reject(callId: string, agentId: string): Promise<boolean> {
    return this.run(async (c) => {
      const { rowCount } = await c.tx.query(
        `UPDATE call_offers SET status = 'rejected', responded_at = clock_timestamp()
          WHERE call_id = $1 AND agent_id = $2 AND status = 'offered'`,
        [callId, agentId],
      );
      if (!rowCount) return false;
      await this.logEvent(c, callId, agentId, 'offer.rejected');
      c.notify('offer.withdrawn', { callId, agentIds: [agentId], reason: 'cancelled' });
      c.then(() => this.dispatch(callId));
      return true;
    });
  }

  /** El navegador del agente confirma que recibió la oferta: mide la latencia de notificación. */
  async markDelivered(callId: string, agentId: string): Promise<number | null> {
    return this.run(async (c) => {
      const { rows } = await c.tx.query<{ offered_at: Date; delivered_at: Date }>(
        `UPDATE call_offers SET delivered_at = clock_timestamp()
          WHERE call_id = $1 AND agent_id = $2 AND delivered_at IS NULL
          RETURNING offered_at, delivered_at`,
        [callId, agentId],
      );
      const row = rows[0];
      if (!row) return null;
      const latencyMs = row.delivered_at.getTime() - row.offered_at.getTime();
      await this.logEvent(c, callId, agentId, 'offer.delivered', { latencyMs });
      return latencyMs;
    });
  }

  async agentHangup(callId: string, agentId: string): Promise<boolean> {
    let ended: CallRow | undefined;
    const ok = await this.run(async (c) => {
      const { rows } = await c.tx.query<CallRow>(
        `UPDATE calls SET status = 'completed', ended_at = clock_timestamp(), end_reason = 'agent_hangup'
          WHERE id = $1 AND winner_agent_id = $2 AND status IN ('assigned', 'connected') RETURNING *`,
        [callId, agentId],
      );
      ended = rows[0];
      if (!ended) return false;
      await this.logEvent(c, callId, agentId, 'call.completed', { by: 'agent' });
      c.notify('call.updated', { call: ended });
      await this.releaseAgent(c, agentId);
      return true;
    });
    if (ended) await this.d.provider().hangup(ended).catch((err) => this.d.log.warn({ err }, 'provider hangup failed'));
    return ok;
  }

  async setAgentStatus(agentId: string, status: AgentStatus): Promise<{ ok: true; agent: AgentRow } | { ok: false; reason: string }> {
    return this.run(async (c) => {
      const active = await c.tx.query(
        "SELECT 1 FROM calls WHERE winner_agent_id = $1 AND status IN ('assigned', 'connected')", [agentId]);
      if (active.rowCount) return { ok: false as const, reason: 'agent_on_call' };
      const { rows } = await c.tx.query<AgentRow>(
        `UPDATE agents SET status = $2, status_changed_at = clock_timestamp() WHERE id = $1 RETURNING ${AGENT_COLUMNS}`,
        [agentId, status],
      );
      const agent = rows[0];
      if (!agent) return { ok: false as const, reason: 'agent_not_found' };
      await this.logEvent(c, null, agentId, 'agent.status', { status });
      c.notify('agent.updated', { agent });
      if (status === 'available') c.then(() => this.drainForAgent(agentId));
      else await this.dropPendingOffers(c, agentId, 'cancelled');
      return { ok: true as const, agent };
    });
  }

  private async dropPendingOffers(c: TxContext, agentId: string, status: 'cancelled' | 'lost') {
    const { rows } = await c.tx.query<{ call_id: string }>(
      `UPDATE call_offers SET status = $2 WHERE agent_id = $1 AND status = 'offered' RETURNING call_id`,
      [agentId, status],
    );
    for (const { call_id } of rows) {
      await this.logEvent(c, call_id, agentId, status === 'lost' ? 'offer.lost' : 'offer.cancelled');
      c.notify('offer.withdrawn', { callId: call_id, agentIds: [agentId], reason: 'cancelled' });
      c.then(() => this.dispatch(call_id));
    }
  }

  /** El agente se quedó sin sockets: sus ofertas pendientes se pierden de inmediato. */
  async agentConnectionLost(agentId: string): Promise<void> {
    await this.run(async (c) => {
      await this.logEvent(c, null, agentId, 'agent.disconnected');
      await this.dropPendingOffers(c, agentId, 'lost');
    });
  }

  /** Pasó el período de gracia sin reconexión: el agente queda offline (salvo que esté en llamada). */
  async agentGraceExpired(agentId: string): Promise<void> {
    if (await this.d.presence.count(agentId)) return;
    await this.run(async (c) => {
      const { rows } = await c.tx.query<AgentRow>(
        `UPDATE agents SET status = 'offline', status_changed_at = clock_timestamp()
          WHERE id = $1 AND status <> 'offline'
            AND NOT EXISTS (SELECT 1 FROM calls WHERE winner_agent_id = $1 AND status IN ('assigned', 'connected'))
          RETURNING ${AGENT_COLUMNS}`,
        [agentId],
      );
      if (!rows[0]) return;
      await this.logEvent(c, null, agentId, 'agent.offline', { reason: 'grace_expired' });
      c.notify('agent.updated', { agent: rows[0] });
    });
  }

  async agentConnected(agentId: string): Promise<void> {
    await this.run(async (c) => {
      await this.logEvent(c, null, agentId, 'agent.connected');
    });
    await this.drainForAgent(agentId);
  }

  // ---------------------------------------------------------------- temporizadores

  /**
   * Cierra llamadas cuyo plazo venció. Corre cada SWEEP_INTERVAL_MS en cada instancia;
   * es seguro con varias instancias porque cada cierre es un UPDATE condicional.
   */
  async sweep(): Promise<number> {
    return this.run(async (c) => {
      let closed = 0;
      const rung = await c.tx.query<CallRow>(
        `UPDATE calls SET status = 'no_answer', ended_at = clock_timestamp(), end_reason = 'ring_timeout', ring_deadline = NULL
          WHERE status = 'ringing' AND ring_deadline <= clock_timestamp() RETURNING *`,
      );
      for (const call of rung.rows) {
        await this.withdrawOffers(c, call.id, 'expired');
        await this.logEvent(c, call.id, null, 'call.no_answer', { reason: 'ring_timeout' });
        c.notify('call.updated', { call });
        closed++;
      }
      const queued = await c.tx.query<CallRow>(
        `UPDATE calls SET status = 'no_agents', ended_at = clock_timestamp(), end_reason = 'queue_timeout', queue_deadline = NULL
          WHERE status = 'queued' AND queue_deadline <= clock_timestamp() RETURNING *`,
      );
      for (const call of queued.rows) {
        await this.logEvent(c, call.id, null, 'call.no_agents', { reason: 'queue_timeout' });
        c.notify('call.updated', { call });
        closed++;
      }
      const stuck = await c.tx.query<CallRow>(
        `UPDATE calls SET status = 'failed', ended_at = clock_timestamp(), end_reason = 'bridge_timeout'
          WHERE status = 'assigned' AND assigned_at <= clock_timestamp() - make_interval(secs => $1::float8 / 1000)
          RETURNING *`,
        [this.d.config.BRIDGE_TIMEOUT_MS],
      );
      for (const call of stuck.rows) {
        await this.logEvent(c, call.id, call.winner_agent_id, 'call.failed', { reason: 'bridge_timeout' });
        c.notify('call.updated', { call });
        if (call.winner_agent_id) await this.releaseAgent(c, call.winner_agent_id);
        closed++;
      }
      return closed;
    });
  }
}
