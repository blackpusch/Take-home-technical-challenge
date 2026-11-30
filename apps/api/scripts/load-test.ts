/**
 * Simulación de alta concurrencia (escenario 2).
 *
 * Requiere el backend corriendo (npm run dev). Crea N agentes simulados conectados por
 * WebSocket, dispara M webhooks firmados a la vez y mide cada tramo del recorrido.
 *
 *   npm run load-test -- --calls 500 --agents 100
 *
 * Cada agente simulado se comporta como una persona: atiende una llamada a la vez, tiene
 * latencia de red propia, tarda en reaccionar y cuelga después de conversar unos segundos.
 */
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { io, type Socket } from 'socket.io-client';
import { signPayload, SIGNATURE_HEADER } from '../src/telephony/simulated-provider.js';

const { values: args } = parseArgs({
  options: {
    url: { type: 'string', default: process.env.API_URL ?? 'http://localhost:3000' },
    calls: { type: 'string', default: '500' },
    agents: { type: 'string', default: '100' },
    'think-min': { type: 'string', default: '200' },
    'think-max': { type: 'string', default: '1200' },
    'net-min': { type: 'string', default: '10' },
    'net-max': { type: 'string', default: '150' },
    hold: { type: 'string', default: '2000' },
    'reject-rate': { type: 'string', default: '0.05' },
    timeout: { type: 'string', default: '120000' },
  },
});

const URL = args.url!;
const CALLS = Number(args.calls);
const AGENTS = Number(args.agents);
const ADMIN = process.env.ADMIN_API_KEY ?? 'dev-admin-key-change-me';
const SECRET = process.env.WEBHOOK_SECRET ?? 'dev-webhook-secret-change-me';
const RUN = `load-${Date.now()}`;
const rand = (min: number, max: number) => min + Math.random() * (max - min);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const pct = (values: number[], p: number) => {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!);
};
const summary = (values: number[]) => ({
  n: values.length, p50: pct(values, 50), p95: pct(values, 95), p99: pct(values, 99),
  max: values.length ? Math.round(Math.max(...values)) : null,
});

