import type { FastifyBaseLogger } from 'fastify';
import type { Config } from '../config.js';
import { withTx, type Db, type Tx } from '../db/pool.js';
import type { Presence, WebhookDedup } from '../infra/redis.js';
import type { TelephonyProvider } from '../telephony/provider.js';
import type { Bus, BusEvents } from './bus.js';
import type { AgentRow, AgentStatus, CallRow, ClaimFailure, ProviderEvent } from './types.js';

/** Tiempo máximo de una llamada al proveedor que nadie espera (por ejemplo, colgar al prospecto). */
const PROVIDER_CALL_TIMEOUT_MS = 5_000;

const AGENT_COLUMNS = 'id, name, status, campaigns, products, created_at, status_changed_at';

/** Contexto de una transacción: notificaciones y tareas que se ejecutan solo si la transacción confirma. */
class TxContext {
  notifications: Array<{ name: keyof BusEvents; payload: unknown }> = [];
  followUps: Array<() => Promise<unknown>> = [];
  spawned: Array<{ work: () => Promise<unknown>; label: string; priority: Priority }> = [];
  detached: Array<{ work: () => Promise<unknown>; label: string }> = [];
  constructor(public tx: Tx) {}

  notify<K extends keyof BusEvents>(name: K, payload: BusEvents[K]) {
    this.notifications.push({ name, payload });
  }

  /** Tarea que el llamador espera tras el COMMIT (por ejemplo, pedir el puente al proveedor). */
  then(fn: () => Promise<unknown>) {
    this.followUps.push(fn);
  }

  /**
   * Tarea de distribución (despachar o drenar) que corre en segundo plano tras el COMMIT.
   * El llamador no la espera: el reclamo, el rechazo o el webhook responden sin depender de ella.
   * Por defecto es urgente: redistribuye agentes o llamadas que ya estaban en juego y pasa
   * delante de los despachos de llamadas nuevas ('normal'), para respetar el orden de llegada.
   */
  spawn(work: () => Promise<unknown>, label: string, priority: Priority = 'urgent') {
    this.spawned.push({ work, label, priority });
  }

  /**
   * Llamada al proveedor tras el COMMIT que nadie espera. No usa los turnos de distribución
   * (no toca la base de datos): un proveedor lento no puede frenar el despacho.
   */
  detach(work: () => Promise<unknown>, label: string) {
    this.detached.push({ work, label });
  }
}

