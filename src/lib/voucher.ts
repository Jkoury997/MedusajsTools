/**
 * Vouchers por faltante: el código de descuento que se le da a la clienta
 * cuando no se le pudo mandar algo.
 *
 * Hasta el 11/12/2026 se creaban como una promo de Medusa SIN tope de usos y
 * sin "IVA incluido": cualquiera que tuviera el código lo podía usar todas las
 * veces que quisiera, y cada uso descontaba un 21 % más de lo calculado (Medusa
 * restaba el valor ANTES del IVA, y el valor ya se calcula con lo que la
 * clienta pagó con IVA).
 *
 * Ahora cada voucher:
 *  - sirve UNA sola vez, siempre (`limit: 1`; Medusa lo cuenta al cerrarse el
 *    pedido y no lo deja aplicar de nuevo),
 *  - NO vence (Jorge, 11/12/2026: "es sin vencimiento el voucher pero el único
 *    uso tiene que ser siempre"),
 *  - descuenta exactamente su valor con IVA (`is_tax_inclusive: true`).
 *
 * No se ata a la clienta (regla por email): Medusa compara el email letra por
 * letra y solo cuando el carrito ya lo tiene, así que a muchas clientas no les
 * entraría el código en el carrito. Con un solo uso, si lo comparte, se usa una
 * vez y listo.
 */
import { medusaRequest } from './medusa';

/** Desde acá hay vouchers `VOUCHER-` (el primero es del 27/2/2026). */
export const VOUCHERS_DESDE = '2026-02-26';

export function voucherPromotionBody(opts: {
  code: string;
  value: number;
  currencyCode: string;
  orderDisplayId: number;
}) {
  return {
    code: opts.code,
    type: 'standard',
    is_automatic: false,
    is_tax_inclusive: true,
    status: 'active',
    limit: 1,
    application_method: {
      type: 'fixed',
      target_type: 'order',
      value: opts.value,
      currency_code: opts.currencyCode,
      description: `Compensación por faltante - Pedido #${opts.orderDisplayId}`,
    },
  };
}

interface PromoRow {
  id: string;
  code: string;
  created_at: string;
  limit?: number | null;
  used?: number | null;
  is_tax_inclusive?: boolean | null;
  status?: string;
  campaign?: { id: string; ends_at?: string | null } | null;
}

export interface OldVoucher {
  id: string;
  code: string;
  createdAt: string;
  /** Qué le falta: tope de un uso, IVA incluido, sacarle el vencimiento, darlo de baja. */
  missing: string[];
  /** Campaña con fecha de fin, para sacársela. */
  campaignId: string | null;
  /** Ya se usó en un pedido no cancelado: no le queda ningún uso. */
  alreadyUsed: boolean;
}

/** Faltas de un voucher, sin contar si ya se usó. */
export function voucherMissing(p: PromoRow, alreadyUsed = false): string[] {
  const missing: string[] = [];
  if (alreadyUsed) {
    if (p.status !== 'inactive') missing.push('ya se usó: darlo de baja');
    return missing;
  }
  if (p.limit == null) missing.push('un solo uso');
  if (!p.is_tax_inclusive) missing.push('IVA incluido');
  if (p.campaign?.ends_at) missing.push('sacarle el vencimiento');
  return missing;
}

/**
 * Códigos `VOUCHER-` usados en pedidos no cancelados, en una tanda de pedidos
 * (por fecha de creación). Medusa no contaba los usos de los vouchers viejos
 * (`used` queda en 0 sin `limit`), así que hay que mirar los pedidos. Va de a
 * tandas para no pasarse del tiempo de una función de Vercel.
 */
export async function scanUsedVoucherCodes(offset: number, pages = 10): Promise<{ codes: string[]; next: number | null }> {
  const pageSize = 100;
  const codes = new Set<string>();
  let o = offset;
  for (let i = 0; i < pages; i++, o += pageSize) {
    const data = await medusaRequest<{ orders?: { canceled_at?: string | null; promotions?: ({ code?: string | null } | null)[] }[] }>(
      `/admin/orders?limit=${pageSize}&offset=${o}&order=created_at&created_at[gte]=${VOUCHERS_DESDE}` +
        `&fields=id,canceled_at,promotions.code`,
    );
    const page = data.orders || [];
    for (const ord of page) {
      if (ord.canceled_at) continue;
      for (const p of ord.promotions || []) {
        const code = p?.code?.toUpperCase();
        if (code?.startsWith('VOUCHER-')) codes.add(code);
      }
    }
    if (page.length < pageSize) return { codes: [...codes], next: null };
  }
  return { codes: [...codes], next: o };
}

/** Vouchers VOUCHER-… de Medusa que todavía no están como tienen que estar. */
export async function listUnprotectedVouchers(usedCodes?: Set<string>): Promise<OldVoucher[]> {
  const out: OldVoucher[] = [];
  const pageSize = 100;
  for (let offset = 0; offset < 10_000; offset += pageSize) {
    const data = await medusaRequest<{ promotions?: PromoRow[]; count?: number }>(
      `/admin/promotions?q=VOUCHER-&limit=${pageSize}&offset=${offset}` +
        `&fields=id,code,created_at,limit,used,is_tax_inclusive,status,campaign.id,campaign.ends_at`,
    );
    const page = data.promotions || [];
    for (const p of page) {
      if (!p.code?.startsWith('VOUCHER-')) continue;
      // Con `limit` Medusa ya lleva la cuenta: ese no hace falta buscarlo en los pedidos.
      const alreadyUsed = p.limit == null && !!usedCodes?.has(p.code.toUpperCase());
      const missing = voucherMissing(p, alreadyUsed);
      if (missing.length === 0) continue;
      out.push({
        id: p.id,
        code: p.code,
        createdAt: p.created_at,
        missing,
        campaignId: p.campaign?.ends_at ? p.campaign.id : null,
        alreadyUsed,
      });
    }
    if (page.length < pageSize) break;
  }
  return out;
}

/**
 * Deja un voucher como tiene que estar: un solo uso, IVA incluido y sin
 * vencimiento. Si ya se usó, lo da de baja (no le queda ningún uso).
 */
export async function protectVoucher(v: OldVoucher): Promise<void> {
  if (v.campaignId) {
    await medusaRequest(`/admin/campaigns/${v.campaignId}`, { method: 'POST', body: { ends_at: null } });
  }
  const update: Record<string, unknown> = { limit: 1, is_tax_inclusive: true };
  if (v.alreadyUsed) update.status = 'inactive';
  await medusaRequest(`/admin/promotions/${v.id}`, { method: 'POST', body: update });
}
