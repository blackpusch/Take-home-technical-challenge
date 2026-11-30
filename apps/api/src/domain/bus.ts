import { EventEmitter } from 'node:events';
import type { AgentRow, CallRow, ClaimFailure } from './types.js';

/**
 * Notificaciones que el motor publica después de confirmar cada transacción.
 * El gateway de WebSocket las traduce a mensajes para agentes y para el panel.
 * El motor no sabe nada de sockets: así se puede probar sin red y cambiar el transporte.
 */
export interface BusEvents {
  'call.updated': { call: CallRow };
  'offer.created': { call: CallRow; agentIds: string[] };
  'offer.withdrawn': { callId: string; agentIds: string[]; reason: 'taken' | 'cancelled' | 'expired' | 'agent_busy' };
  'claim.result': { callId: string; agentId: string; ok: boolean; reason?: ClaimFailure };
  'agent.updated': { agent: AgentRow };
  'agent.token_rotated': { agentId: string };
  'event.logged': { callId: string | null; agentId: string | null; type: string; payload: Record<string, unknown>; at: string };
}

export class Bus {
  private emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(100);
  }

  emit<K extends keyof BusEvents>(name: K, payload: BusEvents[K]): void {
    this.emitter.emit(name, payload);
  }

  on<K extends keyof BusEvents>(name: K, listener: (payload: BusEvents[K]) => void): () => void {
    this.emitter.on(name, listener);
    return () => this.emitter.off(name, listener);
  }
}