async function admin(path: string, init: RequestInit = {}) {
  const res = await fetch(`${URL}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', 'x-api-key': ADMIN, ...(init.headers ?? {}) },
  });
  if (!res.ok) throw new Error(`${init.method ?? 'GET'} ${path} -> ${res.status} ${await res.text()}`);
  return res.json();
}

interface SimAgent { id: string; socket: Socket; wins: number; claimsLost: number }

async function spawnAgent(i: number): Promise<SimAgent> {
  const { agent, token } = await admin('/api/agents', {
    method: 'POST',
    body: JSON.stringify({ name: `${RUN}-agent-${i}`, campaigns: [RUN], products: ['seguro-vida'] }),
  });
  const net = rand(Number(args['net-min']), Number(args['net-max']));
  const socket = io(URL, { auth: { role: 'agent', token }, transports: ['websocket'], forceNew: true, reconnection: false });
  const sim: SimAgent = { id: agent.id, socket, wins: 0, claimsLost: 0 };
  const pending = new Set<string>();
  let busy = false;

  const tryNext = async () => {
    if (busy) return;
    const callId = pending.values().next().value as string | undefined;
    if (!callId) return;
    busy = true;
    pending.delete(callId);
    await sleep(rand(Number(args['think-min']), Number(args['think-max'])));
    if (Math.random() < Number(args['reject-rate'])) {
      await socket.timeout(10_000).emitWithAck('call.reject', { callId }).catch(() => undefined);
      busy = false;
      return void tryNext();
    }
    await sleep(net); // la petición viaja por la red del agente
    const res = await socket.timeout(10_000).emitWithAck('call.claim', { callId }).catch(() => ({ ok: false }));
    if (res.ok) sim.wins++;
    else {
      sim.claimsLost++;
      busy = false;
      void tryNext();
    }
  };

  socket.on('call.offer', async ({ callId }: { callId: string }) => {
    await sleep(net); // la notificación tarda en llegar al navegador del agente
    socket.emit('offer.delivered', { callId });
    pending.add(callId);
    void tryNext();
  });
  socket.on('call.withdrawn', ({ callId }: { callId: string }) => pending.delete(callId));
  socket.on('call.updated', async (call: { callId: string; status: string }) => {
    if (call.status === 'connected') {
      await sleep(Number(args.hold));
      await socket.timeout(10_000).emitWithAck('call.hangup', { callId: call.callId }).catch(() => undefined);
    }
    if (['completed', 'abandoned', 'failed'].includes(call.status)) {
      busy = false;
      void tryNext();
    }
  });

  await new Promise<void>((resolve, reject) => {
    socket.once('agent.sync', () => resolve());
    socket.once('connect_error', reject);
  });
  const ok = await socket.timeout(10_000).emitWithAck('agent.status', { status: 'available' });
  if (!ok.ok) throw new Error(`agent ${i} could not become available`);
  return sim;
}

async function main() {
  console.log(`\nSimulación ${RUN}: ${CALLS} llamadas concurrentes, ${AGENTS} agentes, contra ${URL}\n`);
  const health = await fetch(`${URL}/health`).then((r) => r.json()).catch(() => null);
  if (!health?.db || !health?.redis) throw new Error('El backend no responde en /health. ¿Está corriendo `npm run dev`?');

  const agents: SimAgent[] = [];
  for (let i = 0; i < AGENTS; i += 25) {
    agents.push(...(await Promise.all(Array.from({ length: Math.min(25, AGENTS - i) }, (_, k) => spawnAgent(i + k)))));
  }
  console.log(`${agents.length} agentes conectados y disponibles.`);

  // Todas las llamadas entran a la vez, como webhooks firmados del proveedor.
  const webhookMs: number[] = [];
  const started = Date.now();
  const responses = await Promise.all(Array.from({ length: CALLS }, async () => {
    const body = JSON.stringify({
      type: 'call.incoming', eventId: `evt-${randomUUID()}`, providerCallId: `SIM-${randomUUID()}`,
      from: '+1305555' + String(Math.floor(rand(1000, 9999))), campaign: RUN, product: 'seguro-vida',
      occurredAt: new Date().toISOString(),
    });
    const t0 = performance.now();
    const res = await fetch(`${URL}/webhooks/simulator`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [SIGNATURE_HEADER]: signPayload(SECRET, body) },
      body,
    });
    webhookMs.push(performance.now() - t0);
    return res.status;
  }));
  const burstMs = Date.now() - started;
  const accepted = responses.filter((s) => s === 200).length;
  console.log(`${accepted}/${CALLS} webhooks aceptados en ${burstMs} ms.`);

  const terminal = ['completed', 'no_answer', 'no_agents', 'abandoned', 'failed'];
  let calls: any[] = [];
  const deadline = Date.now() + Number(args.timeout);
  while (Date.now() < deadline) {
    calls = await admin(`/api/calls?limit=${CALLS}&campaign=${RUN}`);
    const done = calls.filter((c) => terminal.includes(c.status)).length;
    process.stdout.write(`\r  terminadas: ${done}/${CALLS}   `);
    if (done === CALLS) break;
    await sleep(500);
  }
  const totalMs = Date.now() - started;
  console.log('\n');

  const ms = (a?: string, b?: string) => (a && b ? new Date(b).getTime() - new Date(a).getTime() : null);
  const toRinging = calls.map((c) => ms(c.received_at, c.ringing_at)).filter((v): v is number => v !== null);
  const outcomes = calls.reduce<Record<string, number>>((acc, c) => ((acc[c.status] = (acc[c.status] ?? 0) + 1), acc), {});
  const metrics = await admin('/api/metrics?window=60');
  const integrity = await admin('/api/integrity');

  const report = {
    run: RUN,
    params: { calls: CALLS, agents: AGENTS, think: [args['think-min'], args['think-max']], net: [args['net-min'], args['net-max']], holdMs: args.hold, rejectRate: args['reject-rate'] },
    webhooksAccepted: accepted,
    burstMs,
    totalMs,
    throughputCallsPerSec: Number((CALLS / (totalMs / 1000)).toFixed(1)),
    webhookResponseMs: summary(webhookMs),
    receivedToRingingMs: summary(toRinging),
    timeToAssignMs: summary(calls.map((c) => c.time_to_assign_ms).filter((v) => v !== null)),
    providerConnectMs: summary(calls.map((c) => c.provider_connect_ms).filter((v) => v !== null)),
    notificationDeliveryMs: { p50: metrics.timings.p50DeliveryMs, p95: metrics.timings.p95DeliveryMs },
    outcomes,
    lostRaces: agents.reduce((a, x) => a + x.claimsLost, 0),
    txRetries: metrics.health.txRetries,
    integrity,
  };
  console.log(JSON.stringify(report, null, 2));
  console.log(integrity.ok ? '\nInvariantes OK: ninguna llamada con dos ganadores.' : '\nFALLA DE INTEGRIDAD');

  for (const a of agents) a.socket.disconnect();
  process.exit(integrity.ok && accepted === CALLS ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
