/**
 * Qué sesión de armado "manda" para un pedido.
 *
 * Un pedido debería tener UNA sola sesión completada, pero hay pedidos con dos
 * (p. ej. armados dos veces cuando dos olas tomaban el mismo pedido). Antes la
 * lista de Faltantes se quedaba con una (la última que leía) y los botones
 * (Voucher / Esperar stock / Recibir) actuaban sobre otra (la primera que
 * encontraba la base): el pedido seguía en la lista y "no dejaba hacer nada".
 * Todas las pantallas y acciones tienen que elegir LA MISMA, con esta regla.
 */
import type { EntityManager } from '@mikro-orm/postgresql';
import type { FindOptions } from '@mikro-orm/core';
import { PickingSession } from './entities';

type SessionLike = Pick<
  PickingSession,
  'totalMissing' | 'faltanteResolution' | 'voucherCode' | 'completedAt' | 'createdAt'
>;

/** El faltante ya se compensó o resolvió (voucher entregado o marcado resuelto). */
export function isFaltanteClosed(s: SessionLike): boolean {
  return (
    !!s.voucherCode ||
    s.faltanteResolution === 'voucher' ||
    s.faltanteResolution === 'resolved'
  );
}

/** Tiene faltante sin resolver (pendiente o esperando mercadería). */
export function isFaltanteOpen(s: SessionLike): boolean {
  return (
    (s.totalMissing || 0) > 0 &&
    ['pending', 'waiting'].includes(s.faltanteResolution || '') &&
    !isFaltanteClosed(s)
  );
}

function sessionTime(s: SessionLike): number {
  return new Date(s.completedAt || s.createdAt || 0).getTime();
}

/**
 * Entre las sesiones completadas de UN pedido, la que manda: si alguna ya cerró
 * el faltante (voucher o resuelto), esa — a la clienta ya se la compensó y no
 * hay que volver a hacerlo —; si no, la más reciente.
 */
export function pickOrderSession<T extends SessionLike>(sessions: T[]): T | null {
  let best: T | null = null;
  for (const s of sessions) {
    if (!best) {
      best = s;
      continue;
    }
    const sClosed = isFaltanteClosed(s);
    const bestClosed = isFaltanteClosed(best);
    if (sClosed !== bestClosed) {
      if (sClosed) best = s;
      continue;
    }
    if (sessionTime(s) > sessionTime(best)) best = s;
  }
  return best;
}

/** Busca las sesiones completadas del pedido y devuelve la que manda. */
export async function findOrderSession(
  em: EntityManager,
  orderId: string,
  options?: FindOptions<PickingSession, 'items'>
): Promise<PickingSession | null> {
  const sessions = await em.find(PickingSession, { orderId, status: 'completed' }, options);
  return pickOrderSession(sessions);
}
