import { withTx, type Tx, type Db } from '../db/pool.js';
import type { Presence } from '../infra/redis.js';

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

/** Consultas de solo lectura para el panel de monitoreo. */
export class Queries {
  constructor(private db: Db, private presence: Presence, private engineStats: () => { txRetries: number }) {}

  /**
   * Verifica las invariantes de la asignación única sobre todo el histórico.
   * Todas deben ser 0. El panel y el script de carga las muestran.
   */
  async integrity() {
    const { rows } = await this.db.query(
      `SELECT
         (SELECT count(*)::int FROM (SELECT call_id FROM call_offers WHERE status = 'accepted'
                                      GROUP BY call_id HAVING count(*) > 1) d) AS calls_with_multiple_winners,
         (SELECT count(*)::int FROM calls c WHERE c.winner_agent_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM call_offers o WHERE o.call_id = c.id AND o.agent_id = c.winner_agent_id AND o.status = 'accepted'))
           AS winners_without_accepted_offer,
         (SELECT count(*)::int FROM (SELECT winner_agent_id FROM calls WHERE status IN ('assigned', 'connected')
                                      GROUP BY winner_agent_id HAVING count(*) > 1) d) AS agents_with_multiple_active_calls,
         (SELECT count(*)::int FROM calls WHERE status IN ('assigned', 'connected', 'completed') AND winner_agent_id IS NULL)
           AS assigned_calls_without_winner`,
    );
    const r = rows[0];
    return { ...r, ok: Object.values(r).every((v) => v === 0) };
  }

  async listCalls(limit = 100, campaign?: string, opts: { status?: 'active' | 'ended' | 'all'; offset?: number } = {}, db: Db | Tx = this.db) {
    const statusFilter = opts.status ?? 'all';
    const offset = Math.max(0, opts.offset ?? 0);
    const { rows } = await db.query(
      `SELECT c.id, c.provider_call_id, c.from_number, c.campaign, c.product, c.status, c.end_reason,
              c.winner_agent_id, a.name AS winner_name,
              c.received_at, c.ringing_at, c.assigned_at, c.connected_at, c.ended_at,
              EXTRACT(EPOCH FROM (c.assigned_at - c.received_at)) * 1000 AS time_to_assign_ms,
              CASE WHEN c.ringing_at IS NULL THEN NULL
                   ELSE EXTRACT(EPOCH FROM (COALESCE(c.assigned_at, c.ended_at, clock_timestamp()) - c.ringing_at)) * 1000
              END AS ring_ms,
              EXTRACT(EPOCH FROM (c.connected_at - c.assigned_at)) * 1000 AS provider_connect_ms,
              EXTRACT(EPOCH FROM (c.received_at - c.provider_created_at)) * 1000 AS webhook_lag_ms,
              (SELECT count(*) FROM call_offers o WHERE o.call_id = c.id)::int AS offers
         FROM calls c LEFT JOIN agents a ON a.id = c.winner_agent_id
        WHERE ($2::text IS NULL OR c.campaign = $2)
          AND (
            $3::text = 'all'
            OR ($3::text = 'active' AND c.status IN ('received', 'queued', 'ringing', 'assigned', 'connected'))
            OR ($3::text = 'ended' AND c.status NOT IN ('received', 'queued', 'ringing', 'assigned', 'connected'))
          )
        ORDER BY c.received_at DESC, c.id DESC
        LIMIT $1 OFFSET $4`,
      [limit, campaign ?? null, statusFilter, offset],
    );
    return rows.map((r) => ({
      ...r,
      time_to_assign_ms: num(r.time_to_assign_ms),
      ring_ms: num(r.ring_ms),
      provider_connect_ms: num(r.provider_connect_ms),
      webhook_lag_ms: num(r.webhook_lag_ms),
    }));
  }

  /** Las filas, la posición y los tres contadores describen la misma instantánea. */
  async callsPage(limit: number, campaign: string | undefined, status: 'active' | 'ended' | 'all', offset: number) {
    return withTx(this.db, async (tx) => {
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      const { rows } = await tx.query<{ active: number; all: number }>(
        `SELECT count(*)::int AS "all",
                (count(*) FILTER (WHERE status IN ('received','queued','ringing','assigned','connected')))::int AS active
           FROM calls WHERE ($1::text IS NULL OR campaign = $1)`, [campaign ?? null],
      );
      const { active, all } = rows[0]!;
      const totals = { active, ended: all - active, all };
      const total = totals[status];
      const lastOffset = Math.max(0, Math.ceil(total / limit) - 1) * limit;
      const position = Math.min(offset, lastOffset);
      const items = await this.listCalls(limit, campaign, { status, offset: position }, tx);
      return { items, total, totals, offset: position, limit };
    });
  }

