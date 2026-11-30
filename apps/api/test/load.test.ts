/**
 * Escenario 2 (versión corta para la suite): muchas llamadas a la vez y agentes que compiten.
 * La simulación completa de 500 llamadas está en scripts/load-test.ts.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgent, incomingEvent, postWebhook, startApp, stopApp, waitUntil, type TestAgent, type TestContext } from './helpers.js';

describe('alta concurrencia', () => {
  let ctx: TestContext;
  let agents: TestAgent[];

  beforeAll(async () => {
    ctx = await startApp({ QUEUE_TIMEOUT_MS: 15_000 });
    agents = await Promise.all(Array.from({ length: 20 }, (_, i) => createAgent(ctx, `Agente ${i}`)));
    // Cada agente se comporta como una persona: intenta tomar una llamada a la vez y cuelga
    // poco después de conectar. El aviso de "ganaste" llega por push (call.updated), no solo por el ack.
    for (const a of agents) {
      let busy = false;
      const pending = new Set<string>();
      const tryNext = async () => {
        if (busy) return;
        const callId = pending.values().next().value as string | undefined;
        if (!callId) return;
        busy = true;
        pending.delete(callId);
        await new Promise((r) => setTimeout(r, Math.random() * 20));
        const res = await a.claim(callId).catch(() => ({ ok: false }));
        if (!res.ok) {
          busy = false;
          void tryNext();
        }
      };
      a.socket.on('call.offer', ({ callId }: { callId: string }) => {
        pending.add(callId);
        void tryNext();
      });
      a.socket.on('call.withdrawn', ({ callId }: { callId: string }) => pending.delete(callId));
      a.socket.on('call.updated', (call: { callId: string; status: string }) => {
        if (call.status === 'connected') setTimeout(() => void a.hangup(call.callId).catch(() => undefined), 20 + Math.random() * 30);
        if (['completed', 'abandoned', 'failed'].includes(call.status)) {
          busy = false;
          void tryNext();
        }
      });
    }
  });
  afterAll(() => stopApp(ctx));

  it('100 webhooks simultáneos: todas las llamadas se atienden y ninguna se asigna dos veces', async () => {
    const bodies = Array.from({ length: 100 }, () => {
      const { provider: _p, ...e } = incomingEvent();
      return e;
    });
    const responses = await Promise.all(bodies.map((b) => postWebhook(ctx, b)));
    expect(responses.every((r) => r.status === 200)).toBe(true);

    await waitUntil(async () => {
      const { rows } = await ctx.app.db.query("SELECT count(*)::int AS n FROM calls WHERE status = 'completed'");
      return rows[0].n === 100;
    }, 30_000, 'all calls completed');

    const dupWinners = await ctx.app.db.query(
      "SELECT call_id FROM call_offers WHERE status = 'accepted' GROUP BY call_id HAVING count(*) > 1");
    expect(dupWinners.rowCount).toBe(0);
    const consistent = await ctx.app.db.query(
      `SELECT count(*)::int AS n FROM calls c
        WHERE c.winner_agent_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM call_offers o WHERE o.call_id = c.id AND o.agent_id = c.winner_agent_id AND o.status = 'accepted')`);
    expect(consistent.rows[0].n).toBe(0);
    const { rows } = await ctx.app.db.query("SELECT count(*)::int AS n FROM agents WHERE status <> 'available'");
    expect(rows[0].n).toBe(0);
  });
});
