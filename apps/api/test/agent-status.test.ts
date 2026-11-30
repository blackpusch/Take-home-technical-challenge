/** Cambios de estado del agente que se cruzan con un reclamo en curso. */
import { afterEach, describe, expect, it } from 'vitest';
import {
  createAgent, getAgentStatus, incomingCall, startApp, stopApp, waitForLockWait, waitForOffer, waitUntil, type TestContext,
} from './helpers.js';

describe('estado del agente frente a un reclamo simultáneo', () => {
  let ctx: TestContext | undefined;
  afterEach(async () => {
    await stopApp(ctx);
    ctx = undefined;
  });

  /**
   * Abre una transacción que hace lo mismo que Engine.claim (llamada asignada y agente ocupado)
   * pero sin confirmar, para que el cambio de estado llegue justo en medio del reclamo.
   */
  async function claimInFlight(c: TestContext, callId: string, agentId: string) {
    const client = await c.app.db.connect();
    await client.query('BEGIN');
    await client.query(
      `UPDATE calls SET status = 'assigned', winner_agent_id = $2, assigned_at = clock_timestamp(), ring_deadline = NULL
        WHERE id = $1`, [callId, agentId]);
    await client.query(`UPDATE call_offers SET status = 'accepted' WHERE call_id = $1 AND agent_id = $2`, [callId, agentId]);
    await client.query(`UPDATE agents SET status = 'busy', status_changed_at = clock_timestamp() WHERE id = $1`, [agentId]);
    return {
      commit: async () => {
        await client.query('COMMIT');
        client.release();
      },
    };
  }

  for (const target of ['offline', 'available'] as const) {
    it(`pasar a ${target} mientras se confirma un reclamo responde agent_on_call y el agente queda ocupado`, async () => {
      ctx = await startApp();
      const ana = await createAgent(ctx, 'Ana');
      const { callId } = await incomingCall(ctx);
      await waitForOffer(ana, callId);

      const claim = await claimInFlight(ctx, callId, ana.id);
      let change: ReturnType<typeof ctx.app.engine.setAgentStatus> | undefined;
      try {
        change = ctx.app.engine.setAgentStatus(ana.id, target);
        // Confirmamos el reclamo solo cuando el cambio de estado ya está esperando el lock del agente.
        await waitForLockWait(ctx, 'agents');
      } finally {
        await claim.commit();
      }

      const res = await change;
      expect(res).toEqual({ ok: false, reason: 'agent_on_call' });
      expect(await getAgentStatus(ctx, ana.id)).toBe('busy');
    });
  }

  it('si vence el período de gracia mientras se confirma un reclamo, el agente no queda offline', async () => {
    // Gracia larga: el vencimiento lo provoca la prueba, no el temporizador del gateway.
    ctx = await startApp({ AGENT_GRACE_MS: 60_000 });
    const ana = await createAgent(ctx, 'Ana');
    const { callId } = await incomingCall(ctx);
    await waitForOffer(ana, callId);
    ana.socket.disconnect();
    await waitUntil(async () => (await ctx!.app.db.query(
      "SELECT 1 FROM call_events WHERE agent_id = $1 AND type = 'agent.disconnected'", [ana.id])).rowCount, 2_000, 'disconnect');
    // Restauramos la oferta: el reclamo se confirma justo cuando vence la gracia.
    await ctx.app.db.query(`UPDATE call_offers SET status = 'offered' WHERE call_id = $1`, [callId]);

    const claim = await claimInFlight(ctx, callId, ana.id);
    let grace: Promise<void> | undefined;
    try {
      grace = ctx.app.engine.agentGraceExpired(ana.id);
      await waitForLockWait(ctx, 'agents');
    } finally {
      await claim.commit();
    }
    await grace;
    expect(await getAgentStatus(ctx, ana.id)).toBe('busy');
  });
});
