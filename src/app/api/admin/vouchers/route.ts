import { NextResponse } from 'next/server';
import { getEm } from '@/lib/db';
import { requireRole } from '@/lib/session';
import { errorResponse } from '@/lib/http';
import { audit } from '@/lib/audit';
import { actorFromSession } from '@/lib/actor';
import { withLock } from '@/lib/lock';
import { listUnprotectedVouchers, protectVoucher, scanUsedVoucherCodes } from '@/lib/voucher';

// La búsqueda de usos recorre los pedidos de a tandas: cada llamada, ~1.000 pedidos.
export const maxDuration = 60;

// GET /api/admin/vouchers - Vouchers que todavía no tienen un solo uso o IVA
// incluido (los creados antes del 11/12/2026), o que tienen vencimiento (Jorge,
// 11/12/2026: los vouchers no vencen).
export async function GET() {
  try {
    await requireRole('admin');
    const vouchers = await listUnprotectedVouchers();
    return NextResponse.json({ success: true, vouchers });
  } catch (error) {
    return errorResponse(error);
  }
}

// POST /api/admin/vouchers
//  { paso: 'buscar', offset } → códigos VOUCHER- usados en una tanda de pedidos
//    no cancelados ({ codes, next }; next null = no hay más). Medusa no contaba
//    los usos de los vouchers viejos: hay que mirarlos en los pedidos.
//  { paso: 'proteger', usados } → a todos: un solo uso, IVA incluido y sin
//    vencimiento; los que ya se usaron quedan dados de baja.
export async function POST(request: Request) {
  try {
    const session = await requireRole('admin');
    const body = (await request.json().catch(() => ({}))) as { paso?: string; offset?: unknown; usados?: unknown };

    if (body.paso === 'buscar') {
      const offset = Number(body.offset);
      if (!Number.isInteger(offset) || offset < 0) {
        return NextResponse.json({ success: false, error: 'offset inválido' }, { status: 400 });
      }
      const result = await scanUsedVoucherCodes(offset);
      return NextResponse.json({ success: true, ...result });
    }

    if (body.paso !== 'proteger' || !Array.isArray(body.usados)) {
      return NextResponse.json({ success: false, error: 'Falta buscar los usos primero' }, { status: 400 });
    }
    const usados = new Set(
      body.usados.filter((c): c is string => typeof c === 'string' && /^VOUCHER-/i.test(c)).map((c) => c.toUpperCase()),
    );

    const actor = await actorFromSession(await getEm(), session);
    return await withLock('vouchers:proteger', 'Ya se están protegiendo los vouchers. Esperá unos segundos.', async () => {
      const vouchers = await listUnprotectedVouchers(usados);
      const done: string[] = [];
      const bajas: string[] = [];
      const failed: { code: string; error: string }[] = [];
      for (const v of vouchers) {
        try {
          await protectVoucher(v);
          done.push(v.code);
          if (v.alreadyUsed) bajas.push(v.code);
        } catch (e) {
          failed.push({ code: v.code, error: e instanceof Error ? e.message : String(e) });
        }
      }
      audit({
        action: 'voucher_protect',
        userName: actor.userName,
        userId: actor.userId,
        details: `Vouchers protegidos: ${done.length} (dados de baja por ya usados: ${bajas.length})${failed.length ? ` (fallaron ${failed.length})` : ''}`,
        metadata: { done, bajas, failed },
      });
      return NextResponse.json({ success: failed.length === 0, protected: done.length, bajas: bajas.length, failed });
    });
  } catch (error) {
    return errorResponse(error);
  }
}