  async countCalls(campaign?: string, status: 'active' | 'ended' | 'all' = 'all'): Promise<number> {
    const { rows } = await this.db.query<{ total: number }>(
      `SELECT count(*)::int AS total
         FROM calls c
        WHERE ($1::text IS NULL OR c.campaign = $1)
          AND (
            $2::text = 'all'
            OR ($2::text = 'active' AND c.status IN ('received', 'queued', 'ringing', 'assigned', 'connected'))
            OR ($2::text = 'ended' AND c.status NOT IN ('received', 'queued', 'ringing', 'assigned', 'connected'))
          )`,
      [campaign ?? null, status],
    );
    return rows[0]?.total ?? 0;
  }

  async getCall(id: string) {
    const call = await this.db.query('SELECT * FROM calls WHERE id = $1', [id]);
    if (!call.rows[0]) return null;
    const offers = await this.db.query(
      `SELECT o.*, a.name AS agent_name,
              EXTRACT(EPOCH FROM (o.delivered_at - o.offered_at)) * 1000 AS delivery_ms,
              EXTRACT(EPOCH FROM (o.responded_at - o.offered_at)) * 1000 AS response_ms
         FROM call_offers o JOIN agents a ON a.id = o.agent_id WHERE o.call_id = $1 ORDER BY o.offered_at`,
      [id],
    );
    const events = await this.db.query('SELECT * FROM call_events WHERE call_id = $1 ORDER BY id', [id]);
    return {
      call: call.rows[0],
      offers: offers.rows.map((o) => ({ ...o, delivery_ms: num(o.delivery_ms), response_ms: num(o.response_ms) })),
      events: events.rows,
    };
  }

  async listAgents() {
    const { rows } = await this.db.query(
      `SELECT a.id, a.name, a.status, a.campaigns, a.products, a.created_at, a.status_changed_at,
              count(o.call_id)::int AS offers_received,
              count(*) FILTER (WHERE o.status = 'accepted')::int AS accepted,
              count(*) FILTER (WHERE o.status = 'rejected')::int AS rejected,
              count(*) FILTER (WHERE o.status IN ('lost', 'expired'))::int AS missed,
              avg(EXTRACT(EPOCH FROM (o.responded_at - o.offered_at)) * 1000)
                FILTER (WHERE o.status = 'accepted') AS avg_accept_ms,
              (SELECT c.id FROM calls c WHERE c.winner_agent_id = a.id AND c.status IN ('assigned', 'connected') LIMIT 1)
                AS active_call_id
         FROM agents a LEFT JOIN call_offers o ON o.agent_id = a.id
        GROUP BY a.id
        ORDER BY a.name`,
    );
    const online = new Set(await this.presence.filterOnline(rows.map((r) => r.id)));
    return rows.map((r) => ({ ...r, avg_accept_ms: num(r.avg_accept_ms), online: online.has(r.id) }));
  }

  async recentEvents(limit = 100) {
    const { rows } = await this.db.query(
      `SELECT e.id, e.call_id, e.agent_id, a.name AS agent_name, e.type, e.payload, e.at
         FROM call_events e LEFT JOIN agents a ON a.id = e.agent_id
        ORDER BY e.id DESC LIMIT $1`,
      [limit],
    );
    return rows;
  }

