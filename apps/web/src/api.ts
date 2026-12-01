import { io, type Socket } from 'socket.io-client';

/**
 * El panel se autentica con la cookie de sesión del login (HttpOnly: este código no la ve).
 * El navegador la envía sola en cada petición y en el WebSocket, porque todo es del mismo origen.
 */

export type Permission =
  | 'monitor:view' | 'simulator:use' | 'agents:manage' | 'consoles:any' | 'console:own' | 'users:manage' | 'roles:manage';

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  role: string;
  roleLabel: string;
  agentId: string | null;
}

export interface Me {
  user: SessionUser;
  permissions: Permission[];
}

export interface UserRow {
  id: string;
  email: string;
  name: string;
  role: string;
  role_label: string;
  agent_id: string | null;
  agent_name: string | null;
  active: boolean;
  created_at: string;
  last_login_at: string | null;
}

export interface RoleRow {
  key: string;
  label: string;
  locked: boolean;
  permissions: Permission[];
}

export interface PermissionInfo {
  key: Permission;
  label: string;
  adminOnly: boolean;
}

export interface ApiValidationIssue {
  path?: Array<string | number>;
  message?: string;
}

/** Error de la API con el código que devolvió el backend (por ejemplo, 'last_admin'). */
export class ApiError extends Error {
  constructor(
    public code: string,
    public status: number,
    public details?: ApiValidationIssue[],
    public retryAfterMs?: number,
  ) {
    super(code);
  }
}

let sessionEpoch = 0;

export function getSessionEpoch(): number {
  return sessionEpoch;
}

export function bumpSessionEpoch(): number {
  sessionEpoch += 1;
  return sessionEpoch;
}

export function parseRetryAfterMs(header: string | null, now = Date.now()): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) return Math.max(0, dateMs - now);
  return undefined;
}

export function isValidMe(value: unknown): value is Me {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if (!record.user || typeof record.user !== 'object') return false;
  const user = record.user as Record<string, unknown>;
  return (
    typeof user.id === 'string' &&
    user.id.length > 0 &&
    typeof user.name === 'string' &&
    typeof user.role === 'string' &&
    Array.isArray(record.permissions)
  );
}

export const SECTION_LABELS = {
  'my-console': 'Mi consola',
  monitor: 'Monitoreo',
  agents: 'Consolas demo',
  simulator: 'Simulador',
  users: 'Usuarios y roles',
} as const;

/** Evento que avisa a la app de que la sesión terminó (vencida, revocada o cerrada en otra pestaña). */
export const SESSION_EXPIRED = 'ecomfy:session-expired';
/** Evento que pide volver a leer el usuario y sus permisos (el servidor cortó un socket: quizá cambiaron). */
export const AUTH_CHANGED = 'ecomfy:auth-changed';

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

export interface CallsPage {
  items: Call[];
  total: number;
  limit?: number;
  offset?: number;
}

export function normalizeCallsResponse(res: Call[] | CallsPage): CallsPage {
  if (Array.isArray(res)) return { items: res, total: res.length };
  return {
    items: Array.isArray(res.items) ? res.items : [],
    total: typeof res.total === 'number' ? res.total : (Array.isArray(res.items) ? res.items.length : 0),
    limit: res.limit,
    offset: res.offset,
  };
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const requestEpoch = sessionEpoch;
  const res = await fetch(path, {
    ...init,
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
  const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
  if (res.status === 401 && path !== '/api/auth/login' && requestEpoch === sessionEpoch) {
    window.dispatchEvent(new CustomEvent(SESSION_EXPIRED, { detail: { epoch: requestEpoch } }));
  }
  if (res.status === 429) throw new ApiError('too_many_requests', 429, undefined, retryAfterMs);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const details = Array.isArray(body.details) ? (body.details as ApiValidationIssue[]) : undefined;
    throw new ApiError(body.error ?? `HTTP ${res.status}`, res.status, details, retryAfterMs);
  }
  if (res.status === 204) return undefined as T;
  try {
    return (await res.json()) as T;
  } catch {
    throw new ApiError('invalid_response', res.status);
  }
}

export function monitorSocket(): Socket {
  return io({ auth: { role: 'monitor' }, transports: ['websocket'] });
}

/** Consola propia del agente: el servidor la identifica por la sesión del usuario vinculado. */
export function ownAgentSocket(): Socket {
  return io({ auth: { role: 'agent' }, transports: ['websocket'], forceNew: true });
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
  not_your_active_call: 'La llamada ya no está activa en tu consola',
  internal_error: 'Error del servidor; intenta de nuevo',
};

/** Mensajes de los errores de usuarios, roles y login. */
export const AUTH_ERROR_LABEL: Record<string, string> = {
  invalid_credentials: 'Correo o contraseña incorrectos.',
  wrong_password: 'La contraseña actual no es correcta.',
  email_taken: 'Ya existe un usuario con ese correo.',
  agent_required: 'Un usuario agente necesita un agente vinculado.',
  agent_already_linked: 'Ese agente ya está vinculado a otro usuario.',
  agent_not_found: 'El agente no existe.',
  admin_only: 'Solo un administrador puede hacer esto.',
  last_admin: 'Debe quedar al menos un administrador activo.',
  cannot_deactivate_self: 'No puedes desactivar tu propio usuario.',
  cannot_change_own_role: 'No puedes cambiar tu propio rol.',
  role_locked: 'El rol administrador no se puede editar.',
  permission_admin_only: 'Ese permiso es solo del administrador.',
  forbidden: 'No tienes permiso para esto.',
  agent_has_user: 'Este agente tiene usuario propio: atiende desde su cuenta en "Mi consola".',
  use_change_password: 'Tu propia contraseña se cambia en Mi cuenta, con la actual.',
  role_not_found: 'Ese rol no existe.',
  user_not_found: 'El usuario no existe.',
  not_a_user: 'Esta acción es solo para usuarios con sesión.',
  unauthorized: 'Tu sesión terminó. Vuelve a entrar.',
  too_many_requests: 'Demasiados intentos. Espera un minuto y vuelve a intentar.',
  invalid_request: 'Revisa los datos: falta algo o tiene un formato inválido.',
  invalid_response: 'El servidor devolvió una respuesta inesperada. Intenta de nuevo.',
};

export const errorText = (err: unknown) => {
  const code = err instanceof ApiError ? err.code : (err as Error).message;
  return AUTH_ERROR_LABEL[code] ?? REASON_LABEL[code] ?? code;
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

export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('es-CO', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

export function fmtPct(value: number | null | undefined): string {
  return value === null || value === undefined ? '—' : `${Math.round(value * 100)}%`;
}
