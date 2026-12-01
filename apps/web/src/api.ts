import { io, type Socket } from 'socket.io-client';

/**
 * Clave de administración para el panel. En este MVP vive en una variable de entorno del frontend,
 * lo cual solo es aceptable en desarrollo local: en producción el panel usaría login con sesión (ver README).
 */
export const ADMIN_KEY = import.meta.env.VITE_ADMIN_API_KEY ?? 'dev-admin-key-change-me';

export type CallStatus =
  | 'received' | 'queued' | 'ringing' | 'assigned' | 'connected'
  | 'completed' | 'no_answer' | 'no_agents' | 'abandoned' | 'failed';
export type AgentStatus = 'available' | 'busy' | 'offline';

export interface Call {
  id: string;
  provider_call_id: string;
  from_number: string;
  campaign: string;
  product: string;
  status: CallStatus;
  end_reason: string | null;
  winner_agent_id: string | null;
  received_at: string;
  ringing_at: string | null;
  assigned_at: string | null;
  connected_at: string | null;
  ended_at: string | null;
}

export interface Agent {
  id: string;
  name: string;
  status: AgentStatus;
  campaigns: string[];
  products: string[];
  /** Desde cuándo está en su estado actual (al tomar una llamada coincide con la asignación). */
  status_changed_at?: string;
  online?: boolean;
  offers_received?: number;
  accepted?: number;
  rejected?: number;
  missed?: number;
  avg_accept_ms?: number | null;
  active_call_id?: string | null;
}

export interface Metrics {
  windowMinutes: number;
  calls: {
    incoming: number; distributing: number; queued: number; ringing: number; assigned: number;
    inProgress: number; completed: number; unanswered: number; noAgents: number; abandoned: number; failed: number;
  };
  agents: { available: number; busy: number; offline: number; online: number };
  timings: {
    avgAssignMs: number | null; p95AssignMs: number | null; avgRingMs: number | null;
    avgProviderConnectMs: number | null; p50DeliveryMs: number | null; p95DeliveryMs: number | null; oldestQueuedMs: number | null;
  };
  health: { answerRate: number | null; abandonRate: number | null; lostRaces: number; undeliveredOffers: number; txRetries: number };
}

export interface LoggedEvent {
  id?: number;
  callId?: string | null;
  call_id?: string | null;
  agentId?: string | null;
  agent_id?: string | null;
  agent_name?: string | null;
  type: string;
  payload: Record<string, unknown>;
  at: string;
}

export interface Integrity {
  calls_with_multiple_winners: number;
  winners_without_accepted_offer: number;
  agents_with_multiple_active_calls: number;
  assigned_calls_without_winner: number;
  ok: boolean;
}

export interface Offer {
  callId: string;
  from: string;
  campaign: string;
  product: string;
  status: CallStatus;
  ringingAt: string | null;
  ringDeadline: string | null;
  assignedAt?: string | null;
  connectedAt?: string | null;
}

export async function adminFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { 'content-type': 'application/json', 'x-api-key': ADMIN_KEY, ...(init.headers ?? {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body as T;
}

export function monitorSocket(): Socket {
  return io({ auth: { role: 'monitor', apiKey: ADMIN_KEY }, transports: ['websocket'] });
}

export function agentSocket(token: string): Socket {
  return io({ auth: { role: 'agent', token }, transports: ['websocket'], forceNew: true });
}

export const STATUS_LABEL: Record<CallStatus, string> = {
  received: 'Recibida',
  queued: 'En cola',
  ringing: 'Sonando',
  assigned: 'Asignada',
  connected: 'En curso',
  completed: 'Completada',
  no_answer: 'Sin respuesta',
  no_agents: 'Sin agentes',
  abandoned: 'Abandonada',
  failed: 'Fallida',
};

export const AGENT_STATUS_LABEL: Record<AgentStatus, string> = {
  available: 'Disponible',
  busy: 'Ocupado',
  offline: 'Desconectado',
};

export const REASON_LABEL: Record<string, string> = {
  already_taken: 'Otro agente la tomó primero',
  call_not_ringing: 'La llamada ya no está sonando',
  not_offered: 'Esta oferta ya no es tuya',
  agent_not_available: 'No estás disponible',
  call_not_found: 'La llamada no existe',
  agent_on_call: 'Termina tu llamada antes de cambiar de estado',
  internal_error: 'Error del servidor; intenta de nuevo',
};

export function ms(from?: string | null, to?: string | null): number | null {
  if (!from || !to) return null;
  return new Date(to).getTime() - new Date(from).getTime();
}

export function fmtMs(value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(value)) return '—';
  if (value < 1000) return `${Math.round(value)} ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(1)} s`;
  return `${Math.floor(value / 60_000)} min ${Math.round((value % 60_000) / 1000)} s`;
}

/** Duración como reloj (mm:ss o h:mm:ss), para contadores que avanzan cada segundo. */
export function fmtClock(value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(value)) return '—';
  const total = Math.max(0, Math.floor(value / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mmss = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return h ? `${h}:${mmss}` : mmss;
}

/** Cómo se llama el tiempo que lleva un agente en su estado actual. */
export function agentStateLabel(status: AgentStatus, onCall: boolean): string {
  if (status === 'busy') return onCall ? 'En llamada' : 'Ocupado';
  if (status === 'available') return 'En espera';
  return 'Desconectado';
}

export function fmtTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

export function fmtPct(value: number | null | undefined): string {
  return value === null || value === undefined ? '—' : `${Math.round(value * 100)}%`;
}
