export const CALL_STATUSES = [
  'received', 'queued', 'ringing', 'assigned', 'connected',
  'completed', 'no_answer', 'no_agents', 'abandoned', 'failed',
] as const;
export type CallStatus = (typeof CALL_STATUSES)[number];

export const TERMINAL_STATUSES: readonly CallStatus[] = ['completed', 'no_answer', 'no_agents', 'abandoned', 'failed'];

export const AGENT_STATUSES = ['available', 'busy', 'offline'] as const;
export type AgentStatus = (typeof AGENT_STATUSES)[number];

export type OfferStatus = 'offered' | 'accepted' | 'rejected' | 'cancelled' | 'expired' | 'lost';

export type ClaimFailure = 'already_taken' | 'call_not_ringing' | 'not_offered' | 'agent_not_available' | 'call_not_found';

export interface AgentRow {
  id: string;
  name: string;
  status: AgentStatus;
  campaigns: string[];
  products: string[];
  created_at: Date;
  status_changed_at: Date;
}

export interface CallRow {
  id: string;
  provider: string;
  provider_call_id: string;
  from_number: string;
  campaign: string;
  product: string;
  status: CallStatus;
  winner_agent_id: string | null;
  provider_created_at: Date | null;
  received_at: Date;
  queued_at: Date | null;
  queue_deadline: Date | null;
  ringing_at: Date | null;
  ring_deadline: Date | null;
  assigned_at: Date | null;
  connected_at: Date | null;
  ended_at: Date | null;
  end_reason: string | null;
}

/** Evento de proveedor ya normalizado: el motor no conoce el formato de Twilio, Telnyx, etc. */
export type ProviderEvent =
  | {
      type: 'call.incoming';
      provider: string;
      eventId: string;
      providerCallId: string;
      from: string;
      campaign: string;
      product: string;
      occurredAt?: string;
    }
  | { type: 'call.hangup'; provider: string; eventId: string; providerCallId: string; occurredAt?: string }
  | { type: 'call.bridged'; provider: string; eventId: string; providerCallId: string; occurredAt?: string }
  | { type: 'call.bridge_failed'; provider: string; eventId: string; providerCallId: string; reason?: string; occurredAt?: string };
