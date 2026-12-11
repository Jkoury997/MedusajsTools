import { timingSafeEqual } from 'crypto';
import type { NextRequest } from 'next/server';
import { config } from './config';

/**
 * Llave del MCP de agentes de Medusa (`/api/agentes/*`, 11/12/2026). La chequea
 * el proxy y TAMBIÉN cada handler (regla del repo: las rutas con datos no
 * dependen solo del middleware). Vacía en el entorno = nadie entra.
 */
export function esAgenteAutorizado(req: NextRequest): boolean {
  const llave = config.agentesApiKey;
  const auth = req.headers.get('authorization') || '';
  const dada = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!llave || !dada) return false;
  const a = Buffer.from(dada);
  const b = Buffer.from(llave);
  return a.length === b.length && timingSafeEqual(a, b);
}
