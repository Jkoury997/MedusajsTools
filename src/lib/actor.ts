import type { EntityManager } from '@mikro-orm/postgresql';
import { User } from './entities';
import type { Session } from './session';
import { HttpError } from './http';

export interface Actor {
  /** undefined para el PIN maestro de admin (no tiene usuario propio). */
  userId?: string;
  userName: string;
  user?: User;
}

/**
 * Quién hizo la acción, sacado SIEMPRE de la sesión verificada (nunca del body),
 * para que el historial diga el nombre real en vez de "Admin" o "Gestión".
 */
export async function actorFromSession(em: EntityManager, session: Session): Promise<Actor> {
  if (session.userId === 'admin') return { userName: 'Admin (PIN maestro)' };
  const user = await em.findOne(User, { id: session.userId });
  if (!user) return { userName: 'Usuario desconocido' };
  // Un usuario dado de baja no sigue operando con la sesión que ya tenía abierta.
  if (!user.active) throw new HttpError(401, 'Tu usuario está desactivado');
  return { userId: user.id, userName: user.name, user };
}
