/**
 * Identificar a una persona por su PIN. Un solo lugar para el login y para las
 * acciones que piden el PIN en una estación compartida (entrega en fábrica).
 */
import { timingSafeEqual } from 'crypto';
import type { EntityManager } from '@mikro-orm/postgresql';
import { User, type UserRole } from './entities';
import { hashPin, pinLookupHashes, isLegacyStored, encryptPin } from './pin';

/** Roles que pueden entrar con PIN ('store' quedó de cuando había tiendas). */
export const PIN_LOGIN_ROLES: UserRole[] = ['picker', 'ecommerce', 'admin'];

export interface PinIdentity {
  /** id del usuario, o 'admin' para el PIN maestro de la variable ADMIN_PIN. */
  userId: string;
  name: string;
  role: UserRole;
  user?: User;
}

function sameString(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/**
 * Devuelve quién es el dueño del PIN, o null. El PIN maestro (ADMIN_PIN) se
 * sigue aceptando como "Admin" para no dejar a nadie afuera; los admins con
 * usuario propio quedan con su nombre en el historial.
 */
export async function identifyByPin(em: EntityManager, pin: unknown): Promise<PinIdentity | null> {
  if (typeof pin !== 'string' || pin.length < 4 || pin.length > 32) return null;

  const adminPin = process.env.ADMIN_PIN?.trim();
  if (adminPin && sameString(pin, adminPin)) {
    return { userId: 'admin', name: 'Admin', role: 'admin' };
  }

  if (!/^\d{4,6}$/.test(pin)) return null;

  const user = await em.findOne(User, {
    pin: { $in: pinLookupHashes(pin) },
    role: { $in: PIN_LOGIN_ROLES },
    active: true,
  });
  if (!user) return null;

  // Migración lazy: re-hashear el legacy a HMAC y guardar el PIN cifrado.
  let needFlush = false;
  if (isLegacyStored(user.pin, pin)) {
    user.pin = hashPin(pin);
    needFlush = true;
  }
  if (!user.pinEnc) {
    user.pinEnc = encryptPin(pin);
    needFlush = true;
  }
  if (needFlush) await em.flush();

  return { userId: user.id, name: user.name, role: user.role, user };
}
