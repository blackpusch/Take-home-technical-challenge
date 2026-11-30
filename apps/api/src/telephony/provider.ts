import type { CallRow, ProviderEvent } from '../domain/types.js';

/**
 * Frontera entre la lógica de negocio y el proveedor de telefonía.
 *
 * El motor solo conoce esta interfaz y los eventos normalizados (`ProviderEvent`).
 * Para integrar Twilio, Telnyx u otro proveedor se escribe un adaptador nuevo que:
 *   1. verifica la firma de sus webhooks,
 *   2. traduce su payload a `ProviderEvent`,
 *   3. implementa `bridge` y `hangup` con su API.
 * Nada del motor de distribución cambia. Ver docs/ARCHITECTURE.md.
 */
export interface TelephonyProvider {
  readonly name: string;

  /** Valida la autenticidad del webhook (firma HMAC u otra). */
  verifySignature(rawBody: string, headers: Record<string, string | string[] | undefined>): boolean;

  /** Traduce el payload del proveedor a un evento normalizado. Lanza si el payload no es válido. */
  parseWebhook(body: unknown): ProviderEvent;

  /**
   * Pide al proveedor conectar la pierna del prospecto con el agente ganador.
   * Es asíncrono: el resultado llega después como webhook `call.bridged` o `call.bridge_failed`.
   */
  bridge(call: CallRow, agent: { id: string; name: string }): Promise<void>;

  /** Pide al proveedor colgar la llamada. */
  hangup(call: CallRow): Promise<void>;

  /** Libera timers o conexiones al apagar. */
  stop(): void;
}
