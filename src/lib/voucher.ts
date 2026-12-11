/**
 * Vouchers por faltante: el código de descuento que se le da a la clienta
 * cuando no se le pudo mandar algo.
 *
 * Hasta el 11/12/2026 se creaban como una promo de Medusa SIN tope de usos, SIN
 * vencimiento y sin "IVA incluido": cualquiera que tuviera el código lo podía
 * usar todas las veces que quisiera, y cada uso descontaba un 21 % más de lo
 * calculado (Medusa restaba el valor ANTES del IVA, y el valor ya se calcula
 * con lo que la clienta pagó con IVA).
 *
 * Ahora cada voucher:
 *  - sirve UNA sola vez (`limit: 1`; Medusa lo cuenta al cerrarse el pedido y
 *    no lo deja aplicar de nuevo),
 *  - vence a los VOUCHER_VALIDEZ_DIAS días (campaña propia con fecha de fin),
 *  - descuenta exactamente su valor con IVA (`is_tax_inclusive: true`).
 *
 * No se ata a la clienta (regla por email): Medusa compara el email letra por
 * letra y solo cuando el carrito ya lo tiene, así que a muchas clientas no les
 * entraría el código en el carrito. Con un solo uso, si lo comparte, se usa una
 * vez y listo.
 */
import { medusaRequest } from './medusa';

/** Días que dura un voucher desde que se genera. */
export const VOUCHER_VALIDEZ_DIAS = 180;
/** A los vouchers viejos que se protegen se les deja al menos este margen. */
const MARGEN_MINIMO_DIAS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export function voucherPromotionBody(opts: {
  code: string;
  value: number;
  currencyCode: string;
  orderDisplayId: number;
  now?: Date;
}) {
  const now = opts.now ?? new Date();
  return {
    code: opts.code,
    type: 'standard',
    is_automatic: false,
    is_tax_inclusive: true,
    status: 'active',
    limit: 1,
    campaign: {
      name: `Voucher faltante #${opts.orderDisplayId}`,
      campaign_identifier: opts.code,
      description: 'Compensación por faltante (sistema de picking)',
      starts_at: now.toISOString(),
      ends_at: new Date(now.getTime() + VOUCHER_VALIDEZ_DIAS * DAY_MS).toISOString(),
    },
    application_method: {
      type: 'fixed',
      target_type: 'order',
      value: opts.value,
      currency_code: opts.currencyCode,
      description: `Compensación por faltante - Pedido #${opts.orderDisplayId}`,
    },
  };
}

/** Vencimiento para un voucher viejo: 180 días desde que se creó, pero nunca menos de 30 desde hoy. */
export function endsAtForOldVoucher(createdAt: string | Date, now = new Date()): Date {
  const created = new Date(createdAt).getTime();
  const byAge = created + VOUCHER_VALIDEZ_DIAS * DAY_MS;
  const minimum = now.getTime() + MARGEN_MINIMO_DIAS * DAY_MS;
  return new Date(Math.max(byAge, minimum));
}

interface PromoRow {
  id: string;
  code: string;
  created_at: string;
  limit?: number | null;
  used?: number | null;
  is_tax_inclusive?: boolean | null;
  campaign_id?: string | null;
  status?: string;
}

export interface OldVoucher {
  id: string;
  code: string;
  createdAt: string;
  /** Qué le falta: tope de un uso, IVA incluido, vencimiento. */
  missing: string[];
  endsAt: string;
}

/** Vouchers VOUCHER-… de Medusa que todavía no tienen las tres protecciones. */
export async function listUnprotectedVouchers(now = new Date()): Promise<OldVoucher[]> {
  const out: OldVoucher[] = [];
  const pageSize = 100;
  for (let offset = 0; offset < 10_000; offset += pageSize) {
    const data = await medusaRequest<{ promotions?: PromoRow[]; count?: number }>(
      `/admin/promotions?q=VOUCHER-&limit=${pageSize}&offset=${offset}` +
        `&fields=id,code,created_at,limit,used,is_tax_inclusive,campaign_id,status`,
    );
    const page = data.promotions || [];
    for (const p of page) {
      if (!p.code?.startsWith('VOUCHER-')) continue;
      const missing: string[] = [];
      if (p.limit == null) missing.push('un solo uso');
      if (!p.is_tax_inclusive) missing.push('IVA incluido');
      if (!p.campaign_id) missing.push('vencimiento');
      if (missing.length === 0) continue;
      out.push({
        id: p.id,
        code: p.code,
        createdAt: p.created_at,
        missing,
        endsAt: endsAtForOldVoucher(p.created_at, now).toISOString(),
      });
    }
    if (page.length < pageSize) break;
  }
  return out;
}

/** Le pone a un voucher viejo las tres protecciones. */
export async function protectVoucher(v: OldVoucher): Promise<void> {
  const update: Record<string, unknown> = { limit: 1, is_tax_inclusive: true };
  if (v.missing.includes('vencimiento')) {
    const campaign = await medusaRequest<{ campaign: { id: string } }>('/admin/campaigns', {
      method: 'POST',
      body: {
        name: `Voucher faltante ${v.code}`,
        campaign_identifier: v.code,
        description: 'Compensación por faltante (sistema de picking) — vencimiento agregado el 11/12/2026',
        starts_at: new Date(v.createdAt).toISOString(),
        ends_at: v.endsAt,
      },
    });
    update.campaign_id = campaign.campaign.id;
  }
  await medusaRequest(`/admin/promotions/${v.id}`, { method: 'POST', body: update });
}
