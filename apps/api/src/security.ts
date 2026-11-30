import { timingSafeEqual } from 'node:crypto';

/** Compara dos secretos en tiempo constante (API key, firma HMAC), para no filtrar su contenido por tiempos. */
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
