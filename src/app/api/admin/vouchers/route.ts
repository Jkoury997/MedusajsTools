import { NextResponse } from 'next/server';
import { getEm } from '@/lib/db';
import { requireRole } from '@/lib/session';
import { errorResponse } from '@/lib/http';
import { audit } from '@/lib/audit';
import { actorFromSession } from '@/lib/actor';
import { withLock } from '@/lib/lock';
import { listUnprotectedVouchers, protectVoucher } from '@/lib/voucher';

// GET /api/admin/vouchers - Vouchers viejos que todavía no tienen un solo uso,
// IVA incluido o vencimiento (los creados antes del 11/12/2026).
export async function GET() {
  try {
    await requireRole('admin');
    const vouchers = await listUnprotectedVouchers();
    return NextResponse.json({ success: true, vouchers });
  } catch (error) {
    return errorResponse(error);
  }
}

// POST /api/admin/vouchers - Les pone las tres protecciones a todos.
export async function POST() {
  try {
    const session = await requireRole('admin');
    const actor = await actorFromSession(await getEm(), session);
    return await withLock('vouchers:proteger', 'Ya se están protegiendo los vouchers. Esperá unos segundos.', async () => {
      const vouchers = await listUnprotectedVouchers();
      const done: string[] = [];
      const failed: { code: string; error: string }[] = [];
      for (const v of vouchers) {
        try {
          await protectVoucher(v);
          done.push(v.code);
        } catch (e) {
          failed.push({ code: v.code, error: e instanceof Error ? e.message : String(e) });
        }
      }
      audit({
        action: 'voucher_protect',
        userName: actor.userName,
        userId: actor.userId,
        details: `Vouchers viejos protegidos: ${done.length}${failed.length ? ` (fallaron ${failed.length})` : ''}`,
        metadata: { done, failed },
      });
      return NextResponse.json({ success: failed.length === 0, protected: done.length, failed });
    });
  } catch (error) {
    return errorResponse(error);
  }
}