  /**
   * Indicadores del panel. Ventana: últimos `windowMinutes` minutos.
   * Los mínimos del enunciado más los que hacen falta para operar (ver docs/METRICS.md).
   */
  async metrics(windowMinutes = 60) {
    const since = `clock_timestamp() - make_interval(mins => $1)`;
    const calls = await this.db.query(
      `SELECT
         count(*)::int AS incoming,
         count(*) FILTER (WHERE status IN ('received', 'queued', 'ringing'))::int AS distributing,
         count(*) FILTER (WHERE status = 'queued')::int AS queued,
         count(*) FILTER (WHERE status = 'ringing')::int AS ringing,
         count(*) FILTER (WHERE assigned_at IS NOT NULL)::int AS assigned,
         count(*) FILTER (WHERE status IN ('assigned', 'connected'))::int AS in_progress,
         count(*) FILTER (WHERE status = 'completed')::int AS completed,
         count(*) FILTER (WHERE status IN ('no_answer', 'no_agents'))::int AS unanswered,
         count(*) FILTER (WHERE status = 'no_agents')::int AS no_agents,
         count(*) FILTER (WHERE status = 'abandoned')::int AS abandoned,
         count(*) FILTER (WHERE status = 'abandoned' AND assigned_at IS NULL)::int AS abandoned_unassigned,
         count(*) FILTER (WHERE status = 'failed')::int AS failed,
         avg(EXTRACT(EPOCH FROM (assigned_at - received_at)) * 1000) AS avg_assign_ms,
         percentile_cont(0.95) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (assigned_at - received_at)) * 1000) AS p95_assign_ms,
         avg(EXTRACT(EPOCH FROM (COALESCE(assigned_at, ended_at) - ringing_at)) * 1000)
           FILTER (WHERE ringing_at IS NOT NULL AND COALESCE(assigned_at, ended_at) IS NOT NULL) AS avg_ring_ms,
         avg(EXTRACT(EPOCH FROM (connected_at - assigned_at)) * 1000) AS avg_provider_connect_ms,
         max(EXTRACT(EPOCH FROM (clock_timestamp() - received_at)) * 1000) FILTER (WHERE status = 'queued') AS oldest_queued_ms
       FROM calls WHERE received_at >= ${since}`,
      [windowMinutes],
    );
    const offers = await this.db.query(
      `SELECT
         percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (delivered_at - offered_at)) * 1000) AS p50_delivery_ms,
         percentile_cont(0.95) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (delivered_at - offered_at)) * 1000) AS p95_delivery_ms,
         count(*) FILTER (WHERE delivered_at IS NULL AND status <> 'offered')::int AS undelivered
       FROM call_offers WHERE offered_at >= ${since}`,
      [windowMinutes],
    );
    const conflicts = await this.db.query(
      `SELECT count(*)::int AS lost_races FROM call_events
        WHERE type = 'claim.lost' AND payload->>'reason' = 'already_taken' AND at >= ${since}`,
      [windowMinutes],
    );
    const agents = await this.db.query(`SELECT id, status FROM agents`);
    const online = new Set(await this.presence.filterOnline(agents.rows.map((a) => a.id)));
    const c = calls.rows[0];
    const o = offers.rows[0];
    // Una llamada que se asignó y luego el prospecto colgó ya cuenta en `assigned`: en la base
    // solo entran las abandonadas antes de asignarse, para no contarla dos veces.
    const answeredBase = c.assigned + c.unanswered + c.abandoned_unassigned;
    return {
      windowMinutes,
      calls: {
        incoming: c.incoming,
        distributing: c.distributing,
        queued: c.queued,
        ringing: c.ringing,
        assigned: c.assigned,
        inProgress: c.in_progress,
        completed: c.completed,
        unanswered: c.unanswered,
        noAgents: c.no_agents,
        abandoned: c.abandoned,
        failed: c.failed,
      },
      agents: {
        available: agents.rows.filter((a) => a.status === 'available' && online.has(a.id)).length,
        busy: agents.rows.filter((a) => a.status === 'busy').length,
        offline: agents.rows.filter((a) => a.status === 'offline').length,
        online: online.size,
      },
      timings: {
        avgAssignMs: num(c.avg_assign_ms),
        p95AssignMs: num(c.p95_assign_ms),
        avgRingMs: num(c.avg_ring_ms),
        avgProviderConnectMs: num(c.avg_provider_connect_ms),
        p50DeliveryMs: num(o.p50_delivery_ms),
        p95DeliveryMs: num(o.p95_delivery_ms),
        oldestQueuedMs: num(c.oldest_queued_ms),
      },
      health: {
        answerRate: answeredBase ? c.assigned / answeredBase : null,
        abandonRate: answeredBase ? c.abandoned_unassigned / answeredBase : null,
        lostRaces: conflicts.rows[0].lost_races,
        undeliveredOffers: o.undelivered,
        txRetries: this.engineStats().txRetries,
      },
    };
  }
}