type Priority = 'urgent' | 'normal';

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
  private inflight = new Set<Promise<unknown>>();
  private running = 0;
  private waiting: Record<Priority, Array<() => void>> = { urgent: [], normal: [] };

  /**
   * Ejecuta trabajo en segundo plano con concurrencia limitada (DISPATCH_CONCURRENCY).
   * Así la distribución no acapara el pool de conexiones y la recepción de webhooks y los
   * reclamos de los agentes siempre tienen conexiones libres. Se registra para el apagado ordenado.
   *
   * Hay dos colas: las tareas urgentes (redistribución) se atienden antes que las normales
   * (despacho de llamadas nuevas). Un agente que se libera durante una ráfaga recibe la llamada
   * más antigua de la cola, no la que acaba de entrar.
   */
  private background(work: () => Promise<unknown>, label: string, priority: Priority = 'urgent') {
    const task = (async () => {
      // Al terminar, una tarea entrega su turno directamente a la siguiente sin liberarlo:
      // así nadie se cuela entre medias y nunca corren más de DISPATCH_CONCURRENCY a la vez.
      if (this.running < this.d.config.DISPATCH_CONCURRENCY) this.running++;
      else await new Promise<void>((r) => this.waiting[priority].push(r));
      try {
        await work();
      } catch (err) {
        this.d.log.error({ err, label }, 'background work failed');
      } finally {
        const next = this.waiting.urgent.shift() ?? this.waiting.normal.shift();
        if (next) next();
        else this.running--;
      }
    })();
    this.trackInflight(task);
  }

  private trackInflight(task: Promise<unknown>) {
    const p = task.finally(() => this.inflight.delete(p));
    this.inflight.add(p);
  }

  /** Trabajo sin límite de concurrencia pero con tiempo máximo; se registra para el apagado ordenado. */
  private detached(work: () => Promise<unknown>, label: string) {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${PROVIDER_CALL_TIMEOUT_MS} ms`)), PROVIDER_CALL_TIMEOUT_MS);
    });
    this.trackInflight(
      Promise.race([work(), timeout])
        .catch((err) => this.d.log.warn({ err, label }, 'detached work failed'))
        .finally(() => clearTimeout(timer)),
    );
  }

  /** Espera a que termine todo el trabajo en segundo plano en curso. */
  async idle(): Promise<void> {
    while (this.inflight.size) await Promise.all([...this.inflight]);
  }

  /**
   * Ejecuta `fn` en una transacción. Las notificaciones y tareas de seguimiento solo corren
   * si la transacción confirma. Si PostgreSQL aborta por deadlock (40P01) o serialización (40001),
   * se reintenta: dos reclamos que se cruzan pueden bloquear filas en orden inverso. También se
   * reintenta si dos despachos le ofrecen una llamada al mismo agente a la vez (índice
   * one_pending_offer_per_agent).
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
        const { code, constraint } = err as { code?: string; constraint?: string };
        // 23505 en one_pending_offer_per_agent: otro despacho le ofreció una llamada al mismo
        // agente al mismo tiempo. En el reintento ese agente ya no figura como libre.
        const retryable = code === '40P01' || code === '40001'
          || (code === '23505' && constraint === 'one_pending_offer_per_agent');
        if (retryable && attempt < 5) {
          this.txRetries++;
          await new Promise((r) => setTimeout(r, Math.random() * 10 * attempt));
          continue;
        }
        throw err;
      }
    }
    for (const n of ctx.notifications) this.d.bus.emit(n.name, n.payload as never);
    // La distribución se encola antes de esperar las tareas del llamador: si el puente con el
    // proveedor tarda o se cuelga, los agentes que perdieron igual reciben la siguiente llamada.
    for (const { work, label, priority } of ctx.spawned) this.background(work, label, priority);
    for (const { work, label } of ctx.detached) this.detached(work, label);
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

  /**
   * El sistema cerró la llamada por su cuenta (timbre o cola vencidos, puente fallido o vencido):
   * hay que pedirle al proveedor que cuelgue, o el prospecto se queda en la línea sin nadie.
   * Corre tras el COMMIT, fuera de los turnos de distribución y con tiempo máximo:
   * un proveedor lento o caído no frena el barrido ni el despacho.
   */
  private hangupProspect(c: TxContext, call: CallRow) {
    c.detach(() => this.d.provider().hangup(call), `hangup:${call.id}`);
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
      c.spawn(() => this.drainForAgent(agentId), `drain:${agentId}`);
    }
  }

  // ---------------------------------------------------------------- webhooks

  /**
   * Punto de entrada de todos los eventos del proveedor.
   * Idempotente: el mismo evento (o la misma llamada) nunca se procesa dos veces.
   */
  async ingest(event: ProviderEvent): Promise<IngestResult> {
    if (await this.d.dedup.hasMark(event.provider, event.eventId)) {
      const { rowCount } = await this.d.db.query(
        'SELECT 1 FROM webhook_events WHERE provider = $1 AND event_id = $2',
        [event.provider, event.eventId],
      );
      if (rowCount) return { status: 'duplicate', callId: null };
    }

    return this.run(async (c) => {
      // Un evento de una llamada que todavía no existe (el proveedor lo entregó antes que
      // call.incoming) no se registra: así su reintento se procesa en vez de tomarse por duplicado.
      let callId: string | undefined;
      if (event.type !== 'call.incoming') {
        const { rows } = await c.tx.query<{ id: string }>(
          'SELECT id FROM calls WHERE provider = $1 AND provider_call_id = $2',
          [event.provider, event.providerCallId],
        );
        callId = rows[0]?.id;
        if (!callId) return { status: 'unknown_call' } as const;
      }

      const { rowCount } = await c.tx.query(
        'INSERT INTO webhook_events (provider, event_id, type) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [event.provider, event.eventId, event.type],
      );
      if (!rowCount) return { status: 'duplicate', callId: callId ?? null } as const;
      c.then(() => this.d.dedup.markConfirmed(event.provider, event.eventId));

      if (event.type === 'call.incoming') return this.onIncoming(c, event);
      callId = callId!;

      if (event.type === 'call.hangup') await this.onProspectHangup(c, callId);
      else if (event.type === 'call.bridged') await this.onBridged(c, callId);
      else await this.onBridgeFailed(c, callId, event.reason ?? 'bridge_failed');
      return { status: 'processed', callId } as const;
    });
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
    // El webhook responde apenas la llamada queda guardada; el despacho corre aparte.
    // Si el proceso muere antes de despachar, sweep() recupera las llamadas que quedaron en 'received'.
    c.spawn(() => this.dispatch(call.id), `dispatch:${call.id}`, 'normal');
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
    // Falló la pierna del agente, pero el prospecto sigue en la línea.
    this.hangupProspect(c, call);
    if (call.winner_agent_id) await this.releaseAgent(c, call.winner_agent_id);
  }

  // ---------------------------------------------------------------- distribución

  /**
   * Hace sonar la llamada en agentes libres. Reglas (ver docs/DESIGN.md, "Distribución"):
   *
   * - Una oferta a la vez por agente: un agente que está sonando con otra llamada no está libre.
   * - Fan-out adaptativo: con poca carga suena en todos los agentes libres; si hay más llamadas
   *   esperando que agentes libres, los agentes se reparten entre las llamadas.
   * - Orden de llegada: una llamada nueva no adelanta a las que ya esperan en cola.
   * - Mientras el prospecto siga en línea la llamada no se descarta: si nadie tiene la oferta
   *   pendiente, vuelve a la cola. Solo se cierra por tiempo (sweep) o porque cuelga.
   * - A quien rechazó la llamada no se le vuelve a ofrecer. A quien la perdió por estar ocupado,
   *   desconectarse o por expiración, sí.
   */
  async dispatch(callId: string): Promise<void> {
    await this.run(async (c) => {
      const { rows } = await c.tx.query<CallRow>('SELECT * FROM calls WHERE id = $1 FOR UPDATE', [callId]);
      const call = rows[0];
      if (!call || !['received', 'queued', 'ringing'].includes(call.status)) return;

      if (call.status === 'ringing') {
        const pending = await c.tx.query("SELECT 1 FROM call_offers WHERE call_id = $1 AND status = 'offered' LIMIT 1", [call.id]);
        if (pending.rowCount) return; // sigue sonando en otros agentes
      }

      // Orden de llegada: no hace falta una regla explícita aquí. Una llamada solo queda en cola
      // cuando no hay agentes libres para su perfil, y cada agente que se libera recibe la más
      // antigua (drainForAgent ordena por received_at). Una regla FIFO en este punto obligaba a
      // cada llamada nueva a bloquear la más antigua de la cola: con 500 webhooks simultáneos,
      // todos peleaban por la misma fila (p50 de respuesta del webhook: 9,8 s).

      // 1) Candidatos libres, sin bloquear: disponibles, del perfil, sin otra oferta pendiente
      //    (una a la vez) y que no rechazaron esta llamada. Luego, solo los conectados.
      const free = await c.tx.query<{ id: string }>(
        `SELECT a.id FROM agents a
          WHERE a.status = 'available' AND $1 = ANY(a.campaigns) AND $2 = ANY(a.products)
            AND NOT EXISTS (SELECT 1 FROM call_offers o WHERE o.agent_id = a.id AND o.status = 'offered')
            AND NOT EXISTS (SELECT 1 FROM call_offers o
                             WHERE o.call_id = $3 AND o.agent_id = a.id AND o.status IN ('rejected', 'accepted'))`,
        [call.campaign, call.product, call.id],
      );
      const online = await this.d.presence.filterOnline(free.rows.map((r) => r.id));
      if (!online.length) {
        await this.enqueue(c, call, call.status === 'received' ? 'no_eligible_agents' : 'no_pending_offers');
        return;
      }

      // 2) Fan-out adaptativo: cuántos agentes le tocan a esta llamada.
      const waiting = await c.tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM calls WHERE status IN ('received', 'queued') AND campaign = $1 AND product = $2`,
        [call.campaign, call.product],
      );
      const competing = Math.max(1, waiting.rows[0]!.n + (call.status === 'ringing' ? 1 : 0));
      const fanout = Math.max(1, Math.floor(online.length / competing));

      // 3) Se bloquean solo los agentes que se van a usar. SKIP LOCKED: si otro despacho simultáneo
      //    está tomando a un agente, este lo salta en vez de esperarlo, así dos llamadas no eligen
      //    al mismo agente libre. (Bloquear a todos los candidatos dejaba a los demás despachos sin
      //    agentes visibles: con 500 agentes libres, las llamadas tardaban 5 s en sonar.)
      const locked = await c.tx.query<{ id: string }>(
        `SELECT a.id FROM agents a
          WHERE a.id = ANY($1::uuid[]) AND a.status = 'available'
            AND NOT EXISTS (SELECT 1 FROM call_offers o WHERE o.agent_id = a.id AND o.status = 'offered')
          ORDER BY a.status_changed_at
          LIMIT $2
          FOR NO KEY UPDATE OF a SKIP LOCKED`,
        [online, fanout],
      );
      const chosen = locked.rows.map((r) => r.id);
      if (!chosen.length) {
        await this.enqueue(c, call, call.status === 'received' ? 'no_eligible_agents' : 'no_pending_offers');
        return;
      }

      const inserted = await c.tx.query<{ agent_id: string }>(
        `INSERT INTO call_offers (call_id, agent_id) SELECT $1, unnest($2::uuid[])
         ON CONFLICT (call_id, agent_id) DO UPDATE
           SET status = 'offered', offered_at = clock_timestamp(), delivered_at = NULL, responded_at = NULL
           WHERE call_offers.status IN ('cancelled', 'lost', 'expired')
         RETURNING agent_id`,
        [call.id, chosen],
      );
      const offered = inserted.rows.map((r) => r.agent_id);
      if (!offered.length) {
        await this.enqueue(c, call, 'no_pending_offers');
        return;
      }

      let current = call;
      if (call.status !== 'ringing') {
        const r = await c.tx.query<CallRow>(
          `UPDATE calls SET status = 'ringing', ringing_at = COALESCE(ringing_at, clock_timestamp()), queue_deadline = NULL,
                  ring_deadline = clock_timestamp() + make_interval(secs => $2::float8 / 1000)
            WHERE id = $1 RETURNING *`,
          [call.id, this.d.config.RING_TIMEOUT_MS],
        );
        current = r.rows[0]!;
        await this.logEvent(c, call.id, null, 'call.ringing', { agents: offered.length, freeAgents: online.length, competing });
      }
      await this.logOfferEvents(c, call.id, offered, 'offer.sent');
      c.notify('call.updated', { call: current });
      c.notify('offer.created', { call: current, agentIds: offered });
    });
  }

  private async enqueue(c: TxContext, call: CallRow, reason: string) {
    if (call.status === 'queued') return;
    const { rows } = await c.tx.query<CallRow>(
      `UPDATE calls SET status = 'queued', ring_deadline = NULL,
              queued_at = COALESCE(queued_at, clock_timestamp()),
              queue_deadline = COALESCE(queued_at, clock_timestamp()) + make_interval(secs => $2::float8 / 1000)
        WHERE id = $1 RETURNING *`,
      [call.id, this.d.config.QUEUE_TIMEOUT_MS],
    );
    await this.logEvent(c, call.id, null, 'call.queued', { reason });
    c.notify('call.updated', { call: rows[0]! });
  }

  /** Un solo INSERT para todos los eventos de oferta (evita una ida y vuelta por agente). */
  private async logOfferEvents(c: TxContext, callId: string, agentIds: string[], type: string) {
    const { rows } = await c.tx.query<{ agent_id: string; at: Date }>(
      `INSERT INTO call_events (call_id, agent_id, type) SELECT $1, unnest($2::uuid[]), $3 RETURNING agent_id, at`,
      [callId, agentIds, type],
    );
    for (const r of rows) c.notify('event.logged', { callId, agentId: r.agent_id, type, payload: {}, at: r.at.toISOString() });
  }

  /** Retira las ofertas pendientes de una llamada; los agentes quedan libres para otras llamadas. */
  private async withdrawOffers(c: TxContext, callId: string, status: 'cancelled' | 'expired') {
    const { rows } = await c.tx.query<{ agent_id: string }>(
      `UPDATE call_offers SET status = $2 WHERE call_id = $1 AND status = 'offered' RETURNING agent_id`,
      [callId, status],
    );
    if (!rows.length) return;
    const agentIds = rows.map((r) => r.agent_id);
    c.notify('offer.withdrawn', { callId, agentIds, reason: status });
    for (const id of agentIds) c.spawn(() => this.drainForAgent(id), `drain:${id}`);
  }

  /** Un agente quedó libre: le ofrece la llamada en cola más antigua de su perfil. */
  async drainForAgent(agentId: string): Promise<void> {
    if (!(await this.d.presence.count(agentId))) return;
    const { rows } = await this.d.db.query<{ id: string }>(
      `SELECT c.id FROM calls c JOIN agents a ON a.id = $1
        WHERE a.status = 'available' AND c.status = 'queued'
          AND c.campaign = ANY(a.campaigns) AND c.product = ANY(a.products)
          AND NOT EXISTS (SELECT 1 FROM call_offers o WHERE o.agent_id = a.id AND o.status = 'offered')
          AND NOT EXISTS (SELECT 1 FROM call_offers o
                           WHERE o.call_id = c.id AND o.agent_id = a.id AND o.status IN ('rejected', 'accepted'))
        ORDER BY c.received_at
        LIMIT 10`,
      [agentId],
    );
    for (const { id } of rows) {
      await this.dispatch(id);
      const busy = await this.d.db.query(
        "SELECT 1 FROM call_offers WHERE agent_id = $1 AND status = 'offered' LIMIT 1", [agentId]);
      if (busy.rowCount) return;
    }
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
        const agent = agentRes.rows[0];
        // Primero el puente con el proveedor: es lo que espera el prospecto.
        c.then(async () => {
          await this.d.provider().bridge(call, { id: agent.id, name: agent.name });
        });
        if (losers.length) {
          c.notify('offer.withdrawn', { callId, agentIds: losers, reason: 'taken' });
          // Los que perdieron quedan libres: reciben la siguiente llamada en cola.
          for (const id of losers) c.spawn(() => this.drainForAgent(id), `drain:${id}`);
        }
        for (const { call_id } of others.rows) {
          c.notify('offer.withdrawn', { callId: call_id, agentIds: [agentId], reason: 'agent_busy' });
          c.spawn(() => this.dispatch(call_id), `dispatch:${call_id}`);
        }
        return { ok: true as const, call };
      });
      return result;
    } catch (err) {
      let reason: ClaimFailure;
      if (err instanceof ClaimRejected) reason = err.reason;
      else if ((err as { code?: string; constraint?: string }).code === '23505'
        && (err as { constraint?: string }).constraint === 'one_active_call_per_agent') {
        // Red de seguridad: el mismo agente reclamó dos llamadas a la vez y la base de datos
        // impidió que tuviera dos activas. No es un error del sistema: el agente ya no está disponible.
        reason = 'agent_not_available';
      } else throw err;
      await this.run(async (c) => {
        await this.logEvent(c, callId, agentId, 'claim.lost', { reason });
        c.notify('claim.result', { callId, agentId, ok: false, reason });
      }).catch((e) => this.d.log.warn({ err: e }, 'could not log claim.lost'));
      return { ok: false, reason };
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
      c.spawn(() => this.dispatch(callId), `dispatch:${callId}`);
      c.spawn(() => this.drainForAgent(agentId), `drain:${agentId}`);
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
      // Primero se bloquea al agente: si hay un reclamo suyo a medio confirmar, se espera a que
      // termine y la comprobación de abajo ya ve su llamada. Sin el bloqueo, el agente podía quedar
      // offline (o disponible) con una llamada asignada.
      if (!(await this.lockAgent(c, agentId))) return { ok: false as const, reason: 'agent_not_found' };
      const active = await c.tx.query(
        "SELECT 1 FROM calls WHERE winner_agent_id = $1 AND status IN ('assigned', 'connected')", [agentId]);
      if (active.rowCount) return { ok: false as const, reason: 'agent_on_call' };
      const { rows } = await c.tx.query<AgentRow>(
        `UPDATE agents SET status = $2, status_changed_at = clock_timestamp() WHERE id = $1 RETURNING ${AGENT_COLUMNS}`,
        [agentId, status],
      );
      const agent = rows[0]!;
      await this.logEvent(c, null, agentId, 'agent.status', { status });
      c.notify('agent.updated', { agent });
      if (status === 'available') c.spawn(() => this.drainForAgent(agentId), `drain:${agentId}`);
      else await this.dropPendingOffers(c, agentId, 'cancelled');
      return { ok: true as const, agent };
    });
  }

  /** Bloquea la fila del agente hasta el fin de la transacción. Devuelve false si no existe. */
  private async lockAgent(c: TxContext, agentId: string): Promise<boolean> {
    // NO KEY UPDATE basta para serializar contra el UPDATE de claim y no choca con el KEY SHARE
    // que toma la llave foránea calls.winner_agent_id.
    const { rowCount } = await c.tx.query('SELECT 1 FROM agents WHERE id = $1 FOR NO KEY UPDATE', [agentId]);
    return !!rowCount;
  }

  private async dropPendingOffers(c: TxContext, agentId: string, status: 'cancelled' | 'lost') {
    const { rows } = await c.tx.query<{ call_id: string }>(
      `UPDATE call_offers SET status = $2 WHERE agent_id = $1 AND status = 'offered' RETURNING call_id`,
      [agentId, status],
    );
    for (const { call_id } of rows) {
      await this.logEvent(c, call_id, agentId, status === 'lost' ? 'offer.lost' : 'offer.cancelled');
      c.notify('offer.withdrawn', { callId: call_id, agentIds: [agentId], reason: 'cancelled' });
      c.spawn(() => this.dispatch(call_id), `dispatch:${call_id}`);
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
      // Igual que en setAgentStatus: el bloqueo previo hace que el NOT EXISTS vea un reclamo recién confirmado.
      if (!(await this.lockAgent(c, agentId))) return;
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
    // Recuperación: llamadas guardadas cuyo despacho no ocurrió (por ejemplo, el proceso se reinició).
    const orphans = await this.d.db.query<{ id: string }>(
      `SELECT id FROM calls WHERE status = 'received' AND received_at < clock_timestamp() - interval '2 seconds'
        ORDER BY received_at LIMIT 50`,
    );
    for (const { id } of orphans.rows) await this.dispatch(id);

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
        this.hangupProspect(c, call);
        closed++;
      }
      const queued = await c.tx.query<CallRow>(
        `UPDATE calls SET status = 'no_agents', ended_at = clock_timestamp(), end_reason = 'queue_timeout', queue_deadline = NULL
          WHERE status = 'queued' AND queue_deadline <= clock_timestamp() RETURNING *`,
      );
      for (const call of queued.rows) {
        await this.logEvent(c, call.id, null, 'call.no_agents', { reason: 'queue_timeout' });
        c.notify('call.updated', { call });
        this.hangupProspect(c, call);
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
        this.hangupProspect(c, call);
        if (call.winner_agent_id) await this.releaseAgent(c, call.winner_agent_id);
        closed++;
      }
      return closed;
    });
  }
}
