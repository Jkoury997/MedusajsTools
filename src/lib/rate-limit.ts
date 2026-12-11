/**
 * Límite de intentos de PIN fallidos, guardado en Postgres.
 *
 * Antes vivía en la memoria del proceso: en Vercel cada pedido puede caer en
 * otra instancia y la cuenta se perdía, así que el límite casi no frenaba nada.
 * Ahora cada PIN fallido queda en `audit_logs` (acción `login_failed`, con la IP
 * en `metadata.ip`) y el bloqueo se cuenta desde ahí: vale para todas las
 * instancias y además queda a la vista en Auditoría.
 *
 * Solo cuentan los FALLIDOS: en el depósito todos los celulares salen por la
 * misma IP, y si contáramos los logins buenos se bloquearían entre ellos.
 */
import type { EntityManager } from '@mikro-orm/postgresql';
import { AuditLog } from './entities';

/** Ventana de la cuenta. */
const WINDOW_MINUTES = 15;
/** PIN fallidos desde una misma IP dentro de la ventana. */
const MAX_PER_IP = 10;
/**
 * PIN fallidos desde TODAS las IP juntas dentro de la ventana. Frena a quien
 * prueba PIN desde muchas IP distintas (con 10 por IP no alcanza).
 */
const MAX_GLOBAL = 100;

export interface RateLimitState {
  blocked: boolean;
  retryAfterSeconds?: number;
}

/** ¿Está bloqueado el ingreso de PIN para esta IP? (no suma nada) */
export async function isLoginBlocked(em: EntityManager, ip: string): Promise<RateLimitState> {
  const rows: { por_ip: number; total: number; mas_viejo: Date | null }[] = await em
    .getConnection()
    .execute(
      `select
         count(*) filter (where metadata->>'ip' = ?)::int as por_ip,
         count(*)::int as total,
         min(created_at) filter (where metadata->>'ip' = ?) as mas_viejo
       from audit_logs
       where action = 'login_failed'
         and created_at > now() - interval '${WINDOW_MINUTES} minutes'`,
      [ip, ip],
    );
  const row = rows[0];
  if (!row) return { blocked: false };
  if (row.por_ip >= MAX_PER_IP || row.total >= MAX_GLOBAL) {
    const desde = row.mas_viejo ? new Date(row.mas_viejo).getTime() : Date.now();
    const libera = desde + WINDOW_MINUTES * 60_000;
    return { blocked: true, retryAfterSeconds: Math.max(60, Math.ceil((libera - Date.now()) / 1000)) };
  }
  return { blocked: false };
}

/** Anota un PIN fallido (espera a que quede guardado: la próxima cuenta lo tiene que ver). */
export async function registerFailedLogin(em: EntityManager, ip: string, where: string): Promise<void> {
  const fork = em.fork();
  fork.create(AuditLog, {
    action: 'login_failed',
    userName: 'PIN incorrecto',
    details: `PIN incorrecto (${where})`,
    metadata: { ip, where },
    createdAt: new Date(),
  });
  await fork.flush();
}

/** Texto para la persona cuando está bloqueada. */
export function blockedMessage(state: RateLimitState): string {
  const minutos = Math.max(1, Math.ceil((state.retryAfterSeconds || 60) / 60));
  return `Demasiados PIN incorrectos. Probá de nuevo en ${minutos} minutos.`;
}

/** IP del request (Vercel la pone en x-real-ip / x-forwarded-for). */
export function getClientIp(req: Request): string {
  const real = req.headers.get('x-real-ip');
  if (real) return real.trim();
  const forwarded = req.headers.get('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim();
  return 'unknown';
}
