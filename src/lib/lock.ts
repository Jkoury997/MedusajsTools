import { getOrm } from './db';
import { HttpError } from './http';

/**
 * Candado de Postgres para que una acción no corra dos veces a la vez (doble
 * toque, dos celulares, reintento mientras el primero sigue andando).
 *
 * Usa `pg_try_advisory_xact_lock` dentro de una transacción propia: si otro ya
 * tiene el candado, NO espera — corta con 409 y un mensaje para el operario. El
 * candado se suelta solo al terminar la transacción, también si la función de
 * Vercel se corta a la mitad (Postgres cierra la conexión y lo libera). No
 * necesita tablas ni columnas nuevas.
 */
export async function withLock<T>(key: string, busyMessage: string, fn: () => Promise<T>): Promise<T> {
  const orm = await getOrm();
  const lockEm = orm.em.fork();
  return lockEm.transactional(async (tem) => {
    const rows: { ok: boolean }[] = await tem
      .getConnection()
      .execute('select pg_try_advisory_xact_lock(hashtext(?)) as ok', [key], 'all', tem.getTransactionContext());
    if (!rows[0]?.ok) throw new HttpError(409, busyMessage);
    return fn();
  });
}
