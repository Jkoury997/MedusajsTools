import { timingSafeEqual } from 'crypto';
import type { UserRole } from './entities';

/**
 * Rol que se puede asignar desde la pantalla de usuarios. Ya no hay tiendas:
 * picker, ecommerce o admin (un admin con usuario propio queda con su nombre
 * en el historial, a diferencia del PIN maestro).
 */
export function normalizeRole(role: unknown): UserRole {
  return role === 'ecommerce' || role === 'admin' ? role : 'picker';
}

/** ¿Es el PIN maestro de admin? Un usuario no puede tener ese mismo PIN. */
export function isAdminPin(pin: string): boolean {
  const adminPin = process.env.ADMIN_PIN?.trim();
  if (!adminPin) return false;
  const a = Buffer.from(pin);
  const b = Buffer.from(adminPin);
  return a.length === b.length && timingSafeEqual(a, b);
}
