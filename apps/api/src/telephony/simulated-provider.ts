import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { CallRow, ProviderEvent } from '../domain/types.js';
import type { TelephonyProvider } from './provider.js';

export const SIGNATURE_HEADER = 'x-ecomfy-signature';

export function signPayload(secret: string, rawBody: string): string {
  return 'sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex');
}

const incoming = z.object({
  type: z.literal('call.incoming'),
  eventId: z.string().min(1).max(200),
  providerCallId: z.string().min(1).max(200),
  from: z.string().min(3).max(32),
  campaign: z.string().min(1).max(100),
  product: z.string().min(1).max(100),
  occurredAt: z.string().datetime().optional(),
});
const simple = z.object({
  type: z.enum(['call.hangup', 'call.bridged', 'call.bridge_failed']),
  eventId: z.string().min(1).max(200),
  providerCallId: z.string().min(1).max(200),
  reason: z.string().max(200).optional(),
  occurredAt: z.string().datetime().optional(),
});
const webhookSchema = z.union([incoming, simple]);

interface Options {
  secret: string;
  bridgeMinMs: number;
  bridgeMaxMs: number;
  bridgeFailureRate: number;
  /** Cómo "envía" el simulador sus webhooks de vuelta: en el MVP, directo al motor. */
  deliver: (event: ProviderEvent) => Promise<unknown>;
  random?: () => number;
}

/**
 * Proveedor simulado. Se comporta como un proveedor real en lo que importa al motor:
 * webhooks firmados con HMAC y un puente asíncrono con latencia variable que puede fallar.
 */
export class SimulatedProvider implements TelephonyProvider {
  readonly name = 'simulator';
  private timers = new Set<NodeJS.Timeout>();
  private random: () => number;

  constructor(private opts: Options) {
    this.random = opts.random ?? Math.random;
  }

  verifySignature(rawBody: string, headers: Record<string, string | string[] | undefined>): boolean {
    const received = headers[SIGNATURE_HEADER];
    if (typeof received !== 'string') return false;
    const expected = signPayload(this.opts.secret, rawBody);
    const a = Buffer.from(received);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  parseWebhook(body: unknown): ProviderEvent {
    return { ...webhookSchema.parse(body), provider: this.name } as ProviderEvent;
  }

  async bridge(call: CallRow): Promise<void> {
    const { bridgeMinMs, bridgeMaxMs, bridgeFailureRate } = this.opts;
    const delay = bridgeMinMs + Math.round(this.random() * Math.max(0, bridgeMaxMs - bridgeMinMs));
    const fails = this.random() < bridgeFailureRate;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      const base = { provider: this.name, providerCallId: call.provider_call_id, occurredAt: new Date().toISOString() };
      const event: ProviderEvent = fails
        ? { ...base, type: 'call.bridge_failed', eventId: `sim-bridge-failed-${call.provider_call_id}`, reason: 'agent_leg_failed' }
        : { ...base, type: 'call.bridged', eventId: `sim-bridged-${call.provider_call_id}` };
      void this.opts.deliver(event).catch(() => undefined);
    }, delay);
    this.timers.add(timer);
  }

  async hangup(): Promise<void> {
    // En el simulador no hay pierna real que colgar.
  }

  stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }
}
